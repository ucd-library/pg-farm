import { assert } from 'chai';
import pg from 'pg';
import { spawnSync } from 'child_process';
import { pgfarm, pgfarmJson } from '../../helpers/cli.js';
import { apiGet } from '../../helpers/e2e-api.js';
import {
  getBackupJobResources, waitForPodReady, portForward, statefulSetExists, waitForDeploymentAvailable
} from '../../helpers/k8s.js';

const TEST_ORG  = 'e2e-org';
const TEST_INST = 'e2e-inst';
const INST_PATH = `${TEST_ORG}/${TEST_INST}`;
const HOSTNAME  = `inst-${TEST_ORG}-${TEST_INST}`;
const TEST_DB   = 'e2e-db';
const REST_DEPLOYMENT = `rest-${TEST_ORG}-${TEST_DB}`;
const PG_LOCAL_PORT = 15443;
const LONG = 30 * 60 * 1000;

/**
 * @function withDb
 * @description port-forward to the instance pod and run a function with a pg client
 * connected to e2e-db as postgres (same access pattern as 07-database-features)
 *
 * @param {Function} fn async (client) => result
 * @returns {Promise<*>} fn result
 */
async function withDb(fn) {
  const pf = await portForward(`${HOSTNAME}-0`, PG_LOCAL_PORT, 5432, { readyTimeoutMs: 15000 });
  const client = new pg.Client({
    host: 'localhost',
    port: PG_LOCAL_PORT,
    user: 'postgres',
    password: 'postgres',
    database: TEST_DB,
    connectionTimeoutMillis: 8000,
  });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
    try { pf.close(); } catch (_) {}
  }
}

/**
 * @function ensureRunning
 * @description start the e2e instance if it is not running and wait for the pod
 *
 * @returns {Promise<void>}
 */
async function ensureRunning() {
  const inst = await apiGet(`/api/instance/${INST_PATH}`);
  if (inst.state !== 'RUN') {
    await pgfarm(['instance', 'start', INST_PATH], { timeout: 120000 });
  }
  await waitForPodReady(HOSTNAME, { timeoutMs: 180000 });
}

/**
 * @function readMarker
 * @description current state of the backup marker data in e2e-db
 *
 * @returns {Promise<Object>} {values, postBackupTable}
 */
async function readMarker() {
  return withDb(async client => {
    const rows = await client.query('SELECT v FROM e2e_backup_marker ORDER BY v');
    const post = await client.query(`SELECT to_regclass('public.e2e_post_backup') AS t`);
    return { values: rows.rows.map(r => r.v), postBackupTable: post.rows[0].t };
  });
}

/**
 * @function assertRestoreRecord
 * @description common checks for a finished restore
 *
 * @param {Object} record restore record from the CLI
 * @returns {Promise<void>}
 */
async function assertRestoreRecord(record) {
  assert.equal(record.type, 'RESTORE');
  assert.equal(record.status, 'COMPLETED', record.message);
  assert.isNull(record.message, 'pg_restore reported errors');

  const inst = await apiGet(`/api/instance/${INST_PATH}`);
  assert.equal(inst.state, 'RUN');
  assert.deepEqual(await getBackupJobResources(HOSTNAME), [], 'restore job resources were not cleaned up');
  assert.isTrue(await waitForDeploymentAvailable(REST_DEPLOYMENT), 'PostgREST did not come back after the restore');
}

/**
 * Backup CLI tests.
 *
 * Requires e2e-org, e2e-inst and e2e-db from prior test files.  The backup and restore
 * runs (k8s jobs + GCS) only run when E2E_BACKUP=true, as they need the backup bucket and
 * the backup service account (workload identity on gke, service-account secret locally).
 * E2E_ARCHIVE=true also archives the instance and restores it from the archive.
 */
