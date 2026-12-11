import { assert } from 'chai';
import sinon from 'sinon';
import { reset, query } from '../helpers/db.js';
import { createOrg, createInstance, createDatabase, createInstanceUser } from '../helpers/fixtures.js';
import { users } from '../helpers/auth.js';
import { request } from '../helpers/app.js';
import { backup } from '../../services/models/index.js';
import pgAdminClient from '../../services/lib/pg-admin-client.js';
import config from '../../services/lib/config.js';

const ORG = 'api-backup-org';
const INST = 'inst-api-backup';
const DB = 'api-backup-db';
const BASE = `/api/instance/${ORG}/${INST}`;

describe('backup API', function () {

  let instanceAdmin, instanceUser, inst;

  /**
   * @function asUser
   * @description build a request user object for an instance user fixture
   *
   * @param {Object} u fixture user
   * @returns {Object}
   */
  function asUser(u) {
    return { username: u.username, preferred_username: u.username, roles: [u.username] };
  }

  /**
   * @function completeRun
   * @description stub the backup run so it completes immediately without k8s
   *
   * @returns {sinon.SinonStub}
   */
  function completeRun() {
    return sinon.stub(backup, '_runBackup').callsFake(async (ctx, record) => {
      return pgAdminClient.updateBackupRecord(record.instance_backup_id, {
        status : 'COMPLETED',
        db_size_bytes : 1024,
        completed_at : new Date()
      });
    });
  }

  /**
   * @function waitForIdle
   * @description wait for in process backup runs to finish
   *
   * @returns {Promise<void>}
   */
  async function waitForIdle() {
    await Promise.all(Object.values(backup.running).map(r => r.promise.catch(() => {})));
  }

  before(async function () {
    await reset();
    await createOrg({ name: ORG, title: 'API Backup Org' });
    inst = await createInstance(ORG, { name: INST, state: 'RUN' });
    await createDatabase(ORG, INST, { name: DB });
    instanceAdmin = await createInstanceUser(ORG, INST, { username: 'api-backup-admin', type: 'ADMIN' });
    instanceUser = await createInstanceUser(ORG, INST, { username: 'api-backup-user', type: 'USER' });
  });

  after(async function () {
    await reset();
  });

  afterEach(async function () {
    await waitForIdle();
    sinon.restore();
    await query(`DELETE FROM pgfarm.instance_backup`);
    await query(`DELETE FROM pgfarm.instance_backup_config`);
  });

  describe('auth gates', function () {

    const instanceAdminRoutes = [
      ['get', '/backup'],
      ['post', '/backup'],
      ['put', '/backup/config'],
      ['delete', '/backup/config'],
      ['post', '/backup/config/test'],
    ];

    for (const [method, path] of instanceAdminRoutes) {
      it(`${method.toUpperCase()} ${path} returns 403 for anonymous`, async function () {
        const res = await request(null)[method](`${BASE}${path}`);
        assert.equal(res.status, 403);
      });

      it(`${method.toUpperCase()} ${path} returns 403 for a regular instance user`, async function () {
        const res = await request(asUser(instanceUser))[method](`${BASE}${path}`);
        assert.equal(res.status, 403);
      });
    }

    for (const path of ['/restore', '/archive']) {
      it(`POST ${path} returns 403 for an instance admin`, async function () {
        const res = await request(asUser(instanceAdmin)).post(`${BASE}${path}`);
        assert.equal(res.status, 403);
      });
    }
  });

  describe('GET /backup', function () {

    it('returns config and empty history', async function () {
      const res = await request(asUser(instanceAdmin)).get(`${BASE}/backup`);
      assert.equal(res.status, 200);
      assert.isFalse(res.body.config.isCustom);
      assert.equal(res.body.config.serviceAccount, config.backup.serviceAccount);
      assert.isNull(res.body.lastBackup);
      assert.deepEqual(res.body.history, []);
      assert.isTrue(res.body.userBackup.allowed);
      assert.isTrue(res.body.userBackup.rateLimited);
    });

    it('reports admins as not rate limited', async function () {
      const res = await request(users.admin).get(`${BASE}/backup`);
      assert.equal(res.status, 200);
      assert.isFalse(res.body.userBackup.rateLimited);
    });

    it('hides the PG Farm backup bucket from instance admins', async function () {
      completeRun();
      let res = await request(asUser(instanceAdmin)).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
      assert.isNull(res.body.location, 'start response should not include the PG Farm bucket');
      await waitForIdle();

      res = await request(asUser(instanceAdmin)).get(`${BASE}/backup`);
      assert.equal(res.status, 200);
      assert.isNull(res.body.config.root);
      assert.notProperty(res.body.config, 'defaultBucket');
      assert.isNull(res.body.lastBackup.location);
      assert.isNull(res.body.history[0].location);
      assert.notInclude(JSON.stringify(res.body), config.backup.bucket);
    });

    it('shows the PG Farm backup bucket to PG Farm admins', async function () {
      completeRun();
      let res = await request(users.admin).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
      await waitForIdle();

      res = await request(users.admin).get(`${BASE}/backup`);
      assert.equal(res.body.config.root, `gs://${config.backup.bucket}/${ORG}/${INST}`);
      assert.equal(res.body.config.defaultBucket, `gs://${config.backup.bucket}`);
      assert.match(res.body.lastBackup.location, new RegExp(`^gs://${config.backup.bucket}/`));
    });

    it('shows a custom location to instance admins', async function () {
      sinon.stub(backup, 'validateLocation').resolves({ bucket: 'lab-bucket', location: 'US-CENTRAL1' });
      let res = await request(asUser(instanceAdmin)).put(`${BASE}/backup/config`).send({ gcsPath: 'gs://lab-bucket/pgfarm' });
      assert.equal(res.status, 200);

      completeRun();
      res = await request(asUser(instanceAdmin)).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
      await waitForIdle();

      res = await request(asUser(instanceAdmin)).get(`${BASE}/backup`);
      assert.equal(res.body.config.root, `gs://lab-bucket/pgfarm/${ORG}/${INST}`);
      assert.match(res.body.lastBackup.location, /^gs:\/\/lab-bucket\/pgfarm\//);
    });
  });

  describe('POST /backup/config/test', function () {

    it('tests a location without saving it', async function () {
      const validate = sinon.stub(backup, 'validateLocation').resolves({ bucket: 'lab-bucket', location: 'US-CENTRAL1' });
      const res = await request(asUser(instanceAdmin)).post(`${BASE}/backup/config/test`).send({ gcsPath: 'gs://lab-bucket/pgfarm/' });
      assert.equal(res.status, 200);
      assert.isTrue(res.body.ok);
      assert.equal(res.body.gcsPath, 'gs://lab-bucket/pgfarm');
      assert.equal(res.body.bucket, 'lab-bucket');
      assert.lengthOf(res.body.checks, 5);
      assert.equal(validate.firstCall.args[0], 'gs://lab-bucket/pgfarm');

      const status = await request(asUser(instanceAdmin)).get(`${BASE}/backup`);
      assert.isFalse(status.body.config.isCustom, 'testing must not save the location');
    });

    it('tests the saved custom location when no path is given', async function () {
      const validate = sinon.stub(backup, 'validateLocation').resolves({ bucket: 'lab-bucket', location: 'US-CENTRAL1' });
      await request(asUser(instanceAdmin)).put(`${BASE}/backup/config`).send({ gcsPath: 'gs://lab-bucket/saved' });
      validate.resetHistory();

      const res = await request(asUser(instanceAdmin)).post(`${BASE}/backup/config/test`).send({});
      assert.equal(res.status, 200);
      assert.equal(res.body.gcsPath, 'gs://lab-bucket/saved');
      assert.equal(validate.firstCall.args[0], 'gs://lab-bucket/saved');
    });

    it('returns 400 with no path and no saved custom location', async function () {
      const validate = sinon.stub(backup, 'validateLocation');
      const res = await request(asUser(instanceAdmin)).post(`${BASE}/backup/config/test`).send({});
      assert.equal(res.status, 400);
      assert.match(res.body.message, /No custom backup location/);
      assert.isFalse(validate.called);
    });

    it('refuses the PG Farm backup bucket', async function () {
      const validate = sinon.stub(backup, 'validateLocation');
      const res = await request(asUser(instanceAdmin)).post(`${BASE}/backup/config/test`)
        .send({ gcsPath: `gs://${config.backup.bucket}/mine` });
      assert.equal(res.status, 400);
      assert.isFalse(validate.called);
    });

    it('returns the access check error', async function () {
      sinon.stub(backup, 'validateLocation').rejects(new backup.BackupError('Unable to write to gs://lab-bucket/pgfarm as sa. Make sure sa has the Storage Object Admin role'));
      const res = await request(asUser(instanceAdmin)).post(`${BASE}/backup/config/test`).send({ gcsPath: 'gs://lab-bucket/pgfarm' });
      assert.equal(res.status, 400);
      assert.match(res.body.message, /Storage Object Admin/);
    });
  });

  describe('backup location config', function () {

    it('rejects an invalid gs:// path', async function () {
      const res = await request(asUser(instanceAdmin)).put(`${BASE}/backup/config`).send({ gcsPath: 's3://nope' });
      assert.equal(res.status, 400);
      assert.match(res.body.message, /Invalid backup location/);
    });

    it('rejects the pgfarm backup bucket', async function () {
      const res = await request(asUser(instanceAdmin)).put(`${BASE}/backup/config`)
        .send({ gcsPath: `gs://${config.backup.bucket}/mine` });
      assert.equal(res.status, 400);
    });

    it('returns validation errors from the bucket check', async function () {
      sinon.stub(backup, 'validateLocation').rejects(new backup.BackupError('Bucket is in location US'));
      const res = await request(asUser(instanceAdmin)).put(`${BASE}/backup/config`).send({ gcsPath: 'gs://lab-bucket/pgfarm' });
      assert.equal(res.status, 400);
      assert.equal(res.body.message, 'Bucket is in location US');
      const cfg = await pgAdminClient.getBackupConfig(inst.instance_id);
      assert.isNull(cfg.gcs_path);
    });

    it('saves a validated location and clears it', async function () {
      const validate = sinon.stub(backup, 'validateLocation').resolves({ bucket: 'lab-bucket', location: 'US-CENTRAL1' });
      let res = await request(asUser(instanceAdmin)).put(`${BASE}/backup/config`).send({ gcsPath: 'gs://lab-bucket/pgfarm/' });
      assert.equal(res.status, 200);
      assert.equal(validate.firstCall.args[0], 'gs://lab-bucket/pgfarm');
      assert.isTrue(res.body.isCustom);
      assert.equal(res.body.root, `gs://lab-bucket/pgfarm/${ORG}/${INST}`);
      assert.equal(res.body.updatedBy, instanceAdmin.username);

      res = await request(asUser(instanceAdmin)).delete(`${BASE}/backup/config`);
      assert.equal(res.status, 200);
      assert.isFalse(res.body.isCustom);
    });
  });

  describe('POST /backup', function () {

    it('rate limits instance admins to one backup per day', async function () {
      const run = completeRun();

      let res = await request(asUser(instanceAdmin)).post(`${BASE}/backup`);
      assert.equal(res.status, 202, JSON.stringify(res.body));
      assert.equal(res.body.trigger, 'USER');
      assert.equal(res.body.status, 'RUNNING');
      await waitForIdle();

      res = await request(asUser(instanceAdmin)).post(`${BASE}/backup`);
      assert.equal(res.status, 429);
      assert.match(res.body.message, /contact the PG Farm administrators/);
      assert.equal(run.callCount, 1);

      const status = await request(asUser(instanceAdmin)).get(`${BASE}/backup`);
      assert.isFalse(status.body.userBackup.allowed);
      assert.equal(status.body.lastBackup.status, 'COMPLETED');
    });

    it('does not rate limit pgfarm admins', async function () {
      completeRun();
      let res = await request(users.admin).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
      assert.equal(res.body.trigger, 'ADMIN');
      await waitForIdle();

      res = await request(users.admin).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
    });

    it('returns 409 while a backup is running', async function () {
      let release;
      sinon.stub(backup, '_runBackup').returns(new Promise(resolve => release = resolve));

      let res = await request(users.admin).post(`${BASE}/backup`);
      assert.equal(res.status, 202);

      res = await request(users.admin).post(`${BASE}/backup`);
      assert.equal(res.status, 409);
      release({});
    });

    it('failed user backups do not count against the rate limit', async function () {
      sinon.stub(backup, '_runBackup').callsFake(async (ctx, record) => {
        await pgAdminClient.updateBackupRecord(record.instance_backup_id, { status: 'FAILED', completed_at: new Date() });
        throw new Error('boom');
      });
      let res = await request(asUser(instanceAdmin)).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
      await waitForIdle();

      res = await request(asUser(instanceAdmin)).post(`${BASE}/backup`);
      assert.equal(res.status, 202);
    });
  });

  describe('GET /api/db last backup', function () {

    it('includes the last successful backup time', async function () {
      completeRun();
      await request(users.admin).post(`${BASE}/backup`);
      await waitForIdle();

      const res = await request(null).get(`/api/db/${ORG}/${DB}`);
      assert.equal(res.status, 200);
      assert.isString(res.body.instance.lastBackupAt);
    });
  });

  describe('POST /restore', function () {

    it('returns 404 when there is no backup to restore', async function () {
      const res = await request(users.admin).post(`${BASE}/restore`).send({});
      assert.equal(res.status, 404);
    });

    it('starts a restore of the last backup', async function () {
      completeRun();
      await request(users.admin).post(`${BASE}/backup`);
      await waitForIdle();

      const restore = sinon.stub(backup, '_runRestore').resolves({});
      const res = await request(users.admin).post(`${BASE}/restore`).send({});
      assert.equal(res.status, 202);
      assert.equal(res.body.type, 'RESTORE');
      assert.match(res.body.location, new RegExp(`/${ORG}/${INST}/\\d{4}-\\d{2}$`));
      assert.isTrue(restore.calledOnce);
    });
  });

});
