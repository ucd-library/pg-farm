import { assert } from 'chai';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { reset, query } from '../helpers/db.js';
import { createOrg, createInstance } from '../helpers/fixtures.js';
import pgAdminClient from '../../services/lib/pg-admin-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_FILE = path.join(__dirname, '../../services/administration/schema/010-backup.sql');

const ORG = 'backup-int-org';
const INST = 'inst-backup-int';

describe('backup (admin db)', function () {

  let inst;

  before(async function () {
    await reset();
    await createOrg({ name: ORG, title: 'Backup Int Org' });
    inst = await createInstance(ORG, { name: INST, state: 'RUN' });
  });

  after(async function () {
    await reset();
  });

  it('schema file can be re-applied', async function () {
    await query(fs.readFileSync(SCHEMA_FILE, 'utf-8'));
    await query(fs.readFileSync(SCHEMA_FILE, 'utf-8'));
  });

  it('creates, updates and queries backup records', async function () {
    let older = await pgAdminClient.createBackupRecord({
      instanceId : inst.instance_id,
      trigger : 'CRON',
      period : '2026-11',
      location : 'gs://b/o/i/2026-11'
    });
    await query(`UPDATE pgfarm.instance_backup SET started_at = now() - interval '30 days' WHERE instance_backup_id = $1`,
      [older.instance_backup_id]);
    await pgAdminClient.updateBackupRecord(older.instance_backup_id, {status: 'COMPLETED', completed_at: new Date(), db_size_bytes: 100});

    let newer = await pgAdminClient.createBackupRecord({
      instanceId : inst.instance_id,
      trigger : 'USER',
      requestedBy : 'alice',
      period : '2026-12',
      location : 'gs://b/o/i/2026-12'
    });
    assert.equal(newer.status, 'RUNNING');
    assert.equal(newer.type, 'BACKUP');

    let running = await pgAdminClient.getRunningBackups({instanceId: inst.instance_id});
    assert.lengthOf(running, 1);

    let last = await pgAdminClient.getLastBackup(inst.instance_id);
    assert.equal(last.instance_backup_id, newer.instance_backup_id);

    last = await pgAdminClient.getLastBackup(inst.instance_id, {status: 'COMPLETED'});
    assert.equal(last.instance_backup_id, older.instance_backup_id);
    assert.equal(Number(last.db_size_bytes), 100);

    last = await pgAdminClient.getLastBackup(inst.instance_id, {trigger: ['USER'], status: ['RUNNING', 'COMPLETED']});
    assert.equal(last.instance_backup_id, newer.instance_backup_id);

    let history = await pgAdminClient.getBackupHistory(inst.instance_id);
    assert.deepEqual(history.map(h => h.period), ['2026-12', '2026-11']);

    let report = await pgAdminClient.getBackupReport();
    let row = report.find(r => r.instance_name === INST);
    assert.equal(row.last_status, 'RUNNING');
    assert.equal(row.last_success_location, 'gs://b/o/i/2026-11');
  });

  it('rejects unknown update properties', async function () {
    let rec = await pgAdminClient.createBackupRecord({instanceId: inst.instance_id, trigger: 'ADMIN', period: '2026-12'});
    try {
      await pgAdminClient.updateBackupRecord(rec.instance_backup_id, {instance_id: 'x'});
      assert.fail('should throw');
    } catch(e) {
      assert.match(e.message, /Invalid backup record property/);
    }
  });

  it('sets and clears the backup config', async function () {
    let cfg = await pgAdminClient.getBackupConfig(inst.instance_id);
    assert.isNull(cfg.gcs_path);

    await pgAdminClient.setBackupConfig(inst.instance_id, {gcsPath: 'gs://lab/pgfarm', updatedBy: 'alice'});
    cfg = await pgAdminClient.getBackupConfig(inst.instance_id);
    assert.equal(cfg.gcs_path, 'gs://lab/pgfarm');
    assert.equal(cfg.updated_by, 'alice');

    await pgAdminClient.setBackupConfig(inst.instance_id, {gcsPath: null, updatedBy: 'bob'});
    cfg = await pgAdminClient.getBackupConfig(inst.instance_id);
    assert.isNull(cfg.gcs_path);
  });

  it('removes backup rows when the instance is deleted', async function () {
    await query(`DELETE FROM pgfarm.instance WHERE instance_id = $1`, [inst.instance_id]);
    let resp = await query(`SELECT count(*)::int AS c FROM pgfarm.instance_backup WHERE instance_id = $1`, [inst.instance_id]);
    assert.equal(resp.rows[0].c, 0);
  });

});
