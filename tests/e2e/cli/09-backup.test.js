import { assert } from 'chai';
import { pgfarm, pgfarmJson } from '../../helpers/cli.js';

const TEST_ORG  = 'e2e-org';
const TEST_INST = 'e2e-inst';
const INST_PATH = `${TEST_ORG}/${TEST_INST}`;

/**
 * Backup CLI tests.
 *
 * Requires e2e-org and e2e-inst from prior test files.  The full backup run (k8s job +
 * GCS upload) only runs when E2E_BACKUP=true, as it needs the backup bucket and the
 * backup service account (workload identity on gke, service-account secret locally).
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

  it('clears the backup location', async function () {
    const cfg = await pgfarmJson(['instance', 'backup-location', INST_PATH, '--clear'], { timeout: 30000 });
    assert.isFalse(cfg.isCustom);
  });

  describe('backup run', function () {

    before(function () {
      if( process.env.E2E_BACKUP !== 'true' ) this.skip();
    });

    it('runs a backup to completion', async function () {
      this.timeout(30 * 60 * 1000);
      const record = await pgfarmJson(['instance', 'backup', INST_PATH, '--wait'], { timeout: 30 * 60 * 1000 });
      assert.equal(record.status, 'COMPLETED', record.message);
      assert.match(record.location, /\/\d{4}-\d{2}$/);

      const status = await pgfarmJson(['instance', 'backup-status', INST_PATH], { timeout: 30000 });
      assert.equal(status.lastBackup.backupId, record.backupId);
      assert.lengthOf(status.running, 0);
    });

  });

});
