import { assert } from 'chai';
import sinon from 'sinon';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { fileURLToPath } from 'url';
import backup from '../../services/models/backup.js';
import client from '../../services/lib/pg-admin-client.js';
import config from '../../services/lib/config.js';
import modelUtils from '../../services/models/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JOB_TEMPLATE = path.join(__dirname, '..', '..', 'services', 'administration', 'k8s', 'backup-job', 'base', 'job.yaml');
const GB = 1024 * 1024 * 1024;

/**
 * @function makeCtx
 * @description minimal context object for backup model tests
 *
 * @param {Object} instance instance row overrides
 *
 * @returns {Object}
 */
function makeCtx(instance={}) {
  return {
    requestor : 'alice',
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
}

describe('backup model', function () {

  afterEach(function () {
    sinon.restore();
  });

  describe('getPeriod', function () {
    it('formats YYYY-MM in the Pacific timezone', function () {
      assert.equal(backup.getPeriod(new Date('2026-12-15T12:00:00Z')), '2026-12');
      // 2026-12-01 05:00 UTC is still November 30 in Pacific time
      assert.equal(backup.getPeriod(new Date('2026-12-01T05:00:00Z')), '2026-11');
      assert.equal(backup.getPeriod(new Date('2026-01-05T12:00:00Z')), '2026-01');
    });
  });

  describe('parseGcsPath', function () {
    it('parses a bucket only path', function () {
      let r = backup.parseGcsPath('gs://my-lab-backups');
      assert.deepEqual(r, {url: 'gs://my-lab-backups', bucket: 'my-lab-backups', path: ''});
    });

    it('parses a bucket with a path and strips trailing slashes', function () {
      let r = backup.parseGcsPath(' gs://my-lab-backups/pgfarm/dbs/ ');
      assert.deepEqual(r, {url: 'gs://my-lab-backups/pgfarm/dbs', bucket: 'my-lab-backups', path: 'pgfarm/dbs'});
    });

    for( let bad of ['', 'my-bucket', 's3://bucket', 'gs://', 'gs://UPPER', 'gs://b', 'gs://bucket/../x', 'gs://bucket/a b'] ) {
      it(`rejects ${JSON.stringify(bad)}`, function () {
        assert.throws(() => backup.parseGcsPath(bad), /Invalid backup location/);
      });
    }

    it('throws a 400 BackupError', function () {
      try {
        backup.parseGcsPath('nope');
        assert.fail('should throw');
      } catch(e) {
        assert.instanceOf(e, backup.BackupError);
        assert.equal(e.status, 400);
      }
    });
  });

  describe('getLocation', function () {
    it('uses the default bucket', function () {
      let loc = backup.getLocation(makeCtx(), {period: '2026-12'});
      assert.equal(loc, `gs://${config.backup.bucket}/my-org/inst-mydb/2026-12`);
    });

    it('uses a custom gcs path', function () {
      let loc = backup.getLocation(makeCtx(), {period: '2026-12', gcsPath: 'gs://lab/pgfarm/'});
      assert.equal(loc, 'gs://lab/pgfarm/my-org/inst-mydb/2026-12');
    });

    it('uses _ for instances without an organization', function () {
      let ctx = makeCtx();
      ctx.organization = {name: null};
      assert.equal(backup.getLocation(ctx, {period: '2026-12'}), `gs://${config.backup.bucket}/_/inst-mydb/2026-12`);
    });

    it('supports the archive period and rejects invalid periods', function () {
      assert.match(backup.getLocation(makeCtx(), {period: 'archive'}), /\/archive$/);
      assert.throws(() => backup.getLocation(makeCtx(), {period: '2026-1'}), /Invalid backup period/);
      assert.throws(() => backup.getLocation(makeCtx(), {period: '../x'}), /Invalid backup period/);
    });
  });

  describe('getDiskSize', function () {
    it('applies the minimum size', function () {
      assert.equal(backup.getDiskSize(0), config.backup.diskMinGb+'Gi');
      assert.equal(backup.getDiskSize(100 * 1024 * 1024), config.backup.diskMinGb+'Gi');
    });

    it('adds headroom to the database size', function () {
      // 40GB * 1.1 = 44 + 5 headroom
      assert.equal(backup.getDiskSize(40 * GB), '49Gi');
      // 200GB * 1.1 = 220 + 5 headroom
      assert.equal(backup.getDiskSize(200 * GB), '225Gi');
    });
  });

  describe('canUserBackup', function () {
    it('allows a backup when there is no prior user backup', async function () {
      sinon.stub(client, 'getLastBackup').resolves(null);
      let r = await backup.canUserBackup(makeCtx());
      assert.isTrue(r.allowed);
    });

    it('blocks a second user backup within the rate limit window', async function () {
      let stub = sinon.stub(client, 'getLastBackup').resolves({started_at: new Date(Date.now() - 60 * 60 * 1000)});
      let r = await backup.canUserBackup(makeCtx());
      assert.isFalse(r.allowed);
      assert.instanceOf(r.nextAllowedAt, Date);
      // only user triggered running/completed backups count
      assert.deepEqual(stub.firstCall.args[1], {trigger: ['USER'], status: ['RUNNING', 'COMPLETED']});
    });

    it('allows a user backup after the rate limit window', async function () {
      let hours = config.backup.userRateLimitHours + 1;
      sinon.stub(client, 'getLastBackup').resolves({started_at: new Date(Date.now() - hours * 60 * 60 * 1000)});
      let r = await backup.canUserBackup(makeCtx());
      assert.isTrue(r.allowed);
    });
  });

  describe('backup', function () {

    let ctx;
    beforeEach(function () {
      ctx = makeCtx();
      backup.running = {};
      sinon.stub(client, 'getRunningBackups').resolves([]);
      sinon.stub(client, 'getBackupConfig').resolves({gcs_path: null});
    });

    it('rejects when a backup is already running', async function () {
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      client.getRunningBackups.resolves([{instance_backup_id: 'x'}]);
      try {
        await backup.backup(ctx, {trigger: 'USER'});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 409);
      }
    });

    it('rejects rate limited user backups with a 429', async function () {
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      sinon.stub(client, 'getLastBackup').resolves({started_at: new Date()});
      try {
        await backup.backup(ctx, {trigger: 'USER'});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 429);
        assert.match(e.message, /contact the PG Farm administrators/);
      }
    });

    it('rejects instances that are not running or sleeping', async function () {
      sinon.stub(client, 'getInstance').resolves(Object.assign({}, ctx.instance, {state: 'ARCHIVE'}));
      try {
        await backup.backup(ctx, {trigger: 'ADMIN'});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 409);
      }
    });

    it('skips instances whose last known size exceeds the limit without waking them', async function () {
      sinon.stub(client, 'getInstance').resolves(Object.assign({}, ctx.instance, {state: 'SLEEP'}));
      sinon.stub(client, 'getLastBackup').resolves({db_size_bytes: (config.backup.maxSizeGb + 1) * GB});
      let create = sinon.stub(client, 'createBackupRecord').resolves({instance_backup_id: 'b1', location: 'gs://x'});
      let update = sinon.stub(client, 'updateBackupRecord').callsFake(async (id, props) => ({instance_backup_id: id, ...props}));
      let run = sinon.stub(backup, '_runBackup');

      let {record, promise} = await backup.backup(ctx, {trigger: 'CRON'});
      await promise;

      assert.equal(create.firstCall.args[0].trigger, 'CRON');
      assert.equal(update.firstCall.args[1].status, 'SKIPPED');
      assert.match(update.firstCall.args[1].message, /exceeds the/);
      assert.equal(record.status, 'SKIPPED');
      assert.isFalse(run.called);
    });

    it('does not enforce the size limit for custom locations', async function () {
      client.getBackupConfig.resolves({gcs_path: 'gs://lab/pgfarm'});
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      let lastBackup = sinon.stub(client, 'getLastBackup').resolves({db_size_bytes: 500 * GB});
      let create = sinon.stub(client, 'createBackupRecord').resolves({instance_backup_id: 'b1'});
      let run = sinon.stub(backup, '_runBackup').resolves({status: 'COMPLETED'});

      let {promise} = await backup.backup(ctx, {trigger: 'CRON'});
      await promise;

      let record = create.firstCall.args[0];
      assert.isTrue(record.customLocation);
      assert.match(record.location, /^gs:\/\/lab\/pgfarm\/my-org\/inst-mydb\/\d{4}-\d{2}$/);
      assert.isTrue(run.calledOnce);
      assert.isFalse(run.firstCall.args[2].enforceSize);
      assert.isFalse(lastBackup.called);
    });
  });

  describe('_runBackup', function () {

    let ctx, update;
    beforeEach(function () {
      ctx = makeCtx({state: 'SLEEP'});
      update = sinon.stub(client, 'updateBackupRecord').callsFake(async (id, props) => ({instance_backup_id: id, ...props}));
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      sinon.stub(client, 'getLastDatabaseEvent').resolves(null);
    });

    it('wakes a sleeping instance, runs the job and puts it back to sleep', async function () {
      let start = sinon.stub(backup.models.admin, 'startInstance').resolves({starting: true, instance: Promise.resolve()});
      let stop = sinon.stub(backup.models.admin, 'stopInstance').resolves();
      sinon.stub(backup, 'getDbSize').resolves({total: 2 * GB, databases: [{name: 'postgres', size: GB}, {name: 'mydb', size: GB}]});
      let runJob = sinon.stub(backup, 'runJob').resolves({jobName: 'backup-b1', result: {dumpSizeBytes: 1234}});

      let record = {instance_backup_id: 'b1', location: 'gs://x/my-org/inst-mydb/2026-12', period: '2026-12', trigger: 'CRON'};
      let final = await backup._runBackup(ctx, record, {
        instance : ctx.instance,
        backupConfig : {isCustom: false},
        enforceSize : true
      });

      assert.isTrue(start.calledOnce);
      assert.deepEqual(start.firstCall.args[1], {pgRest: false});
      assert.equal(runJob.firstCall.args[1].type, 'BACKUP');
      assert.deepEqual(runJob.firstCall.args[1].databases, ['postgres', 'mydb']);
      assert.equal(runJob.firstCall.args[1].retention, config.backup.retentionMonths);
      assert.equal(final.status, 'COMPLETED');
      assert.equal(final.dump_size_bytes, 1234);
      assert.isTrue(stop.calledOnce);
    });

    it('leaves the instance awake if it was used during the backup', async function () {
      sinon.stub(backup.models.admin, 'startInstance').resolves({starting: false});
      let stop = sinon.stub(backup.models.admin, 'stopInstance').resolves();
      client.getLastDatabaseEvent.resolves({timestamp: new Date(Date.now() + 60000)});
      sinon.stub(backup, 'getDbSize').resolves({total: GB, databases: [{name: 'postgres', size: GB}]});
      sinon.stub(backup, 'runJob').resolves({jobName: 'backup-b1', result: {}});

      await backup._runBackup(ctx, {instance_backup_id: 'b1', location: 'gs://x/y'}, {
        instance : ctx.instance,
        backupConfig : {isCustom: false}
      });
      assert.isFalse(stop.called);
    });

    it('skips without running a job when the measured size exceeds the limit', async function () {
      sinon.stub(backup.models.admin, 'startInstance').resolves({starting: false});
      sinon.stub(backup.models.admin, 'stopInstance').resolves();
      sinon.stub(backup, 'getDbSize').resolves({total: (config.backup.maxSizeGb + 5) * GB, databases: []});
      let runJob = sinon.stub(backup, 'runJob');

      let final = await backup._runBackup(ctx, {instance_backup_id: 'b1', location: 'gs://x/y'}, {
        instance : ctx.instance,
        backupConfig : {isCustom: false},
        enforceSize : true
      });
      assert.equal(final.status, 'SKIPPED');
      assert.isFalse(runJob.called);
    });

    it('records failures and still returns the instance to sleep', async function () {
      sinon.stub(backup.models.admin, 'startInstance').resolves({starting: false});
      let stop = sinon.stub(backup.models.admin, 'stopInstance').resolves();
      sinon.stub(backup, 'getDbSize').resolves({total: GB, databases: [{name: 'postgres', size: GB}]});
      sinon.stub(backup, 'runJob').rejects(new Error('job exploded'));

      try {
        await backup._runBackup(ctx, {instance_backup_id: 'b1', location: 'gs://x/y'}, {
          instance : ctx.instance,
          backupConfig : {isCustom: false}
        });
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.message, 'job exploded');
      }
      let failed = update.getCalls().find(c => c.args[1].status === 'FAILED');
      assert.equal(failed.args[1].message, 'job exploded');
      assert.isTrue(stop.calledOnce);
    });
  });

  describe('buildJob', function () {

    beforeEach(function () {
      let template = yaml.load(fs.readFileSync(JOB_TEMPLATE, 'utf-8'));
      sinon.stub(modelUtils, 'getTemplate').resolves([template]);
      sinon.stub(client, 'getInstanceConfig').resolves({image: 'postgres:17'});
      sinon.stub(backup.models.instance, 'getConnection').resolves({
        host: 'inst-mydb-my-org', port: 5432, user: 'postgres', password: 'secret-pw'
      });
    });

    it('builds a backup job with the instance image, secret password and sized disk', async function () {
      let {job, secret, jobName} = await backup.buildJob(makeCtx(), {
        type : 'BACKUP',
        backupId : 'b1',
        location : 'gs://bucket/my-org/inst-mydb/2026-12',
        databases : ['postgres', 'my db'],
        diskSize : '49Gi',
        retention : 3,
        meta : {period: '2026-12'}
      });

      assert.equal(jobName, 'backup-b1');
      assert.equal(job.metadata.name, 'backup-b1');
      assert.equal(job.metadata.labels['pgfarm-instance'], 'inst-mydb-my-org');

      let spec = job.spec.template.spec;
      let dump = spec.initContainers[0];
      let upload = spec.containers[0];

      assert.equal(dump.name, 'dump');
      assert.equal(dump.image, 'postgres:17');
      assert.include(dump.args[0], 'pg_dumpall --roles-only');
      assert.deepEqual(dump.env.find(e => e.name === 'PGPASSWORD').valueFrom, {secretKeyRef: {name: 'backup-b1', key: 'password'}});
      assert.equal(dump.env.find(e => e.name === 'DATABASES').value, 'postgres\nmy db');
      // password is never in the job spec
      assert.notInclude(JSON.stringify(job), 'secret-pw');

      assert.equal(upload.name, 'upload');
      assert.equal(upload.image, config.pgHelper.image);
      assert.deepEqual(upload.command, ['node']);
      assert.includeMembers(upload.args, ['upload', '--location', 'gs://bucket/my-org/inst-mydb/2026-12', '--backup-id', 'b1', '--retention', '3']);

      let claim = spec.volumes.find(v => v.name === 'work').ephemeral.volumeClaimTemplate.spec;
      assert.equal(claim.resources.requests.storage, '49Gi');
      assert.equal(job.spec.activeDeadlineSeconds, config.backup.jobTimeoutHours * 3600);

      assert.equal(secret.metadata.name, 'backup-b1');
      assert.equal(secret.stringData.password, 'secret-pw');
    });

    it('builds a restore job that downloads then restores', async function () {
      let {job} = await backup.buildJob(makeCtx(), {
        type : 'RESTORE',
        backupId : 'r1',
        location : 'gs://bucket/my-org/inst-mydb/2026-11',
        diskSize : '10Gi'
      });

      let spec = job.spec.template.spec;
      assert.equal(job.metadata.name, 'restore-r1');
      assert.equal(spec.initContainers[0].name, 'download');
      assert.includeMembers(spec.initContainers[0].args, ['download', '--location', 'gs://bucket/my-org/inst-mydb/2026-11']);
      assert.equal(spec.containers[0].name, 'restore');
      assert.equal(spec.containers[0].image, 'postgres:17');
      assert.include(spec.containers[0].args[0], 'pg_restore --clean --create --if-exists');
    });
  });

});
