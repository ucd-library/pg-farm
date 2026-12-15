import { assert } from 'chai';
import sinon from 'sinon';
import { instance as instanceModel, passwordRotation } from '../../services/models/index.js';
import client from '../../services/lib/pg-admin-client.js';
import config from '../../services/lib/config.js';
import utils from '../../services/lib/utils.js';

/**
 * @function makeCtx
 * @description minimal context for the sync/rotation tests
 *
 * @param {Object} instance instance overrides
 *
 * @returns {Object}
 */
function makeCtx(instance={}) {
  let ctx = {
    requestor : 'test',
    logSignal : {},
    organization : {name: 'my-org'},
    instance : Object.assign({
      instance_id : 'inst-id-1',
      name : 'inst-mydb',
      hostname : 'inst-mydb-my-org',
      port : 5432,
      state : 'RUN'
    }, instance)
  };
  ctx.clone = () => {
    let c = {...ctx};
    c.update = async obj => { if( obj.database ) c.database = {name: obj.database}; };
    return c;
  };
  return ctx;
}

const USERS = [
  {username: 'postgres', type: 'ADMIN', password: 'pg-old', pending_password: null},
  {username: 'pgfarm-authenticator', type: 'PGREST', password: 'auth-old', pending_password: null},
  {username: 'alice', type: 'USER', password: 'alice-old', pending_password: null},
  {username: 'svc-bot', type: 'SERVICE_ACCOUNT', password: 'svc-old', pending_password: null},
  {username: 'pgfarm-public', type: 'PUBLIC', password: config.pgInstance.publicRole.password, pending_password: null}
];

