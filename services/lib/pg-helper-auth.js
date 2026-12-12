import crypto from 'crypto';
import fs from 'fs';
import config from './config.js';

const HEADERS = {
  TIMESTAMP : 'x-pgfarm-timestamp',
  NONCE : 'x-pgfarm-nonce',
  INSTANCE : 'x-pgfarm-instance',
  SIGNATURE : 'x-pgfarm-signature'
};

/**
 * @class PgHelperAuth
 * @description Signs and verifies requests from the admin service to the pg-helper sidecar
 * that runs next to each instance's postgres container.
 *
 * The sidecar can change any role's password over the postgres unix socket, so it must only
 * accept requests from the admin service.  Requests are signed with an ed25519 private key
 * that only the admin service has.  Instance pods get the public key(s) only, so nothing in
 * the pod (including a postgres superuser running COPY ... TO PROGRAM) can forge a request.
 *
 * The signature covers the method, path, target instance name, timestamp, a random nonce
 * and the sha256 of the body.  The sidecar rejects requests for another instance, requests
 * outside the allowed clock skew and replayed nonces.
 */
class PgHelperAuth {

  constructor() {
    this.HEADERS = HEADERS;
    this.nonces = new Map();
    this._privateKey = null;
  }

  /**
   * @method getPrivateKey
   * @description load the signing private key from config (PEM) or the key file
   *
   * @returns {crypto.KeyObject}
   */
  getPrivateKey() {
    if( this._privateKey ) return this._privateKey;

    let pem = config.pgHelper.signing.privateKey;
    if( !pem && config.pgHelper.signing.privateKeyFile && fs.existsSync(config.pgHelper.signing.privateKeyFile) ) {
      pem = fs.readFileSync(config.pgHelper.signing.privateKeyFile, 'utf-8');
    }
    if( !pem ) {
      throw new Error('pg-helper signing key not configured.  Set PG_HELPER_SIGNING_KEY or mount the key at '+
        config.pgHelper.signing.privateKeyFile);
    }

    let key = crypto.createPrivateKey(pem);
    if( key.asymmetricKeyType !== 'ed25519' ) {
      throw new Error('pg-helper signing key must be an ed25519 key, got '+key.asymmetricKeyType);
    }
    this._privateKey = key;
    return key;
  }

  /**
   * @method getPublicKeysPem
   * @description public key(s) to give to instance pods.  Uses config.pgHelper.signing.publicKeys
   * (PG_HELPER_PUBLIC_KEYS) if set, otherwise derives the public key from the private key.
   * PG_HELPER_PUBLIC_KEYS must be set for every service that starts instances (admin and
   * gateway), only the admin service has the private key.
   *
   * @returns {String} PEM or base64 encoded public key(s), see parsePublicKeys()
   */
  getPublicKeysPem() {
    if( config.pgHelper.signing.publicKeys ) {
      return config.pgHelper.signing.publicKeys;
    }
    return crypto.createPublicKey(this.getPrivateKey()).export({type: 'spki', format: 'pem'});
  }

  /**
   * @method toEnvValue
   * @description single line (base64 spki) form of a public key, for PG_HELPER_PUBLIC_KEYS in a .env file
   *
   * @param {crypto.KeyObject} key public key
   *
   * @returns {String}
   */
  toEnvValue(key) {
    return key.export({type: 'spki', format: 'der'}).toString('base64');
  }

