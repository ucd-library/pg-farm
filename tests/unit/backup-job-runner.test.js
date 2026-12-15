import { assert } from 'chai';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(__dirname, '..', '..', 'services', 'backup-job', 'index.js');
const FAKE_GCLOUD_DIR = path.join(__dirname, '..', 'helpers', 'fake-gcloud');

const ROOT = 'gs://bucket/my-org/inst-mydb';
const LOCATION = ROOT+'/2026-12';

/**
 * @function runJob
 * @description run the backup job runner with the fake gcloud on the PATH
 *
 * @param {Array<String>} args runner arguments
 * @param {Object} env additional env
 *
 * @returns {Promise<Object>} {code, stdout, stderr}
 */
function runJob(args, env={}) {
  return new Promise(resolve => {
    execFile('node', [RUNNER, ...args], {
      env : Object.assign({}, process.env, {
        PATH : FAKE_GCLOUD_DIR+path.delimiter+process.env.PATH,
        GOOGLE_APPLICATION_CREDENTIALS : ''
      }, env)
    }, (error, stdout, stderr) => {
      resolve({code: error ? error.code : 0, stdout, stderr});
    });
  });
}

describe('backup job runner', function () {
  this.timeout(20000);

  let tmp, workDir, stateFile, logFile, env;

  /**
   * @function getState
   * @description read the fake bucket state
   * @returns {Object}
   */
  const getState = () => JSON.parse(fs.readFileSync(stateFile, 'utf-8'));

  beforeEach(function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pgfarm-backup-test-'));
    workDir = path.join(tmp, 'work');
    fs.mkdirSync(workDir);
    stateFile = path.join(tmp, 'state.json');
    logFile = path.join(tmp, 'gcloud.log');
    fs.writeFileSync(logFile, '');
    env = {FAKE_GCS_STATE: stateFile, FAKE_GCS_LOG: logFile};
  });

  afterEach(function () {
    fs.rmSync(tmp, {recursive: true, force: true});
  });

  describe('upload', function () {

    beforeEach(function () {
      fs.writeFileSync(path.join(workDir, 'roles.sql'), 'CREATE ROLE alice;');
      fs.writeFileSync(path.join(workDir, 'postgres.backup'), 'pg-dump-postgres');
      fs.writeFileSync(path.join(workDir, 'mydb.backup'), 'pg-dump-mydb-data');
      fs.writeFileSync(path.join(workDir, 'pg_dump_version'), 'pg_dump (PostgreSQL) 16.4');
      // ext4 ephemeral disks have a lost+found dir that must be ignored
      fs.mkdirSync(path.join(workDir, 'lost+found'));

      fs.writeFileSync(stateFile, JSON.stringify({
        // existing backup for this month, including a database that no longer exists
        [LOCATION+'/backup.json'] : '{}',
        [LOCATION+'/roles.sql'] : 'old',
        [LOCATION+'/olddb.backup'] : 'old',
        // stale staging folder from a failed run
        [LOCATION+'/.staging-old/roles.sql'] : 'stale',
        // prior months
        [ROOT+'/2026-08/backup.json'] : '{}',
        [ROOT+'/2026-09/backup.json'] : '{}',
        [ROOT+'/2026-10/backup.json'] : '{}',
        [ROOT+'/2026-11/backup.json'] : '{}',
        // archives are never pruned
        [ROOT+'/archive/backup.json'] : '{}'
      }));
    });

    it('stages, swaps into the period folder, writes backup.json and prunes', async function () {
      let resp = await runJob([
        'upload', '--dir', workDir, '--location', LOCATION, '--backup-id', 'b1', '--retention', '3'
      ], Object.assign({BACKUP_META: JSON.stringify({period: '2026-12', trigger: 'CRON'})}, env));

      assert.equal(resp.code, 0, resp.stdout+resp.stderr);
      let state = getState();
      let keys = Object.keys(state).sort();

      assert.deepEqual(keys, [
        ROOT+'/2026-10/backup.json',
        ROOT+'/2026-11/backup.json',
        LOCATION+'/backup.json',
        LOCATION+'/mydb.backup',
        LOCATION+'/postgres.backup',
        LOCATION+'/roles.sql',
        ROOT+'/archive/backup.json'
      ].sort());

      assert.equal(state[LOCATION+'/roles.sql'], 'CREATE ROLE alice;');
      let meta = JSON.parse(state[LOCATION+'/backup.json']);
      assert.equal(meta.backupId, 'b1');
      assert.equal(meta.period, '2026-12');
      assert.equal(meta.trigger, 'CRON');
      assert.equal(meta.pgDumpVersion, 'pg_dump (PostgreSQL) 16.4');
      assert.deepEqual(meta.databases.map(d => d.name).sort(), ['mydb', 'postgres']);
      assert.equal(meta.databases.find(d => d.name === 'mydb').sizeBytes, 'pg-dump-mydb-data'.length);
      for( let db of meta.databases ) {
        assert.isString(db.crc32c, db.name+' crc32c');
      }
      // generation suffixes from storage_url must never leak into object names or metadata
      for( let key of keys ) {
        assert.notInclude(key, '#');
      }
      assert.notInclude(state[LOCATION+'/backup.json'], '#');

      // result line for the admin service
      let resultLine = resp.stdout.split('\n').find(l => l.includes('PGFARM_BACKUP_RESULT'));
      assert.equal(JSON.parse(resultLine).result.backupId, 'b1');

      // old files are only removed after the upload succeeded
      let calls = fs.readFileSync(logFile, 'utf-8').trim().split('\n').map(l => JSON.parse(l));
      let firstCp = calls.findIndex(c => c[1] === 'cp');
      let firstRm = calls.findIndex(c => c[1] === 'rm');
      assert.isBelow(firstCp, firstRm);
    });

    it('does not prune without --retention (custom buckets)', async function () {
      let resp = await runJob(['upload', '--dir', workDir, '--location', LOCATION, '--backup-id', 'b1'], env);
      assert.equal(resp.code, 0, resp.stdout+resp.stderr);
      assert.property(getState(), ROOT+'/2026-08/backup.json');
    });

    it('fails without touching the existing backup when there are no dump files', async function () {
      fs.rmSync(path.join(workDir, 'mydb.backup'));
      fs.rmSync(path.join(workDir, 'postgres.backup'));
      let resp = await runJob(['upload', '--dir', workDir, '--location', LOCATION, '--backup-id', 'b1'], env);
      assert.notEqual(resp.code, 0);
      assert.equal(getState()[LOCATION+'/olddb.backup'], 'old');
    });
  });

  describe('download', function () {

    it('downloads the backup files and writes databases.txt', async function () {
      fs.writeFileSync(stateFile, JSON.stringify({
        [LOCATION+'/backup.json'] : JSON.stringify({
          roles : 'roles.sql',
          databases : [
            {name: 'postgres', file: 'postgres.backup'},
            {name: 'mydb', file: 'mydb.backup'},
            {name: 'other', file: 'other.backup'}
          ]
        }),
        [LOCATION+'/roles.sql'] : 'roles',
        [LOCATION+'/postgres.backup'] : 'pg',
        [LOCATION+'/mydb.backup'] : 'mydb',
        [LOCATION+'/other.backup'] : 'other'
      }));

      let resp = await runJob(['download', '--dir', workDir, '--location', LOCATION], env);
      assert.equal(resp.code, 0, resp.stdout+resp.stderr);

      for( let file of ['roles.sql', 'postgres.backup', 'mydb.backup', 'other.backup'] ) {
        assert.isTrue(fs.existsSync(path.join(workDir, file)), file);
      }
      assert.equal(fs.readFileSync(path.join(workDir, 'databases.txt'), 'utf-8'), 'mydb\nother\n');
    });

    it('fails when the backup does not exist', async function () {
      fs.writeFileSync(stateFile, '{}');
      let resp = await runJob(['download', '--dir', workDir, '--location', LOCATION], env);
      assert.notEqual(resp.code, 0);
    });
  });

});