describe('instance user sync and password rotation', function () {

  let ctx, applyUsers, setPending, promote, pgRestRestart;
  beforeEach(function () {
    ctx = makeCtx();
    sinon.stub(client, 'getInstanceUsers').resolves(USERS.map(u => ({...u})));
    sinon.stub(client, 'getInstanceDatabases').resolves([{name: 'mydb'}, {name: 'otherdb'}]);
    setPending = sinon.stub(client, 'setInstanceUserPendingPasswords').resolves(1);
    promote = sinon.stub(client, 'promoteInstanceUserPendingPasswords').resolves(1);
    applyUsers = sinon.stub(instanceModel, '_applyUsers').callsFake(async (inst, users) =>
      users.map(u => ({username: u.username, action: 'updated'})));
    pgRestRestart = sinon.stub(instanceModel.models.pgRest, 'restart').resolves();
  });
  afterEach(function () {
    sinon.restore();
    instanceModel.syncing = {};
  });

  describe('syncUsers', function () {

    it('applies the stored passwords of every user type, without changing them', async function () {
      let result = await instanceModel.syncUsers(ctx);
      let sent = applyUsers.firstCall.args[1];
      assert.deepEqual(sent.map(u => u.username), USERS.map(u => u.username));
      assert.deepEqual(sent.map(u => u.password), USERS.map(u => u.password));
      assert.deepEqual(setPending.firstCall.args[1], []);
      assert.isFalse(promote.called);
      assert.isFalse(pgRestRestart.called);
      assert.isFalse(result.pgRestRestarted);
    });

    it('never sends a password field it should not (only username, type, password)', async function () {
      await instanceModel.syncUsers(ctx);
      for( let u of applyUsers.firstCall.args[1] ) {
        assert.sameMembers(Object.keys(u), ['username', 'type', 'password']);
      }
    });

    it('retries a pending password left by a failed sync and promotes it', async function () {
      client.getInstanceUsers.resolves(USERS.map(u => u.username === 'alice' ? {...u, pending_password: 'alice-new'} : {...u}));
      await instanceModel.syncUsers(ctx);
      let alice = applyUsers.firstCall.args[1].find(u => u.username === 'alice');
      assert.equal(alice.password, 'alice-new');
      assert.deepEqual(promote.firstCall.args[1], ['alice']);
    });

    it('rotates every password except the public user, in order pending -> apply -> promote', async function () {
      let result = await instanceModel.syncUsers(ctx, {rotate: true});
      let sent = applyUsers.firstCall.args[1];
      for( let u of sent ) {
        let old = USERS.find(o => o.username === u.username);
        if( u.type === 'PUBLIC' ) assert.equal(u.password, config.pgInstance.publicRole.password);
        else assert.notEqual(u.password, old.password);
      }
      let pending = setPending.firstCall.args[1];
      assert.sameMembers(pending.map(u => u.username), ['postgres', 'pgfarm-authenticator', 'alice', 'svc-bot']);
      assert.isTrue(setPending.calledBefore(applyUsers));
      assert.isTrue(applyUsers.calledBefore(promote));
      assert.sameMembers(promote.firstCall.args[1], ['postgres', 'pgfarm-authenticator', 'alice', 'svc-bot']);
      // authenticator changed -> restart PostgREST for each database
      assert.deepEqual(pgRestRestart.getCalls().map(c => c.args[0].database.name), ['mydb', 'otherdb']);
      assert.isTrue(result.pgRestRestarted);
      assert.isTrue(result.rotated);
    });

    it('keeps the pending passwords when the apply fails', async function () {
      applyUsers.rejects(new Error('pg-helper down'));
      try {
        await instanceModel.syncUsers(ctx, {rotate: true});
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'pg-helper down');
      }
      assert.isTrue(setPending.calledOnce);
      assert.isFalse(promote.called);
      assert.isFalse(pgRestRestart.called);
    });

    it('restartPgRest false skips the PostgREST restart even when rotating', async function () {
      await instanceModel.syncUsers(ctx, {rotate: true, restartPgRest: false});
      assert.isFalse(pgRestRestart.called);
    });

    it('restartPgRest true always restarts PostgREST', async function () {
      await instanceModel.syncUsers(ctx, {restartPgRest: true});
      assert.equal(pgRestRestart.callCount, 2);
    });

    it('ignores users of unknown types', async function () {
      client.getInstanceUsers.resolves([...USERS, {username: 'weird', type: 'OTHER', password: 'x'}]);
      await instanceModel.syncUsers(ctx);
      assert.notInclude(applyUsers.firstCall.args[1].map(u => u.username), 'weird');
    });

    it('refuses a second sync of the same instance while one is running', async function () {
      let release;
      applyUsers.callsFake(() => new Promise(r => { release = () => r([]); }));
      let first = instanceModel.syncUsers(ctx);
      await utils.sleep(10);
      try {
        await instanceModel.syncUsers(ctx);
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'already running');
      }
      release();
      await first;
      // lock released
      applyUsers.resolves([]);
      await instanceModel.syncUsers(ctx);
    });
  });

  describe('_applyUsers', function () {

    beforeEach(function () {
      applyUsers.restore();
    });

    it('fails clearly when the pg-helper cannot be reached', async function () {
      // nothing listens on this host/port
      let inst = {name: 'inst-x', hostname: '127.0.0.1'};
      let orig = config.pgHelper.port;
      let origKey = config.pgHelper.signing.privateKey;
      config.pgHelper.port = 1;
      config.pgHelper.signing.privateKey = (await import('crypto')).generateKeyPairSync('ed25519')
        .privateKey.export({type: 'pkcs8', format: 'pem'});
      let pgHelperAuth = (await import('../../services/lib/pg-helper-auth.js')).default;
      pgHelperAuth._privateKey = null;
      try {
        await instanceModel._applyUsers(inst, [{username: 'a', type: 'USER', password: 'x'}], {attempts: 2, retryDelay: 1});
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'Unable to reach the pg-helper for instance inst-x');
      } finally {
        config.pgHelper.port = orig;
        config.pgHelper.signing.privateKey = origKey;
        pgHelperAuth._privateKey = null;
      }
    });
  });

  describe('passwordRotation', function () {

    let updateRotation;
    beforeEach(function () {
      updateRotation = sinon.stub(client, 'updatePasswordRotation').resolves({});
    });

    it('rotate records success', async function () {
      await passwordRotation.rotate(ctx);
      assert.isTrue(applyUsers.calledOnce);
      let args = updateRotation.firstCall.args[1];
      assert.isFalse(args.due);
      assert.isNull(args.lastError);
      assert.instanceOf(args.rotatedAt, Date);
    });

    it('rotate records the error and rethrows', async function () {
      applyUsers.rejects(new Error('boom'));
      try {
        await passwordRotation.rotate(ctx);
        assert.fail('should throw');
      } catch(e) {}
      let args = updateRotation.firstCall.args[1];
      assert.equal(args.lastError, 'boom');
      assert.notProperty(args, 'due');
    });

    it('rotateAll rotates RUN instances, marks SLEEP instances due and skips the rest', async function () {
      let states = config.pgInstance.states;
      sinon.stub(client, 'getInstances').resolves([
        {instance_id: 'i1', name: 'inst-1', organization_id: 'o', state: states.RUN},
        {instance_id: 'i2', name: 'inst-2', organization_id: 'o', state: states.SLEEP},
        {instance_id: 'i3', name: 'inst-3', organization_id: 'o', state: states.ARCHIVE},
        {instance_id: 'i4', name: 'inst-4', organization_id: 'o', state: states.RUN}
      ]);
      // createContext hits the admin db, the rotate stub doesn't need a real context
      let seen = [];
      sinon.stub(passwordRotation, 'rotate').callsFake(async c => { seen.push(c); });
      sinon.stub(passwordRotation, '_createContext').callsFake(async opts => opts.instance);

      let summary = await passwordRotation.rotateAll({logSignal: {}});
      assert.sameMembers(seen, ['i1', 'i4']);
      assert.deepEqual(updateRotation.getCalls().map(c => [c.args[0], c.args[1]]), [['i2', {due: true}]]);
      assert.deepEqual(summary, {total: 4, rotated: 2, markedDue: 1, failed: 0, skipped: 1});
    });

    it('rotateAll counts failures and keeps going', async function () {
      let states = config.pgInstance.states;
      sinon.stub(client, 'getInstances').resolves([
        {instance_id: 'i1', state: states.RUN},
        {instance_id: 'i2', state: states.RUN}
      ]);
      sinon.stub(passwordRotation, '_createContext').callsFake(async opts => opts.instance);
      sinon.stub(passwordRotation, 'rotate').callsFake(async id => { if( id === 'i1' ) throw new Error('x'); });
      let summary = await passwordRotation.rotateAll({logSignal: {}});
      assert.equal(summary.failed, 1);
      assert.equal(summary.rotated, 1);
    });

    it('rotateDue rotates running instances that are due and keeps going on failure', async function () {
      sinon.stub(client, 'getPasswordRotationDue').resolves([
        {instance_id: 'i1', name: 'inst-1', organization_id: 'o'},
        {instance_id: 'i2', name: 'inst-2', organization_id: 'o'}
      ]);
      sinon.stub(passwordRotation, '_createContext').callsFake(async opts => opts.instance);
      sinon.stub(utils, 'isAlive').resolves(true);
      let rotate = sinon.stub(passwordRotation, 'rotate').callsFake(async id => { if( id === 'i1' ) throw new Error('x'); });
      let summary = await passwordRotation.rotateDue();
      assert.deepEqual(rotate.getCalls().map(c => c.args[0]), ['i1', 'i2']);
      assert.deepEqual(summary, {rotated: 1, failed: 1, notReady: 0});
    });

    it('rotateDue leaves instances that are not accepting connections yet for the next sweep', async function () {
      sinon.stub(client, 'getPasswordRotationDue').resolves([
        {instance_id: 'i1', name: 'inst-1', organization_id: 'o', hostname: 'inst-1', port: 5432}
      ]);
      sinon.stub(utils, 'isAlive').resolves(false);
      let rotate = sinon.stub(passwordRotation, 'rotate').resolves();
      let summary = await passwordRotation.rotateDue();
      assert.isFalse(rotate.called);
      assert.deepEqual(summary, {rotated: 0, failed: 0, notReady: 1});
    });
  });

});
