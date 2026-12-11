import { assert } from 'chai';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import PG from 'pg';
import { query } from '../helpers/db.js';
import backup from '../../services/models/backup.js';

/**
 * Real dump/restore round trip.  Runs the exact bash scripts the backup and restore k8s
 * jobs run (backup._dumpScript() and backup._restoreScript()) inside the test postgres
 * container (helpers/compose.test.yml), with /work replaced by a scratch dir.
 *
 * Roles are cluster-wide in the test container, so the role created here is dropped in
 * after(), and the suite refuses to run if it already exists.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMPOSE_FILE = path.join(__dirname, '..', 'helpers', 'compose.test.yml');

const RAND = Math.random().toString(36).slice(2, 8);
const DB = `bk_roundtrip_${RAND}`;
const ROLE = `bk_test_role_${RAND}`;
const WORK = `/tmp/bkwork_${RAND}`;
const MARKER = 'PGFARM_RESTORE_WARNING';

const BASE_CON = {
  host: 'localhost',
  port: 15432,
  user: 'postgres',
  password: 'postgres',
};

/**
 * @function runInContainer
 * @description run a bash script inside the test postgres container as the postgres user
 *
 * @param {String} script bash script
 * @param {Object} opts
 * @param {Object} opts.env extra env variables
 *
 * @returns {Object} {code, output}
 */
function runInContainer(script, opts={}) {
  let envArgs = [];
  for( let [k, v] of Object.entries(Object.assign({PGUSER: 'postgres'}, opts.env || {})) ) {
    envArgs.push('-e', `${k}=${v}`);
  }
  let resp = spawnSync('docker', [
    'compose', '-f', COMPOSE_FILE, 'exec', '-T', ...envArgs, 'test-admin-db', 'bash', '-c', script
  ], {encoding: 'utf8', timeout: 50000});
  return {code: resp.status, output: (resp.stdout || '')+(resp.stderr || '')};
}

/**
 * @function reconnectingClientScript
 * @description wrap a script so background psql loops keep (re)connecting to the test
 * database while it runs, like PostgREST does when its sessions are terminated.  The loop
 * is stopped when the script exits.
 *
 * @param {String} script bash script to wrap
 *
 * @returns {String}
 */
function reconnectingClientScript(script) {
  // like a PostgREST pool, each client holds its connection open and reconnects as soon as
  // it is terminated (DROP DATABASE waits up to 5s for sessions to leave on their own)
  return `for i in 1 2 3; do
  ( while [ ! -f ${WORK}/stop-client ]; do
    psql -qAt -d "${DB}" -c 'SELECT pg_sleep(30)' > /dev/null 2>&1 || sleep 0.02
  done ) &
done
# pg_restore takes a moment to start (reading the dump) before it drops the database.  Make
# that deterministic so the clients always reconnect first, as PostgREST did on gke.
mkdir -p ${WORK}/bin
cat > ${WORK}/bin/pg_restore <<SHIM
#!/bin/bash
sleep 0.5
exec $(command -v pg_restore) "\\$@"
SHIM
chmod +x ${WORK}/bin/pg_restore
export PATH=${WORK}/bin:$PATH
stop_clients() {
  touch ${WORK}/stop-client
  # repeat, a client may have been connecting when the stop file was written
  for n in 1 2 3 4 5; do
    psql -qAt -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()" > /dev/null
    sleep 0.2
  done
  wait
}
trap stop_clients EXIT
sleep 1
${script}`;
}

/**
 * @function workScript
 * @description swap the job's /work volume path for the scratch dir
 *
 * @param {String} script
 * @returns {String}
 */
function workScript(script) {
  return script.replaceAll('/work', WORK);
}

/**
 * @function dbQuery
 * @description run a query against the round trip database
 *
 * @param {String} sql
 * @param {Array} params
 *
 * @returns {Promise<Object>} pg result
 */
async function dbQuery(sql, params) {
  let c = new PG.Client({...BASE_CON, database: DB});
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

describe('backup dump/restore scripts (real postgres)', function () {
  this.timeout(60000);

  before(async function () {
    let exists = await query('SELECT 1 FROM pg_roles WHERE rolname = $1', [ROLE]);
    if( exists.rows.length ) throw new Error(`Role ${ROLE} already exists, refusing to run`);

    await query(`CREATE ROLE "${ROLE}" LOGIN PASSWORD 'bk-test'`);
    await query(`CREATE DATABASE "${DB}"`);
    await dbQuery(`CREATE TABLE marker (v text)`);
    await dbQuery(`INSERT INTO marker VALUES ('before')`);
    await dbQuery(`GRANT SELECT ON marker TO "${ROLE}"`);

    let resp = runInContainer(`rm -rf ${WORK} && mkdir -p ${WORK}`);
    assert.equal(resp.code, 0, resp.output);
  });

  after(async function () {
    runInContainer(`rm -rf ${WORK}`);
    await query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await query(`DROP ROLE IF EXISTS "${ROLE}"`);
  });

  it('dump script writes roles and a custom format dump per database', function () {
    // only the test database: the postgres database holds the admin schema the other test
    // files use, and the restore script would pg_restore --clean over it
    let resp = runInContainer(workScript(backup._dumpScript()), {
      env: {DATABASES: DB}
    });
    assert.equal(resp.code, 0, resp.output);
    assert.include(resp.output, 'dump complete');

    let ls = runInContainer(`ls ${WORK}`);
    let files = ls.output.split('\n').filter(f => f);
    assert.includeMembers(files, ['roles.sql', `${DB}.backup`, 'pg_dump_version']);

    let roles = runInContainer(`cat ${WORK}/roles.sql`);
    assert.include(roles.output, ROLE);
  });

  it('restores data, tables and grants while a client keeps reconnecting', async function () {
    // change everything after the "backup"
    await dbQuery(`INSERT INTO marker VALUES ('after')`);
    await dbQuery(`CREATE TABLE post_backup (id int)`);
    await dbQuery(`REVOKE SELECT ON marker FROM "${ROLE}"`);

    // the download step writes databases.txt (never includes postgres)
    let resp = runInContainer(`printf '%s\\n' '${DB}' > ${WORK}/databases.txt`);
    assert.equal(resp.code, 0, resp.output);

    // simulate a PostgREST pod that is still shutting down: it holds a connection to the
    // database and reconnects right after being terminated.  runInContainer blocks node, so
    // the reconnect loop runs in the container next to the restore script.
    resp = runInContainer(workScript(reconnectingClientScript(backup._restoreScript())));

    assert.equal(resp.code, 0, resp.output);
    assert.include(resp.output, 'restore complete');
    assert.notInclude(resp.output, MARKER, resp.output);

    let rows = await dbQuery('SELECT v FROM marker ORDER BY v');
    assert.deepEqual(rows.rows.map(r => r.v), ['before']);

    let post = await dbQuery(`SELECT to_regclass('public.post_backup') AS t`);
    assert.isNull(post.rows[0].t);

    let grant = await dbQuery(`SELECT has_table_privilege($1, 'marker', 'SELECT') AS ok`, [ROLE]);
    assert.isTrue(grant.rows[0].ok);
  });

  it('fails when roles.sql is missing', function () {
    let resp = runInContainer(`mv ${WORK}/roles.sql ${WORK}/roles.sql.bak`);
    assert.equal(resp.code, 0, resp.output);
    try {
      resp = runInContainer(workScript(backup._restoreScript()));
      assert.notEqual(resp.code, 0);
      assert.include(resp.output, 'roles.sql not found');
    } finally {
      runInContainer(`mv ${WORK}/roles.sql.bak ${WORK}/roles.sql`);
    }
  });

});
