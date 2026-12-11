import { assert } from 'chai';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { reset } from '../helpers/db.js';
import { createOrg, createInstance, createDatabase, createInstanceUser } from '../helpers/fixtures.js';
import ProxyConnection from '../../services/gateway/lib/pg-proxy/proxy-connection.js';

const ORG = 'pgp-restore-org';
const USER = 'pgp-restore-user';

/**
 * @function createConnection
 * @description create a ProxyConnection with a fake client socket for a user login
 *
 * @param {String} database database name
 *
 * @returns {ProxyConnection}
 */
function createConnection(database) {
  const socket = new EventEmitter();
  socket.remoteAddress = '127.0.0.1';
  socket.setKeepAlive = () => {};
  socket.write = () => true;
  socket.destroy = () => {};
  const conn = new ProxyConnection(socket, { registerConnection() {} }, 'pgp-restore-session');
  conn.startupProperties = { user: USER, database };
  conn.dbOrganization = ORG;
  return conn;
}

/**
 * New postgres connections must be refused while a restore or archive job owns the
 * instance: client sessions would block pg_restore from dropping the databases.
 */
describe('pg-proxy during restore and archive', function () {

  before(async function () {
    await reset();
    await createOrg({ name: ORG, title: 'PG Proxy Restore Org' });
    for( let state of ['RESTORING', 'ARCHIVING', 'RUN'] ) {
      let inst = 'inst-pgp-'+state.toLowerCase();
      await createInstance(ORG, { name: inst, state });
      await createDatabase(ORG, inst, { name: 'db-'+state.toLowerCase() });
      await createInstanceUser(ORG, inst, { username: USER, type: 'USER', password: 'x' });
    }
  });

  after(async function () {
    await reset();
  });

  afterEach(function () {
    sinon.restore();
  });

  for( let state of ['RESTORING', 'ARCHIVING'] ) {
    it(`refuses connections to a ${state} instance`, async function () {
      const conn = createConnection('db-'+state.toLowerCase());
      const notice = sinon.stub(conn, 'sendNotice').resolves();

      const ok = await conn.checkUserAccess();
      assert.isFalse(ok);
      assert.equal(notice.firstCall.args[2], 'Instance Not Running');
      assert.include(notice.firstCall.args[3], state);
    });
  }

  it('positive control: allows connections to a RUN instance', async function () {
    const conn = createConnection('db-run');
    const notice = sinon.stub(conn, 'sendNotice').resolves();
    assert.isTrue(await conn.checkUserAccess());
    assert.isFalse(notice.called);
  });

});
