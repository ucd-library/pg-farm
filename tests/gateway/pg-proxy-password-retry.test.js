import { assert } from 'chai';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { reset, query } from '../helpers/db.js';
import { createOrg, createInstance, createDatabase, createInstanceUser } from '../helpers/fixtures.js';
import ProxyConnection from '../../services/gateway/lib/pg-proxy/proxy-connection.js';
import pgAdminClient from '../../services/lib/pg-admin-client.js';

const ORG = 'pgp-retry-org';
const INST = 'inst-pgp-retry';
const DB = 'db-pgp-retry';
const USER = 'pgp-retry-user';

/**
 * @function createConnection
 * @description create a ProxyConnection with a fake client socket and a fake tcp server
 *
 * @returns {ProxyConnection}
 */
function createConnection() {
  const socket = new EventEmitter();
  socket.remoteAddress = '127.0.0.1';
  socket.setKeepAlive = () => {};
  socket.write = () => true;
  socket.destroy = () => {};
  const server = { registerConnection() {}, unregisterConnection: sinon.spy() };
  const conn = new ProxyConnection(socket, server, 'pgp-retry-session');
  conn.startupProperties = { user: USER, database: DB };
  conn.dbOrganization = ORG;
  return conn;
}

/**
 * @function errorMessage
 * @description build a postgres ErrorResponse message
 *
 * @param {String} code sqlstate
 * @param {String} message
 *
 * @returns {Buffer}
 */
function errorMessage(code, message) {
  let fields = Buffer.concat([
    Buffer.from('SFATAL\0'),
    Buffer.from('C'+code+'\0'),
    Buffer.from('M'+message+'\0'),
    Buffer.from([0])
  ]);
  let header = Buffer.alloc(5);
  header[0] = 'E'.charCodeAt(0);
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}

/**
 * @function setPasswords
 * @description set the stored and pending password of the test user
 *
 * @param {String} password
 * @param {String|null} pending
 */
async function setPasswords(password, pending) {
  await query(`
    UPDATE pgfarm.instance_user iu SET password = $1, pending_password = $2
    FROM pgfarm.user u WHERE u.user_id = iu.user_id AND u.username = $3`, [password, pending, USER]);
}

/**
 * During a password sync/rotation the new password is applied to the instance just before it
 * becomes the stored password.  A login in that window sends the old password; the proxy
 * retries once with the pending password.
 */
describe('pg-proxy password retry', function () {

  before(async function () {
    await reset();
    await createOrg({ name: ORG, title: 'PG Proxy Retry Org' });
    await createInstance(ORG, { name: INST, state: 'RUN' });
    await createDatabase(ORG, INST, { name: DB });
    await createInstanceUser(ORG, INST, { username: USER, type: 'USER', password: 'old' });
  });

  after(async function () {
    await reset();
  });

  afterEach(function () {
    sinon.restore();
  });

  /**
   * @function loggedInConnection
   * @description a connection that passed checkUserAccess and sent the stored password
   *
   * @returns {Promise<ProxyConnection>}
   */
  async function loggedInConnection() {
    const conn = createConnection();
    sinon.stub(conn, 'sendNotice').resolves();
    assert.isTrue(await conn.checkUserAccess());
    conn.sentPassword = conn.pgFarmUser.password;
    conn.serverSocket = new EventEmitter();
    conn.handlingJwtAuth = true;
    return conn;
  }

  it('the instance user view exposes the pending password', async function () {
    await setPasswords('old', 'new');
    const conn = createConnection();
    sinon.stub(conn, 'sendNotice').resolves();
    await conn.checkUserAccess();
    assert.equal(conn.pgFarmUser.pending_password, 'new');
  });

  it('retries once with the pending password after 28P01', async function () {
    await setPasswords('old', null);
    const conn = await loggedInConnection();
    await setPasswords('old', 'new');
    const oldSocket = conn.serverSocket;
    const create = sinon.stub(conn, 'createServerSocket').resolves();

    await conn._onServerSocketData(errorMessage('28P01', 'password authentication failed'));

    assert.isTrue(create.calledOnceWith(true));
    assert.equal(conn.pgFarmUser.password, 'new');
    assert.isFalse(conn.startUpMsgSent);
    assert.isTrue(conn.server.unregisterConnection.calledOnceWith(oldSocket));
    assert.isFalse(conn.sendNotice.called);

    // second failure is reported to the client
    conn.sentPassword = 'new';
    sinon.stub(conn, 'closeSockets').resolves();
    await conn._onServerSocketData(errorMessage('28P01', 'password authentication failed'));
    assert.isTrue(create.calledOnce);
    assert.isTrue(conn.sendNotice.calledOnce);
  });

  it('retries with the stored password when the promote already happened', async function () {
    await setPasswords('old', null);
    const conn = await loggedInConnection();
    await setPasswords('newer', null);
    const create = sinon.stub(conn, 'createServerSocket').resolves();
    await conn._onServerSocketData(errorMessage('28P01', 'password authentication failed'));
    assert.isTrue(create.calledOnce);
    assert.equal(conn.pgFarmUser.password, 'newer');
  });

  it('does not retry when there is no other password to try', async function () {
    await setPasswords('old', null);
    const conn = await loggedInConnection();
    const create = sinon.stub(conn, 'createServerSocket').resolves();
    sinon.stub(conn, 'closeSockets').resolves();
    await conn._onServerSocketData(errorMessage('28P01', 'password authentication failed'));
    assert.isFalse(create.called);
    assert.isTrue(conn.sendNotice.calledOnce);
  });

  it('does not retry other errors', async function () {
    await setPasswords('old', 'new');
    const conn = await loggedInConnection();
    const create = sinon.stub(conn, 'createServerSocket').resolves();
    sinon.stub(conn, 'closeSockets').resolves();
    await conn._onServerSocketData(errorMessage('3D000', 'database does not exist'));
    assert.isFalse(create.called);
  });

  it('keeps the startup message flag during a reconnect retry', async function () {
    await setPasswords('old', null);
    const conn = await loggedInConnection();
    conn.handlingJwtAuth = false;
    conn.awaitingReconnect = Date.now();
    conn.startUpMsgSent = true;
    await setPasswords('old', 'new');
    sinon.stub(conn, 'createServerSocket').resolves();
    await conn._onServerSocketData(errorMessage('28P01', 'password authentication failed'));
    assert.isTrue(conn.startUpMsgSent);
    assert.equal(conn.pgFarmUser.password, 'new');
  });

  it('refreshUserPassword loads the current password before a reconnect', async function () {
    await setPasswords('old', null);
    const conn = await loggedInConnection();
    await pgAdminClient.setInstanceUserPendingPasswords(conn.ctx.instance.instance_id, [{username: USER, password: 'rotated'}]);
    await pgAdminClient.promoteInstanceUserPendingPasswords(conn.ctx.instance.instance_id);
    await conn.refreshUserPassword();
    assert.equal(conn.pgFarmUser.password, 'rotated');
  });

});
