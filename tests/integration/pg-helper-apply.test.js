import { assert } from 'chai';
import crypto from 'crypto';
import PG from 'pg';
import { createApp } from '../../services/pg-helpers/lib/app.js';
import pgHelperAuth from '../../services/lib/pg-helper-auth.js';
import remoteExec from '../../services/lib/pg-helper-remote-exec.js';
import config from '../../services/lib/config.js';
import { instance as instanceModel } from '../../services/models/index.js';

/**
 * The pg-helper sidecar app, run against the test postgres container (port 15432) instead of
 * the instance's unix socket.  Requests go through the admin service's signed client
 * (lib/pg-helper-remote-exec.js).  Roles are cluster wide, every role created here is
 * dropped in after().
 */

const RAND = Math.random().toString(36).slice(2, 8);
const INSTANCE = `inst-helper-${RAND}`;
const ROLE_A = `helper-a-${RAND}`;
const ROLE_B = `helper-b-${RAND}`;
const ROLE_C = `helper-c-${RAND}`;
const AUTHENTICATOR = config.pgRest.authenticator.username;

const BASE_CON = {
  host: 'localhost',
  port: 15432,
  user: 'postgres',
  password: 'postgres',
  database: 'postgres'
};

/**
 * @function sql
 * @description run a query against the test cluster as postgres
 *
 * @param {String} text sql
 * @param {Array} params
 *
 * @returns {Promise<Object>} pg result
 */