describe('backups', function () {

  it('shows the backup status', async function () {
    const status = await pgfarmJson(['instance', 'backup-status', INST_PATH], { timeout: 30000 });
    assert.property(status, 'config');
    assert.match(status.config.root, new RegExp(`/${TEST_ORG}/inst-${TEST_INST}$`));
    assert.isString(status.config.serviceAccount);
    assert.isArray(status.history);
  });

  it('shows the backup location', async function () {
    const { stdout } = await pgfarm(['instance', 'backup-location', INST_PATH], { timeout: 30000 });
    assert.include(stdout, 'Backup location:');
  });

  it('rejects an invalid backup location', async function () {
    const { exitCode, stderr } = await pgfarm(['instance', 'backup-location', INST_PATH, 's3://not-gcs'], {
      timeout: 30000, allowFailure: true
    });
    assert.notEqual(exitCode, 0);
    assert.include(stderr, 'Invalid backup location');
  });

  it('test access fails when no custom location is saved', async function () {
    await pgfarm(['instance', 'backup-location', INST_PATH, '--clear'], { timeout: 30000 });
    const { exitCode, stdout, stderr } = await pgfarm(['instance', 'backup-location', INST_PATH, '--test'], {
      timeout: 30000, allowFailure: true
    });
    assert.notEqual(exitCode, 0);
    assert.include(stdout+stderr, 'No custom backup location');
  });

  it('test access reports a bucket the backup service account can not read', async function () {
    this.timeout(60000);
    const bucket = `gs://pgfarm-e2e-missing-${Date.now()}/pgfarm`;
    const { exitCode, stdout, stderr } = await pgfarm(['instance', 'backup-location', INST_PATH, bucket, '--test'], {
      timeout: 60000, allowFailure: true
    });
    assert.notEqual(exitCode, 0);
    assert.include(stdout+stderr, 'Unable to read bucket');

    // nothing is saved by a test
    const status = await pgfarmJson(['instance', 'backup-status', INST_PATH], { timeout: 30000 });
    assert.isFalse(status.config.isCustom);
  });

  it('clears the backup location', async function () {
    const cfg = await pgfarmJson(['instance', 'backup-location', INST_PATH, '--clear'], { timeout: 30000 });
    assert.isFalse(cfg.isCustom);
  });

  describe('backup and restore run', function () {

    before(async function () {
      if( process.env.E2E_BACKUP !== 'true' ) this.skip();
      this.timeout(300000);

      // known data to verify the restore against
      await ensureRunning();
      await withDb(async client => {
        await client.query('DROP TABLE IF EXISTS e2e_post_backup');
        await client.query('DROP TABLE IF EXISTS e2e_backup_marker');
        await client.query('CREATE TABLE e2e_backup_marker (v text)');
        await client.query(`INSERT INTO e2e_backup_marker VALUES ('before')`);
      });
    });

    it('runs a backup to completion', async function () {
      this.timeout(30 * 60 * 1000);
      const record = await pgfarmJson(['instance', 'backup', INST_PATH, '--wait'], { timeout: 30 * 60 * 1000 });
      assert.equal(record.status, 'COMPLETED', record.message);
      assert.match(record.location, /\/\d{4}-\d{2}$/);
      assert.isAbove(record.dbSizeBytes, 0);
      assert.isAbove(record.dumpSizeBytes, 0);

      // the job, its pod/ephemeral disk and password secret are cleaned up
      const leftovers = await getBackupJobResources(HOSTNAME);
      assert.deepEqual(leftovers, [], 'backup job resources were not cleaned up');

      const status = await pgfarmJson(['instance', 'backup-status', INST_PATH], { timeout: 30000 });
      assert.equal(status.lastBackup.backupId, record.backupId);
      assert.lengthOf(status.running, 0);
    });

    it('restores the last backup over changed data while PostgREST is running', async function () {
      this.timeout(LONG);

      // change data after the backup; PostgREST is running and connected to e2e-db
      await ensureRunning();
      await withDb(async client => {
        await client.query(`INSERT INTO e2e_backup_marker VALUES ('after')`);
        await client.query('CREATE TABLE e2e_post_backup (id int)');
      });
      assert.isTrue(await waitForDeploymentAvailable(REST_DEPLOYMENT), 'PostgREST should be running before the restore');

      const record = await pgfarmJson(['instance', 'restore', INST_PATH, '--wait', '--yes'], { timeout: LONG });
      await assertRestoreRecord(record);

      await waitForPodReady(HOSTNAME, { timeoutMs: 180000 });
      const marker = await readMarker();
      assert.deepEqual(marker.values, ['before'], 'data written after the backup should be gone');
      assert.isNull(marker.postBackupTable, 'table created after the backup should be gone');
    });

    describe('archive and restore from archive', function () {

      before(function () {
        if( process.env.E2E_ARCHIVE !== 'true' ) this.skip();
      });

      let archiveRecord;

      it('archives the instance', async function () {
        this.timeout(LONG);
        archiveRecord = await pgfarmJson(['instance', 'archive', INST_PATH, '--wait'], { timeout: LONG });
        assert.equal(archiveRecord.status, 'COMPLETED', archiveRecord.message);
        assert.match(archiveRecord.location, /\/archive$/);

        const inst = await apiGet(`/api/instance/${INST_PATH}`);
        assert.equal(inst.state, 'ARCHIVE');
        assert.isFalse(await statefulSetExists(HOSTNAME));
        assert.deepEqual(await getBackupJobResources(HOSTNAME), []);

        const ls = spawnSync('gcloud', ['storage', 'ls', archiveRecord.location+'/backup.json'], { encoding: 'utf8' });
        if( ls.error ) {
          console.warn('  gcloud not available, skipping the archive bucket check');
        } else {
          assert.equal(ls.status, 0, ls.stderr);
        }
      });

      it('restores the archived instance', async function () {
        this.timeout(LONG);
        if( !archiveRecord ) this.skip();

        const record = await pgfarmJson(['instance', 'restore', INST_PATH, '--period', 'archive', '--wait', '--yes'], { timeout: LONG });
        assert.equal(record.period, 'archive');
        await assertRestoreRecord(record);

        await waitForPodReady(HOSTNAME, { timeoutMs: 180000 });
        const marker = await readMarker();
        assert.deepEqual(marker.values, ['before']);
      });

    });

  });

});