  /**
   * @method parsePublicKeys
   * @description parse one or more ed25519 public keys.  Accepts concatenated PEM blocks, or
   * the base64 body of the PEM (the single line between the BEGIN/END lines) separated by
   * commas or whitespace, which fits in a .env file.
   *
   * @param {String} keys PEM or base64 encoded public keys
   *
   * @returns {Array<crypto.KeyObject>}
   */
  parsePublicKeys(keys) {
    if( !keys ) return [];

    let parsed;
    if( keys.includes('-----BEGIN') ) {
      parsed = (keys.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g) || [])
        .map(pem => crypto.createPublicKey(pem));
    } else {
      parsed = keys.split(/[\s,]+/).filter(k => k)
        .map(b64 => crypto.createPublicKey({key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki'}));
    }

    return parsed.map(key => {
      if( key.asymmetricKeyType !== 'ed25519' ) {
        throw new Error('pg-helper public keys must be ed25519 keys, got '+key.asymmetricKeyType);
      }
      return key;
    });
  }

  /**
   * @method canonical
   * @description the string that is signed for a request
   *
   * @param {Object} opts
   * @param {String} opts.method http method
   * @param {String} opts.path request path, including the query string
   * @param {String} opts.instanceName target instance name
   * @param {String} opts.timestamp unix ms timestamp, as a string
   * @param {String} opts.nonce random nonce
   * @param {String|Buffer} opts.body raw request body
   *
   * @returns {String}
   */
  canonical(opts={}) {
    let bodyHash = crypto.createHash('sha256').update(opts.body || '').digest('hex');
    return [
      String(opts.method || '').toUpperCase(),
      opts.path || '',
      opts.instanceName || '',
      opts.timestamp || '',
      opts.nonce || '',
      bodyHash
    ].join('\n');
  }

  /**
   * @method sign
   * @description create the signature headers for a request to an instance's pg-helper
   *
   * @param {Object} opts
   * @param {String} opts.method http method
   * @param {String} opts.path request path
   * @param {String} opts.instanceName target instance name
   * @param {String} opts.body raw request body
   * @param {crypto.KeyObject} opts.privateKey optional, defaults to the configured key
   * @param {Number} opts.now optional, current time in ms (testing)
   *
   * @returns {Object} headers to add to the request
   */
  sign(opts={}) {
    let timestamp = String(opts.now || Date.now());
    let nonce = crypto.randomBytes(16).toString('hex');
    let data = this.canonical({...opts, timestamp, nonce});
    let signature = crypto.sign(null, Buffer.from(data), opts.privateKey || this.getPrivateKey());

    return {
      [HEADERS.TIMESTAMP] : timestamp,
      [HEADERS.NONCE] : nonce,
      [HEADERS.INSTANCE] : opts.instanceName,
      [HEADERS.SIGNATURE] : signature.toString('base64')
    };
  }

  /**
   * @method verify
   * @description verify a signed request.  Never throws, returns {ok, error}.
   *
   * @param {Object} req
   * @param {String} req.method http method
   * @param {String} req.path request path, including the query string
   * @param {Object} req.headers request headers (lower case keys)
   * @param {String|Buffer} req.body raw request body
   * @param {Object} opts
   * @param {Array<crypto.KeyObject>} opts.publicKeys accepted public keys
   * @param {String} opts.instanceName this instance's name.  Requests for other instances are rejected
   * @param {Number} opts.maxSkewMs max allowed clock skew.  Default config.pgHelper.signing.maxSkewMs
   * @param {Number} opts.now optional, current time in ms (testing)
   *
   * @returns {Object} {ok: Boolean, error: String}
   */
  verify(req, opts={}) {
    let headers = req.headers || {};
    let timestamp = headers[HEADERS.TIMESTAMP];
    let nonce = headers[HEADERS.NONCE];
    let instanceName = headers[HEADERS.INSTANCE];
    let signature = headers[HEADERS.SIGNATURE];
    let now = opts.now || Date.now();
    let maxSkewMs = opts.maxSkewMs || config.pgHelper.signing.maxSkewMs;

    if( !opts.publicKeys || !opts.publicKeys.length ) {
      return {ok: false, error: 'no public keys configured'};
    }
    if( !opts.instanceName ) {
      return {ok: false, error: 'instance name not configured'};
    }
    if( !timestamp || !nonce || !instanceName || !signature ) {
      return {ok: false, error: 'missing signature headers'};
    }
    if( instanceName !== opts.instanceName ) {
      return {ok: false, error: 'request is for another instance'};
    }
    if( !/^\d+$/.test(timestamp) || Math.abs(now - parseInt(timestamp)) > maxSkewMs ) {
      return {ok: false, error: 'timestamp outside the allowed window'};
    }

    let data = Buffer.from(this.canonical({
      method : req.method,
      path : req.path,
      instanceName,
      timestamp,
      nonce,
      body : req.body
    }));
    let sig = Buffer.from(signature, 'base64');

    let valid = opts.publicKeys.some(key => {
      try {
        return crypto.verify(null, data, key, sig);
      } catch(e) {
        return false;
      }
    });
    if( !valid ) {
      return {ok: false, error: 'invalid signature'};
    }

    // only check (and record) the nonce for valid signatures so unsigned requests
    // can't fill the cache
    this._pruneNonces(now);
    if( this.nonces.has(nonce) ) {
      return {ok: false, error: 'replayed request'};
    }
    this.nonces.set(nonce, now + (maxSkewMs * 2));

    return {ok: true};
  }

  /**
   * @method _pruneNonces
   * @description remove expired nonces.  A nonce only needs to be remembered while its
   * timestamp is inside the allowed window.
   *
   * @param {Number} now current time in ms
   */
  _pruneNonces(now) {
    for( let [nonce, expires] of this.nonces ) {
      if( expires < now ) this.nonces.delete(nonce);
    }
  }

}

const instance = new PgHelperAuth();
export default instance;