async function sql(text, params=[]) {
  let client = new PG.Client(BASE_CON);
  await client.connect();
  try {
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}

/**
 * @function canLogin
 * @description true if the role can log in with the password (test cluster uses
 * password auth over tcp)
 *
 * @param {String} user
 * @param {String} password
 *
 * @returns {Promise<Boolean>}
 */
async function canLogin(user, password) {
  let client = new PG.Client({...BASE_CON, user, password});
  try {
    await client.connect();
    await client.end();
    return true;
  } catch(e) {
    return false;
  }
}

describe('pg-helper sidecar apply users (integration)', function () {

  let server, orig, keys, hadAuthenticator;

  before(async function () {
    keys = crypto.generateKeyPairSync('ed25519');
    orig = {port: config.pgHelper.port, privateKey: config.pgHelper.signing.privateKey};

    let app = createApp({
      instanceName : INSTANCE,
      publicKeys : keys.publicKey.export({type: 'spki', format: 'pem'}),
      connection : BASE_CON
    });
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });

    config.pgHelper.port = server.address().port;
    config.pgHelper.signing.privateKey = keys.privateKey.export({type: 'pkcs8', format: 'pem'});
    pgHelperAuth._privateKey = null;

    let resp = await sql('SELECT 1 FROM pg_roles WHERE rolname = $1', [AUTHENTICATOR]);
    hadAuthenticator = resp.rows.length > 0;
  });

  after(async function () {
    config.pgHelper.port = orig.port;
    config.pgHelper.signing.privateKey = orig.privateKey;
    pgHelperAuth._privateKey = null;
    if( server ) server.close();
    for( let role of [ROLE_A, ROLE_B, ROLE_C] ) {
      await sql(`DROP ROLE IF EXISTS "${role}"`);
    }
    if( !hadAuthenticator ) await sql(`DROP ROLE IF EXISTS "${AUTHENTICATOR}"`);
  });

  const target = {name: INSTANCE, hostname: '127.0.0.1'};

  it('creates missing roles and updates passwords of existing ones', async function () {
    let users = await instanceModel._applyUsers(target, [
      {username: ROLE_A, type: 'USER', password: 'first-a'},
      {username: AUTHENTICATOR, type: 'PGREST', password: 'auth-pass'}
    ]);
    assert.sameDeepMembers(users.filter(u => u.username === ROLE_A), [{username: ROLE_A, action: 'created'}]);

    users = await instanceModel._applyUsers(target, [
      {username: ROLE_A, type: 'USER', password: 'second-a'},
      {username: ROLE_B, type: 'SERVICE_ACCOUNT', password: 'first-b'}
    ]);
    assert.deepEqual(users, [
      {username: ROLE_A, action: 'updated'},
      {username: ROLE_B, action: 'created'}
    ]);

    let resp = await sql(`SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY($1)`, [[ROLE_A, ROLE_B]]);
    assert.lengthOf(resp.rows, 2);
    assert.isTrue(resp.rows.every(r => r.rolcanlogin));

    // password hash changed to the new value
    resp = await sql(`SELECT rolpassword FROM pg_authid WHERE rolname = $1`, [ROLE_A]);
    assert.match(resp.rows[0].rolpassword, /^SCRAM-SHA-256/);
    // only meaningful when the test cluster enforces passwords over tcp
    if( !(await canLogin(ROLE_A, 'wrong-password')) ) {
      assert.isTrue(await canLogin(ROLE_A, 'second-a'));
      assert.isFalse(await canLogin(ROLE_A, 'first-a'));
    }
  });

  it('grants non system roles to the authenticator and makes the authenticator NOINHERIT', async function () {
    let resp = await sql(`
      SELECT r.rolname FROM pg_auth_members m
      JOIN pg_roles r ON r.oid = m.roleid
      JOIN pg_roles a ON a.oid = m.member
      WHERE a.rolname = $1 AND r.rolname = ANY($2)`, [AUTHENTICATOR, [ROLE_A, ROLE_B]]);
    assert.sameMembers(resp.rows.map(r => r.rolname), [ROLE_A, ROLE_B]);

    if( !hadAuthenticator ) {
      resp = await sql(`SELECT rolinherit FROM pg_roles WHERE rolname = $1`, [AUTHENTICATOR]);
      assert.isFalse(resp.rows[0].rolinherit);
    }
  });

  it('applies all users in one transaction (nothing changes when one fails)', async function () {
    let before = await sql(`SELECT rolpassword FROM pg_authid WHERE rolname = $1`, [ROLE_A]);
    let resp = await remoteExec(target, '/users/apply', {body: {users: [
      {username: ROLE_A, type: 'USER', password: 'third-a'},
      {username: ROLE_C, type: 'USER', password: 'c'},
      // reserved role name, CREATE ROLE fails
      {username: `pg_reserved_${RAND}`, type: 'USER', password: 'x'}
    ]}});
    assert.equal(resp.status, 500);
    let body = await resp.json();
    assert.include(body.error, 'reserved');
    assert.notInclude(JSON.stringify(body), 'third-a');

    let after = await sql(`SELECT rolpassword FROM pg_authid WHERE rolname = $1`, [ROLE_A]);
    assert.equal(after.rows[0].rolpassword, before.rows[0].rolpassword);
    let c = await sql(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [ROLE_C]);
    assert.lengthOf(c.rows, 0);
  });

  it('rejects invalid bodies', async function () {
    let resp = await remoteExec(target, '/users/apply', {body: {users: [{username: ROLE_C, type: 'NOPE', password: 'x'}]}});
    assert.equal(resp.status, 500);
    resp = await remoteExec(target, '/users/apply', {body: {users: []}});
    assert.equal(resp.status, 500);
  });

  describe('request authentication', function () {

    let url;
    before(function () {
      url = `http://127.0.0.1:${config.pgHelper.port}/users/apply`;
    });

    it('rejects unsigned requests', async function () {
      let resp = await fetch(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({users: [{username: ROLE_C, type: 'USER', password: 'x'}]})
      });
      assert.equal(resp.status, 401);
    });

    it('rejects requests signed with another key', async function () {
      let other = crypto.generateKeyPairSync('ed25519');
      let body = JSON.stringify({users: [{username: ROLE_C, type: 'USER', password: 'x'}]});
      let headers = pgHelperAuth.sign({method: 'POST', path: '/users/apply', instanceName: INSTANCE, body, privateKey: other.privateKey});
      let resp = await fetch(url, {method: 'POST', headers: {...headers, 'Content-Type': 'application/json'}, body});
      assert.equal(resp.status, 401);
    });

    it('rejects requests signed for another instance', async function () {
      let resp = await remoteExec({name: 'inst-other', hostname: '127.0.0.1'}, '/users/apply',
        {body: {users: [{username: ROLE_C, type: 'USER', password: 'x'}]}});
      assert.equal(resp.status, 401);
    });

    it('rejects a replayed request', async function () {
      let body = JSON.stringify({users: [{username: ROLE_A, type: 'USER', password: 'replay'}]});
      let headers = {...pgHelperAuth.sign({method: 'POST', path: '/users/apply', instanceName: INSTANCE, body}), 'Content-Type': 'application/json'};
      let first = await fetch(url, {method: 'POST', headers, body});
      assert.equal(first.status, 200);
      let second = await fetch(url, {method: 'POST', headers, body});
      assert.equal(second.status, 401);
    });

    it('rejects a signed request with a modified body', async function () {
      let body = JSON.stringify({users: [{username: ROLE_A, type: 'USER', password: 'a'}]});
      let headers = {...pgHelperAuth.sign({method: 'POST', path: '/users/apply', instanceName: INSTANCE, body}), 'Content-Type': 'application/json'};
      let resp = await fetch(url, {method: 'POST', headers, body: body.replace(ROLE_A, 'postgres')});
      assert.equal(resp.status, 401);
    });

    it('_applyUsers reports a signature rejection clearly', async function () {
      try {
        await instanceModel._applyUsers({name: 'inst-other', hostname: '127.0.0.1'}, [{username: ROLE_C, type: 'USER', password: 'x'}]);
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'rejected the request signature');
      }
    });

    it('has no other endpoints', async function () {
      for( let path of ['/sync-user', '/grant', '/link'] ) {
        let resp = await remoteExec(target, path, {body: {}});
        assert.equal(resp.status, 404, path);
      }
    });
  });

});
