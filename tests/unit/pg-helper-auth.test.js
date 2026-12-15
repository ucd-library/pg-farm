import { assert } from 'chai';
import crypto from 'crypto';
import pgHelperAuth from '../../services/lib/pg-helper-auth.js';
import config from '../../services/lib/config.js';

/**
 * @function keyPair
 * @description generate an ed25519 key pair
 *
 * @returns {Object} {privateKey, publicKey, publicPem}
 */
function keyPair() {
  let {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
  return {privateKey, publicKey, publicPem: publicKey.export({type: 'spki', format: 'pem'})};
}

/**
 * @function signedReq
 * @description build a signed request object for verify()
 *
 * @param {Object} opts sign() options plus headers overrides
 *
 * @returns {Object} request
 */
function signedReq(opts={}) {
  let body = opts.body !== undefined ? opts.body : JSON.stringify({users: [{username: 'a'}]});
  let headers = pgHelperAuth.sign({
    method : 'POST',
    path : '/users/apply',
    instanceName : 'inst-a',
    body,
    ...opts
  });
  return {method: 'POST', path: '/users/apply', headers: {...headers, ...(opts.headers || {})}, body};
}

describe('pg-helper request signing', function () {

  let admin, other;
  before(function () {
    admin = keyPair();
    other = keyPair();
  });
  beforeEach(function () {
    pgHelperAuth.nonces.clear();
  });

  it('accepts a correctly signed request', function () {
    let req = signedReq({privateKey: admin.privateKey});
    let result = pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: 'inst-a'});
    assert.deepEqual(result, {ok: true});
  });

  it('accepts a signature from any key in the public key list (key rotation)', function () {
    let pems = other.publicPem + admin.publicPem;
    let keys = pgHelperAuth.parsePublicKeys(pems);
    assert.lengthOf(keys, 2);
    let req = signedReq({privateKey: admin.privateKey});
    assert.isTrue(pgHelperAuth.verify(req, {publicKeys: keys, instanceName: 'inst-a'}).ok);
  });

  it('accepts single line base64 keys, comma or space separated (.env friendly)', function () {
    let env = pgHelperAuth.toEnvValue(other.publicKey)+', '+pgHelperAuth.toEnvValue(admin.publicKey);
    assert.notInclude(env, '\n');
    let keys = pgHelperAuth.parsePublicKeys(env);
    assert.lengthOf(keys, 2);
    let req = signedReq({privateKey: admin.privateKey});
    assert.isTrue(pgHelperAuth.verify(req, {publicKeys: keys, instanceName: 'inst-a'}).ok);
    // the base64 body of the PEM is the same value
    let pemBody = admin.publicPem.split('\n').filter(l => l && !l.startsWith('-----')).join('');
    assert.equal(pemBody, pgHelperAuth.toEnvValue(admin.publicKey));
  });

  it('rejects a request signed with another key', function () {
    let req = signedReq({privateKey: other.privateKey});
    let result = pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: 'inst-a'});
    assert.deepEqual(result, {ok: false, error: 'invalid signature'});
  });

  it('rejects unsigned requests', function () {
    let result = pgHelperAuth.verify({method: 'POST', path: '/users/apply', headers: {}, body: '{}'},
      {publicKeys: [admin.publicKey], instanceName: 'inst-a'});
    assert.equal(result.error, 'missing signature headers');
  });

  it('rejects a modified body', function () {
    let req = signedReq({privateKey: admin.privateKey});
    req.body = JSON.stringify({users: [{username: 'postgres'}]});
    assert.equal(pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: 'inst-a'}).error, 'invalid signature');
  });

  it('rejects a modified path or method', function () {
    let req = signedReq({privateKey: admin.privateKey});
    assert.equal(pgHelperAuth.verify({...req, path: '/users/other'}, {publicKeys: [admin.publicKey], instanceName: 'inst-a'}).error, 'invalid signature');
    assert.equal(pgHelperAuth.verify({...req, method: 'PUT'}, {publicKeys: [admin.publicKey], instanceName: 'inst-a'}).error, 'invalid signature');
  });

  it('rejects a request signed for another instance', function () {
    let req = signedReq({privateKey: admin.privateKey, instanceName: 'inst-b'});
    let result = pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: 'inst-a'});
    assert.equal(result.error, 'request is for another instance');
  });

  it('rejects a request whose instance header was changed', function () {
    let req = signedReq({privateKey: admin.privateKey, instanceName: 'inst-b'});
    req.headers[pgHelperAuth.HEADERS.INSTANCE] = 'inst-a';
    assert.equal(pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: 'inst-a'}).error, 'invalid signature');
  });

  it('rejects stale and future timestamps', function () {
    let now = Date.now();
    let opts = {publicKeys: [admin.publicKey], instanceName: 'inst-a', maxSkewMs: 60000};
    let stale = signedReq({privateKey: admin.privateKey, now: now - 61000});
    assert.equal(pgHelperAuth.verify(stale, {...opts, now}).error, 'timestamp outside the allowed window');
    let future = signedReq({privateKey: admin.privateKey, now: now + 61000});
    assert.equal(pgHelperAuth.verify(future, {...opts, now}).error, 'timestamp outside the allowed window');
  });

  it('rejects a replayed request', function () {
    let req = signedReq({privateKey: admin.privateKey});
    let opts = {publicKeys: [admin.publicKey], instanceName: 'inst-a'};
    assert.isTrue(pgHelperAuth.verify(req, opts).ok);
    assert.equal(pgHelperAuth.verify(req, opts).error, 'replayed request');
  });

  it('forgets nonces once their timestamp is outside the window', function () {
    let now = Date.now();
    let opts = {publicKeys: [admin.publicKey], instanceName: 'inst-a', maxSkewMs: 1000};
    pgHelperAuth.verify(signedReq({privateKey: admin.privateKey, now}), {...opts, now});
    assert.equal(pgHelperAuth.nonces.size, 1);
    pgHelperAuth.verify(signedReq({privateKey: admin.privateKey, now: now + 5000}), {...opts, now: now + 5000});
    assert.equal(pgHelperAuth.nonces.size, 1);
  });

  it('does not record nonces of invalid requests', function () {
    let req = signedReq({privateKey: other.privateKey});
    pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: 'inst-a'});
    assert.equal(pgHelperAuth.nonces.size, 0);
  });

  it('rejects everything when no public keys or instance name are configured', function () {
    let req = signedReq({privateKey: admin.privateKey});
    assert.isFalse(pgHelperAuth.verify(req, {publicKeys: [], instanceName: 'inst-a'}).ok);
    assert.isFalse(pgHelperAuth.verify(req, {publicKeys: [admin.publicKey], instanceName: ''}).ok);
  });

  it('rejects non ed25519 public keys', function () {
    let {publicKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
    assert.throws(() => pgHelperAuth.parsePublicKeys(publicKey.export({type: 'spki', format: 'pem'})), /ed25519/);
  });

  describe('configured keys', function () {
    let orig;
    beforeEach(function () {
      orig = {...config.pgHelper.signing};
      pgHelperAuth._privateKey = null;
    });
    afterEach(function () {
      Object.assign(config.pgHelper.signing, orig);
      pgHelperAuth._privateKey = null;
    });

    it('throws a clear error when no signing key is configured', function () {
      config.pgHelper.signing.privateKey = '';
      config.pgHelper.signing.privateKeyFile = '/nonexistent/private.pem';
      assert.throws(() => pgHelperAuth.sign({method: 'POST', path: '/', instanceName: 'a'}), /signing key not configured/);
    });

    it('derives the public key from the private key when no public keys are set', function () {
      config.pgHelper.signing.privateKey = admin.privateKey.export({type: 'pkcs8', format: 'pem'});
      config.pgHelper.signing.publicKeys = '';
      assert.equal(pgHelperAuth.getPublicKeysPem(), admin.publicPem);
    });

    it('uses the configured public key list when set', function () {
      config.pgHelper.signing.privateKey = admin.privateKey.export({type: 'pkcs8', format: 'pem'});
      config.pgHelper.signing.publicKeys = other.publicPem + admin.publicPem;
      assert.equal(pgHelperAuth.getPublicKeysPem(), other.publicPem + admin.publicPem);
    });
  });

});
