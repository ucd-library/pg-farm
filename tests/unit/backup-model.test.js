import { assert } from 'chai';
import sinon from 'sinon';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import { fileURLToPath } from 'url';
import backup from '../../services/models/backup.js';
import '../../services/models/index.js'; // wires backup.models (admin, instance, pgRest, ...)
import client from '../../services/lib/pg-admin-client.js';
import config from '../../services/lib/config.js';
import modelUtils from '../../services/models/utils.js';
import utils from '../../services/lib/utils.js';
import kubectl from '../../services/lib/kubectl.js';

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

/**
 * @function cloneableCtx
 * @description add the clone()/update() context methods used when the model works on
 * each database of an instance
 *
 * @param {Object} ctx context from makeCtx()
 *
 * @returns {Object} ctx
 */
function cloneableCtx(ctx) {
  ctx.clone = () => {
    let c = {...ctx};
    c.update = async obj => {
      if( obj.database ) c.database = {name: obj.database};
    };
    return c;
  };
  return ctx;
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
      assert.include(spec.containers[0].args[0], 'DROP DATABASE IF EXISTS :"db" WITH (FORCE)');
      assert.include(spec.containers[0].args[0], 'pg_restore --create -d postgres');
    });
  });

  describe('restore', function () {

    let ctx, create, runRestore;
    beforeEach(function () {
      ctx = makeCtx();
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      sinon.stub(backup, 'isRunning').resolves(false);
      sinon.stub(backup, 'getConfig').resolves({gcsPath: null, isCustom: false});
      sinon.stub(client, 'getBackupHistory').resolves([]);
      create = sinon.stub(client, 'createBackupRecord').callsFake(async r => ({instance_backup_id: 'r1', ...r}));
      runRestore = sinon.stub(backup, '_runRestore').resolves({status: 'COMPLETED'});
    });

    it('restores the last completed backup by default, sizing the disk from the dump', async function () {
      sinon.stub(client, 'getLastBackup').resolves({
        location : `gs://${config.backup.bucket}/my-org/inst-mydb/2026-11`,
        period : '2026-11',
        dump_size_bytes : 100 * GB
      });

      let {record} = await backup.restore(ctx, {wait: true});
      assert.deepEqual(client.getLastBackup.firstCall.args[1], {status: 'COMPLETED'});
      assert.equal(record.type, 'RESTORE');
      assert.equal(record.trigger, 'ADMIN');
      assert.equal(record.period, '2026-11');
      assert.isFalse(record.customLocation);
      assert.equal(runRestore.firstCall.args[2].diskSize, backup.getDiskSize(100 * GB));
    });

    it('builds the location from a period', async function () {
      let {record} = await backup.restore(ctx, {period: '2026-10', wait: true});
      assert.equal(record.location, `gs://${config.backup.bucket}/my-org/inst-mydb/2026-10`);
      assert.equal(record.period, '2026-10');
    });

    it('builds the location from a period in a custom bucket', async function () {
      backup.getConfig.resolves({gcsPath: 'gs://lab-bucket/pgfarm', isCustom: true});
      let {record} = await backup.restore(ctx, {period: 'archive', wait: true});
      assert.equal(record.location, 'gs://lab-bucket/pgfarm/my-org/inst-mydb/archive');
      assert.isTrue(record.customLocation);
    });

    it('restores from an explicit gs:// location', async function () {
      let {record} = await backup.restore(ctx, {location: 'gs://lab-bucket/old/2025-01/', wait: true});
      assert.equal(record.location, 'gs://lab-bucket/old/2025-01');
      assert.equal(record.period, '2025-01');
      assert.isTrue(record.customLocation);
    });

    it('returns 404 when there is no completed backup', async function () {
      sinon.stub(client, 'getLastBackup').resolves(null);
      try {
        await backup.restore(ctx, {});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 404);
      }
      assert.isFalse(create.called);
    });

    it('returns 409 when a backup or restore is running', async function () {
      backup.isRunning.resolves(true);
      try {
        await backup.restore(ctx, {period: '2026-10'});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 409);
      }
    });

    for( let state of ['CREATING', 'STOPPING', 'ARCHIVING'] ) {
      it(`returns 409 when the instance is ${state}`, async function () {
        ctx.instance.state = state;
        try {
          await backup.restore(ctx, {period: '2026-10'});
          assert.fail('should throw');
        } catch(e) {
          assert.equal(e.status, 409);
        }
      });
    }
  });

  describe('_runRestore', function () {

    let ctx, update, pgRestStop, runJob, startInstance, syncUsers;
    beforeEach(function () {
      ctx = cloneableCtx(makeCtx());
      update = sinon.stub(client, 'updateBackupRecord').callsFake(async (id, props) => ({instance_backup_id: id, ...props}));
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      sinon.stub(client, 'getInstanceDatabases').resolves([{name: 'mydb'}, {name: 'otherdb'}]);
      sinon.stub(utils, 'waitUntil').resolves();
      sinon.stub(backup.models.instance, 'start').resolves();
      pgRestStop = sinon.stub(backup.models.pgRest, 'stop').resolves();
      startInstance = sinon.stub(backup.models.admin, 'startInstance').resolves({
        starting : true, instance : Promise.resolve(), pgrest : Promise.resolve()
      });
      sinon.stub(backup.models.publicUser, 'reconcile').resolves('none');
      syncUsers = sinon.stub(backup.models.instance, 'syncUsers').resolves({users: []});
      runJob = sinon.stub(backup, 'runJob').resolves({jobName: 'restore-r1', warnings: []});
    });

    it('re-applies the current passwords after the restore job, before PostgREST starts', async function () {
      await backup._runRestore(ctx, {instance_backup_id: 'r1', location: 'gs://x/y'}, {});
      assert.isTrue(syncUsers.calledOnce);
      assert.deepEqual(syncUsers.firstCall.args[1], {restartPgRest: false});
      assert.isTrue(syncUsers.calledAfter(runJob));
      assert.isTrue(syncUsers.calledBefore(startInstance));
    });

    it('completes with a message when re-applying passwords fails', async function () {
      syncUsers.rejects(new Error('pg-helper down'));
      let final = await backup._runRestore(ctx, {instance_backup_id: 'r1', location: 'gs://x/y'}, {});
      assert.equal(final.status, 'COMPLETED');
      assert.include(final.message, 'sync-users');
      assert.include(final.message, 'pg-helper down');
      assert.isTrue(startInstance.calledOnce);
    });

    it('stops PostgREST, runs the restore job and returns the instance to RUN', async function () {
      let final = await backup._runRestore(ctx, {instance_backup_id: 'r1', location: 'gs://x/y/2026-11'}, {diskSize: '10Gi'});

      assert.deepEqual(backup.models.instance.start.firstCall.args[1], {isRestoring: true});
      assert.deepEqual(pgRestStop.getCalls().map(c => c.args[0].database.name), ['mydb', 'otherdb']);
      assert.isTrue(pgRestStop.lastCall.calledBefore(runJob.firstCall));
      assert.equal(runJob.firstCall.args[1].type, 'RESTORE');
      assert.equal(runJob.firstCall.args[1].location, 'gs://x/y/2026-11');
      assert.equal(runJob.firstCall.args[1].diskSize, '10Gi');
      assert.isTrue(startInstance.calledAfter(runJob));
      assert.isTrue(backup.models.publicUser.reconcile.calledOnce);
      assert.equal(final.status, 'COMPLETED');
      assert.isNull(final.message);
    });

    it('records pg_restore warnings in the message', async function () {
      runJob.resolves({jobName: 'restore-r1', warnings: ['roles', 'mydb']});
      let final = await backup._runRestore(ctx, {instance_backup_id: 'r1', location: 'gs://x/y'}, {});
      assert.equal(final.status, 'COMPLETED');
      assert.include(final.message, 'roles, mydb');
    });

    it('records a failed job and rethrows', async function () {
      runJob.rejects(new Error('restore job restore-r1 failed. boom'));
      try {
        await backup._runRestore(ctx, {instance_backup_id: 'r1', location: 'gs://x/y'}, {});
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'boom');
      }
      let failed = update.getCalls().find(c => c.args[1].status === 'FAILED');
      assert.include(failed.args[1].message, 'boom');
      assert.isFalse(startInstance.called);
    });
  });

  describe('archive', function () {

    let ctx, setState, runBackup, instanceStop, create;
    beforeEach(function () {
      ctx = cloneableCtx(makeCtx({state: 'SLEEP'}));
      sinon.stub(client, 'getInstance').resolves(ctx.instance);
      sinon.stub(backup, 'isRunning').resolves(false);
      sinon.stub(backup, 'getConfig').resolves({gcsPath: null, isCustom: false});
      create = sinon.stub(client, 'createBackupRecord').callsFake(async r => ({instance_backup_id: 'a1', ...r}));
      sinon.stub(backup.models.admin, 'startInstance').resolves({starting: true, instance: Promise.resolve()});
      sinon.stub(backup, 'getDbSize').resolves({total: GB, databases: [{name: 'postgres', size: GB}]});
      setState = sinon.stub(backup.models.instance, 'setInstanceState').resolves();
      sinon.stub(backup, '_stopPgRest').resolves();
      runBackup = sinon.stub(backup, '_runBackup').resolves({status: 'COMPLETED'});
      instanceStop = sinon.stub(backup.models.instance, 'stop').resolves();
    });

    it('wakes, backs up to the archive folder without retention and stops as archived', async function () {
      await backup.archive(ctx, {wait: true});

      let record = create.firstCall.args[0];
      assert.equal(record.period, 'archive');
      assert.match(record.location, /\/my-org\/inst-mydb\/archive$/);
      assert.isTrue(backup.models.admin.startInstance.calledOnce);
      assert.equal(setState.firstCall.args[1], 'ARCHIVING');
      assert.isTrue(backup._stopPgRest.calledBefore(runBackup));

      let opts = runBackup.firstCall.args[2];
      assert.isNull(opts.retention);
      assert.isFalse(opts.enforceSize);
      assert.isTrue(opts.skipWake);
      assert.deepEqual(instanceStop.firstCall.args[1], {isArchived: true});
    });

    it('returns the instance to RUN when the archive backup fails', async function () {
      runBackup.rejects(new Error('job exploded'));
      try {
        await backup.archive(ctx, {wait: true});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.message, 'job exploded');
      }
      assert.equal(setState.lastCall.args[1], 'RUN');
      assert.isFalse(instanceStop.called);
    });

    it('returns 409 unless the instance is running or sleeping', async function () {
      ctx.instance.state = 'ARCHIVE';
      try {
        await backup.archive(ctx, {});
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 409);
      }
      assert.isFalse(create.called);
    });
  });

  describe('backupAll', function () {

    it('backs up RUN and SLEEP instances with limited concurrency and summarizes', async function () {
      sinon.stub(client, 'getInstances').resolves([
        {instance_id: 'i1', organization_id: 'o', state: 'RUN'},
        {instance_id: 'i2', organization_id: 'o', state: 'SLEEP'},
        {instance_id: 'i3', organization_id: 'o', state: 'RUN'},
        {instance_id: 'i4', organization_id: 'o', state: 'SLEEP'},
        {instance_id: 'i5', organization_id: 'o', state: 'ARCHIVE'},
        {instance_id: 'i6', organization_id: 'o', state: 'CREATING'}
      ]);
      sinon.stub(client, 'getOrganization').resolves({name: 'o'});
      sinon.stub(client, 'getInstance').callsFake(async q => ({instance_id: q.instance.name, name: q.instance.name}));

      let active = 0, maxActive = 0;
      let outcomes = {'inst-i1': 'COMPLETED', 'inst-i2': 'SKIPPED', 'inst-i3': 'THROW', 'inst-i4': 'COMPLETED'};
      let backupStub = sinon.stub(backup, 'backup').callsFake(async (iCtx, opts) => {
        let outcome = outcomes[iCtx.instance.name] || outcomes['inst-'+iCtx.instance.name] || outcomes[iCtx.instance.instance_id];
        if( outcome === 'THROW' ) throw new Error('rate limited');
        active++;
        maxActive = Math.max(maxActive, active);
        let promise = new Promise(r => setTimeout(r, 20)).then(() => {
          active--;
          return {status: outcome};
        });
        return {promise};
      });

      let summary = await backup.backupAll({logSignal: {}});

      assert.equal(backupStub.callCount, 4);
      assert.isTrue(backupStub.getCalls().every(c => c.args[1].trigger === 'CRON'));
      assert.deepEqual(summary, {total: 4, completed: 2, skipped: 1, failed: 1});
      assert.isAtMost(maxActive, Math.max(1, config.backup.concurrency));
    });
  });

  describe('reconcileRunning', function () {

    it('fails orphaned records and resumes watching jobs that still exist', async function () {
      sinon.stub(client, 'getRunningBackups').resolves([
        {instance_backup_id: 'gone', instance_id: 'i-gone', type: 'BACKUP'},
        {instance_backup_id: 'live', instance_id: 'i-live', type: 'RESTORE'}
      ]);
      let goneJob = backup.getJobName('BACKUP', 'gone');
      let liveJob = backup.getJobName('RESTORE', 'live');
      sinon.stub(kubectl, 'get').callsFake(async (type, name) => {
        if( name === liveJob ) return {metadata: {name}};
        throw new Error('NotFound');
      });
      let del = sinon.stub(backup, '_deleteJob').resolves();
      sinon.stub(backup, '_watchJob').resolves({result: null, warnings: []});
      let update = sinon.stub(client, 'updateBackupRecord').callsFake(async (id, props) => ({instance_backup_id: id, ...props}));

      await backup.reconcileRunning();
      await backup.running['i-live'].promise;

      let gone = update.getCalls().find(c => c.args[0] === 'gone');
      assert.equal(gone.args[1].status, 'FAILED');
      assert.include(gone.args[1].message, 'restarted');
      assert.isTrue(del.calledWith(goneJob));

      let live = update.getCalls().find(c => c.args[0] === 'live');
      assert.equal(live.args[1].status, 'COMPLETED');
      assert.equal(live.args[1].job_name, liveJob);
      assert.isUndefined(backup.running['i-live']);
    });
  });

  describe('testLocation', function () {

    it('tests the saved custom location when no path is given', async function () {
      let ctx = makeCtx();
      sinon.stub(client, 'getBackupConfig').resolves({gcs_path: 'gs://lab-bucket/saved'});
      let validate = sinon.stub(backup, 'validateLocation').resolves({bucket: 'lab-bucket', location: config.backup.region});

      let resp = await backup.testLocation(ctx);
      assert.isTrue(resp.ok);
      assert.equal(resp.gcsPath, 'gs://lab-bucket/saved');
      assert.equal(validate.firstCall.args[0], 'gs://lab-bucket/saved');
      assert.lengthOf(resp.checks, 5);
    });

    it('rejects with no path and no saved custom location', async function () {
      let ctx = makeCtx();
      sinon.stub(client, 'getBackupConfig').resolves({gcs_path: null});
      let validate = sinon.stub(backup, 'validateLocation');
      try {
        await backup.testLocation(ctx);
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 400);
        assert.isFalse(validate.called);
      }
    });

    it('refuses the PG Farm backup bucket', async function () {
      let validate = sinon.stub(backup, 'validateLocation');
      try {
        await backup.testLocation(makeCtx(), `gs://${config.backup.bucket}/mine`);
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 400);
        assert.isFalse(validate.called);
      }
    });
  });

  describe('redactDefaultLocation', function () {

    it('removes the PG Farm bucket from a status response but keeps custom locations', function () {
      let resp = backup.redactDefaultLocation({
        config : {isCustom: false, root: 'gs://pgfarm/o/i', defaultBucket: 'gs://pgfarm'},
        lastBackup : {backupId: '1', location: 'gs://lab/o/i/2026-11', customLocation: true},
        lastAttempt : {backupId: '2', location: 'gs://pgfarm/o/i/2026-12', customLocation: false},
        running : [],
        history : [
          {backupId: '2', location: 'gs://pgfarm/o/i/2026-12', customLocation: false},
          {backupId: '1', location: 'gs://lab/o/i/2026-11', customLocation: true}
        ]
      });
      assert.isNull(resp.config.root);
      assert.notProperty(resp.config, 'defaultBucket');
      assert.equal(resp.lastBackup.location, 'gs://lab/o/i/2026-11');
      assert.isNull(resp.lastAttempt.location);
      assert.deepEqual(resp.history.map(r => r.location), [null, 'gs://lab/o/i/2026-11']);
    });

    it('keeps a custom root in a config response', function () {
      let resp = backup.redactDefaultLocation({isCustom: true, root: 'gs://lab/pgfarm/o/i', gcsPath: 'gs://lab/pgfarm'});
      assert.equal(resp.root, 'gs://lab/pgfarm/o/i');
    });

    it('redacts a single record', function () {
      let resp = backup.redactDefaultLocation({backupId: '3', location: 'gs://pgfarm/o/i/2026-12', customLocation: false});
      assert.isNull(resp.location);
    });
  });

  describe('validateLocation', function () {

    let gcloud;
    beforeEach(function () {
      gcloud = sinon.stub(backup, '_gcloud').resolves({code: 0, stdout: '', stderr: ''});
      gcloud.withArgs(sinon.match(a => a[0] === 'buckets')).resolves({
        code: 0, stdout: JSON.stringify({location: config.backup.region.toLowerCase()}), stderr: ''
      });
    });

    it('describes the bucket then writes, reads and deletes a test object as the backup service account', async function () {
      let resp = await backup.validateLocation('gs://lab-bucket/pgfarm');
      assert.deepEqual(resp, {bucket: 'lab-bucket', location: config.backup.region});
      assert.deepEqual(gcloud.getCalls().map(c => c.args[0][0]), ['buckets', 'cp', 'cat', 'rm']);
      assert.isTrue(gcloud.getCalls().every(c => c.args[1].impersonate === true));
      assert.equal(gcloud.secondCall.args[0][2], 'gs://lab-bucket/pgfarm/.pgfarm-access-check');
    });

    it('rejects buckets outside the backup region', async function () {
      gcloud.withArgs(sinon.match(a => a[0] === 'buckets')).resolves({code: 0, stdout: JSON.stringify({location: 'EU'}), stderr: ''});
      try {
        await backup.validateLocation('gs://lab-bucket');
        assert.fail('should throw');
      } catch(e) {
        assert.equal(e.status, 400);
        assert.include(e.message, 'EU');
        assert.include(e.message, config.backup.region);
      }
    });

    it('reports a failed test write with the required role', async function () {
      gcloud.withArgs(sinon.match(a => a[0] === 'cp')).resolves({code: 1, stdout: '', stderr: 'ERROR: AccessDeniedException: 403 denied'});
      try {
        await backup.validateLocation('gs://lab-bucket');
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'Storage Object Admin');
        assert.include(e.message, '403');
      }
    });
  });

  describe('_gcloud', function () {

    let dir, origPath, origImpersonate;
    beforeEach(async function () {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgfarm-gcloud-'));
      await fsp.writeFile(path.join(dir, 'gcloud'), '#!/bin/sh\necho "$@"\n', {mode: 0o755});
      origPath = process.env.PATH;
      process.env.PATH = dir+path.delimiter+origPath;
      origImpersonate = config.backup.impersonate;
      sinon.stub(kubectl, 'init').resolves();
    });

    afterEach(async function () {
      process.env.PATH = origPath;
      config.backup.impersonate = origImpersonate;
      await fsp.rm(dir, {recursive: true, force: true});
    });

    it('impersonates the backup service account when enabled', async function () {
      config.backup.impersonate = true;
      let resp = await backup._gcloud(['ls', 'gs://b'], {impersonate: true});
      assert.equal(resp.code, 0);
      assert.include(resp.stdout, 'storage ls gs://b --quiet');
      assert.include(resp.stdout, '--impersonate-service-account='+config.backup.serviceAccount);
    });

    it('does not impersonate when disabled (local dev)', async function () {
      config.backup.impersonate = false;
      let resp = await backup._gcloud(['ls', 'gs://b'], {impersonate: true});
      assert.notInclude(resp.stdout, 'impersonate');
    });
  });

  describe('runJob and _watchJob', function () {

    let del;
    beforeEach(function () {
      sinon.stub(backup, 'buildJob').resolves({job: {metadata: {}}, secret: {metadata: {}}, jobName: 'backup-x'});
      sinon.stub(kubectl, 'apply').resolves({metadata: {uid: 'uid-1'}});
      sinon.stub(client, 'updateBackupRecord').resolves({});
      del = sinon.stub(backup, '_deleteJob').resolves();
    });

    it('ties the secret to the job and deletes the job after success', async function () {
      sinon.stub(backup, '_watchJob').resolves({result: {dumpSizeBytes: 1}, warnings: []});
      let resp = await backup.runJob(makeCtx(), {type: 'BACKUP', backupId: 'x'});
      assert.equal(resp.jobName, 'backup-x');
      let secret = kubectl.apply.thirdCall.args[0];
      assert.equal(secret.metadata.ownerReferences[0].uid, 'uid-1');
      assert.isTrue(del.calledOnceWith('backup-x'));
    });

    it('deletes the job after a failure', async function () {
      sinon.stub(backup, '_watchJob').rejects(new Error('backup job backup-x failed'));
      try {
        await backup.runJob(makeCtx(), {type: 'BACKUP', backupId: 'x'});
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'failed');
      }
      assert.isTrue(del.calledOnceWith('backup-x'));
    });

    it('includes the tail of the container logs when a job fails', async function () {
      sinon.stub(backup, 'waitForJob').resolves('failed');
      sinon.stub(backup, 'getJobLogs').callsFake(async (job, container) =>
        container === 'dump' ? 'dumping roles\npg_dumpall: error: connection timed out' : '');
      try {
        await backup._watchJob('backup-x', 'BACKUP');
        assert.fail('should throw');
      } catch(e) {
        assert.include(e.message, 'backup job backup-x failed');
        assert.include(e.message, 'connection timed out');
      }
    });

    it('parses restore warnings', async function () {
      sinon.stub(backup, 'waitForJob').resolves('succeeded');
      sinon.stub(backup, 'getJobLogs').resolves('restoring database mydb\nPGFARM_RESTORE_WARNING mydb\nrestore complete');
      let resp = await backup._watchJob('restore-x', 'RESTORE');
      assert.deepEqual(resp.warnings, ['mydb']);
    });

    it('parses the backup result line', async function () {
      sinon.stub(backup, 'waitForJob').resolves('succeeded');
      sinon.stub(backup, 'getJobLogs').resolves('noise\n'+JSON.stringify({message: 'PGFARM_BACKUP_RESULT', result: {dumpSizeBytes: 42}}));
      let resp = await backup._watchJob('backup-x', 'BACKUP');
      assert.equal(resp.result.dumpSizeBytes, 42);
    });
  });

  describe('admin sleep', function () {

    it('does not sleep an instance while a backup is running', async function () {
      sinon.stub(client, 'getInstances').resolves([{instance_id: 'i1', hostname: 'inst-x', availability: 'LOW', state: 'RUN'}]);
      sinon.stub(backup, 'isRunning').resolves(true);
      let stop = sinon.stub(backup.models.admin, 'stopInstance').resolves();
      await backup.models.admin.sleepInstances({logSignal: {}, clone() { throw new Error('should not be checked'); }});
      assert.isFalse(stop.called);
    });
  });

});
