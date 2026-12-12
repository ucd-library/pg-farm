import { assert } from 'chai';
import sinon from 'sinon';
import { reset } from '../helpers/db.js';
import { createOrg, createInstance } from '../helpers/fixtures.js';
import { users } from '../helpers/auth.js';
import { request } from '../helpers/app.js';
import { instance as instanceModel, passwordRotation } from '../../services/models/index.js';
import pgAdminClient from '../../services/lib/pg-admin-client.js';
import utils from '../../services/lib/utils.js';

const ORG = 'api-rotate-org';
const INST_RUN = 'inst-api-rotate-run';
const INST_SLEEP = 'inst-api-rotate-sleep';

describe('password rotation API', function () {

  let runId, sleepId;

  before(async function () {
    await reset();
    await createOrg({ name: ORG, title: 'API Rotate Org' });
    runId = (await createInstance(ORG, { name: INST_RUN, state: 'RUN' })).instance_id;
    sleepId = (await createInstance(ORG, { name: INST_SLEEP, state: 'SLEEP' })).instance_id;
  });

  after(async function () {
    await reset();
  });

  afterEach(function () {
    sinon.restore();
  });

  describe('rotation status (admin db)', function () {

    it('defaults to never rotated', async function () {
      let status = await pgAdminClient.getPasswordRotation(runId);
      assert.isFalse(status.due);
      assert.isNull(status.rotated_at);
    });

    it('updatePasswordRotation keeps fields that are not passed', async function () {
      let rotatedAt = new Date('2026-12-06T11:00:00Z');
      await pgAdminClient.updatePasswordRotation(runId, {rotatedAt, lastAttemptAt: rotatedAt, lastError: null, due: false});
      await pgAdminClient.updatePasswordRotation(runId, {lastError: 'boom'});
      let status = await pgAdminClient.getPasswordRotation(runId);
      assert.equal(status.last_error, 'boom');
      assert.equal(new Date(status.rotated_at).toISOString(), new Date('2026-12-06T11:00:00Z').toISOString());
      assert.isFalse(status.due);
    });

    it('getPasswordRotationDue only returns due instances that are running', async function () {
      await pgAdminClient.updatePasswordRotation(sleepId, {due: true});
      let due = await pgAdminClient.getPasswordRotationDue();
      assert.notInclude(due.map(d => d.instance_id), sleepId);

      await pgAdminClient.updatePasswordRotation(runId, {due: true});
      due = await pgAdminClient.getPasswordRotationDue();
      assert.deepEqual(due.map(d => d.instance_id), [runId]);
      await pgAdminClient.updatePasswordRotation(runId, {due: false});
    });
  });

  describe('GET /api/admin/password-rotation', function () {

    it('returns 403 for non-admin users', async function () {
      const res = await request(users.user).get('/api/admin/password-rotation');
      assert.equal(res.status, 403);
    });

    it('returns the status of every instance', async function () {
      const res = await request(users.admin).get('/api/admin/password-rotation');
      assert.equal(res.status, 200);
      let sleep = res.body.find(r => r.instance === INST_SLEEP);
      assert.isTrue(sleep.due);
      assert.equal(sleep.organization, ORG);
      let run = res.body.find(r => r.instance === INST_RUN);
      assert.equal(run.lastError, 'boom');
    });
  });

  describe('POST /api/admin/password-rotation/run', function () {

    it('returns 403 for non-admin users', async function () {
      const res = await request(users.user).post('/api/admin/password-rotation/run');
      assert.equal(res.status, 403);
    });

    it('starts the rotation of all instances', async function () {
      const rotateAll = sinon.stub(passwordRotation, 'rotateAll').resolves({});
      const res = await request(users.admin).post('/api/admin/password-rotation/run');
      assert.equal(res.status, 202);
      assert.deepEqual(res.body, {started: true});
      assert.isTrue(rotateAll.calledOnce);
    });
  });

  describe('POST /api/instance/:org/:instance/sync-users', function () {

    const URL = `/api/instance/${ORG}/${INST_RUN}/sync-users`;

    beforeEach(function () {
      sinon.stub(utils, 'isAlive').resolves(true);
    });

    it('returns 403 for non-admin users', async function () {
      const res = await request(users.user).post(URL);
      assert.equal(res.status, 403);
    });

    it('syncs the stored passwords', async function () {
      const sync = sinon.stub(instanceModel, 'syncUsers').resolves({instance: INST_RUN, users: []});
      const res = await request(users.admin).post(URL);
      assert.equal(res.status, 200);
      assert.equal(res.body.instance, INST_RUN);
      assert.deepEqual(sync.firstCall.args[1], {restartPgRest: undefined});
    });

    it('hard-reset always restarts PostgREST', async function () {
      const sync = sinon.stub(instanceModel, 'syncUsers').resolves({});
      await request(users.admin).post(URL+'?hard-reset=true');
      assert.deepEqual(sync.firstCall.args[1], {restartPgRest: true});
    });

    it('update-passwords rotates and records the rotation', async function () {
      const rotate = sinon.stub(passwordRotation, 'rotate').resolves({rotated: true});
      const res = await request(users.admin).post(URL+'?update-passwords=true');
      assert.equal(res.status, 200);
      assert.isTrue(res.body.rotated);
      assert.isTrue(rotate.calledOnce);
    });

    it('returns an error when the sync fails', async function () {
      sinon.stub(instanceModel, 'syncUsers').rejects(new Error('pg-helper rejected the request signature'));
      const res = await request(users.admin).post(URL);
      assert.isAtLeast(res.status, 400);
    });
  });

});
