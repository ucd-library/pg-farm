import { assert } from 'chai';
import { spawnSync } from 'child_process';
import { pgfarm, pgfarmJson } from '../../helpers/cli.js';
import { apiGet } from '../../helpers/e2e-api.js';
import { waitForPodReady, waitForDeploymentAvailable, E2E_NAMESPACE } from '../../helpers/k8s.js';

const TEST_ORG  = 'e2e-org';
const TEST_INST = 'e2e-inst';
const TEST_DB   = 'e2e-db';
const INST_PATH = `${TEST_ORG}/${TEST_INST}`;
const DB_PATH   = `${TEST_ORG}/${TEST_DB}`;
const HOSTNAME  = `inst-${TEST_ORG}-${TEST_INST}`;
const REST_DEPLOYMENT = `rest-${TEST_ORG}-${TEST_DB}`;

// optional: the service hostname of another instance, used to check the NetworkPolicy keeps
// instance pods from reaching each other's pg-helper (port 3000).  ex: inst-test-test
// When unset, the suite creates and uses its own second instance (e2e-net-inst).
const OTHER_INSTANCE_HOST = process.env.E2E_OTHER_INSTANCE_HOST || '';
const NET_INST      = 'e2e-net-inst';
const NET_INST_PATH = `${TEST_ORG}/${NET_INST}`;
const NET_HOSTNAME  = `inst-${TEST_ORG}-${NET_INST}`;

/**
 * @function httpFromInstancePod
 * @description make an http request from the instance's postgres container (what a postgres
 * superuser could do with COPY ... TO PROGRAM).  The postgres image has perl, not curl.
 *
 * @param {String} host
 * @param {Number} port
 * @param {String} body json body POSTed to /users/apply
 *
 * @returns {String} 'STATUS <http status line>' or 'CONNECT_FAILED <reason>'
 */
function httpFromInstancePod(host, port, body) {
  const script = `
    use IO::Socket::INET;
    my $s = IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => $ARGV[1], Timeout => 5)
      or do { print "CONNECT_FAILED $@\\n"; exit 0 };
    my $b = $ARGV[2];
    print $s "POST /users/apply HTTP/1.0\\r\\nHost: x\\r\\nContent-Type: application/json\\r\\nContent-Length: ".length($b)."\\r\\n\\r\\n$b";
    my $l = <$s>; $l =~ s/\\r?\\n$//; print "STATUS $l\\n";
  `;
  const r = spawnSync('kubectl', [
    'exec', '-n', E2E_NAMESPACE, `${HOSTNAME}-0`, '-c', 'postgres', '--',
    'perl', '-e', script, host, String(port), body
  ], { encoding: 'utf-8', timeout: 30000 });
  return (r.stdout || r.stderr || '').trim();
}

/**
 * Instance user password sync and rotation through the signed pg-helper sidecar.
 * Requires e2e-org/e2e-inst and e2e-db (03/04 tests), the admin service configured with a
 * pg-helper signing key and the instance restarted since (so its sidecar has the public key).
 */
describe('password sync and rotation', function () {

  before(async function () {
    this.timeout(180000);
    const inst = await apiGet(`/api/instance/${INST_PATH}`, { allowNotFound: true });
    if (!inst) throw new Error(`Instance ${INST_PATH} not found — run 03-instance tests first`);
    if (inst.state !== 'RUN') {
      await pgfarm(['instance', 'start', INST_PATH], { timeout: 120000 });
    }
    await waitForPodReady(HOSTNAME, { timeoutMs: 180000 });
  });

  it('sync-users applies the stored passwords quickly', async function () {
    this.timeout(60000);
    const start = Date.now();
    const { exitCode, stdout, stderr } = await pgfarm(['instance', 'sync-users', INST_PATH], { timeout: 60000 });
    assert.equal(exitCode, 0, stdout + stderr);
    assert.isBelow(Date.now() - start, 30000);
  });

  it('sync-users --rotate-passwords rotates, records the rotation and keeps the instance usable', async function () {
    this.timeout(300000);
    const { exitCode, stdout, stderr } = await pgfarm(['instance', 'sync-users', INST_PATH, '--rotate-passwords'], { timeout: 120000 });
    assert.equal(exitCode, 0, stdout + stderr);

    // the admin service connects to the instance with the stored (new) postgres password
    const users = await apiGet(`/api/db/${DB_PATH}/users`);
    assert.isArray(users);

    // PostgREST restarted with the new authenticator password
    assert.isTrue(await waitForDeploymentAvailable(REST_DEPLOYMENT, { timeoutMs: 180000 }));
    const host = (process.env.PGFARM_HOST || '').replace(/\/$/, '');
    let status;
    for (let i = 0; i < 20; i++) {
      status = (await fetch(`${host}/api/query/${DB_PATH}/`)).status;
      if (status < 500) break;
      await new Promise(r => setTimeout(r, 3000));
    }
    assert.isBelow(status, 500, 'PostgREST should be able to log in after the rotation');

    const report = await pgfarmJson(['admin', 'password-rotation-report']);
    const row = (report || []).find(r => r.organization === TEST_ORG && r.instance === `inst-${TEST_INST}`);
    assert.isOk(row?.rotatedAt, 'rotation should be recorded');
    assert.isNotOk(row.lastError);
  });

  it('the sidecar rejects unsigned requests from inside the instance pod', function () {
    this.timeout(60000);
    const out = httpFromInstancePod('127.0.0.1', 3000,
      JSON.stringify({users: [{username: 'postgres', type: 'ADMIN', password: 'pwned'}]}));
    assert.match(out, /^STATUS HTTP\/1\.\d 401/, out);
  });

  describe('instance network isolation', function () {

    // the second instance to probe; E2E_OTHER_INSTANCE_HOST or the self-provisioned e2e-net-inst
    let otherHost = OTHER_INSTANCE_HOST;
    let startedNetInst = false;

    before(async function () {
      if (otherHost) return;
      this.timeout(240000);

      const existing = await apiGet(`/api/instance/${NET_INST_PATH}`, { allowNotFound: true });
      if (!existing) {
        await pgfarm(['instance', 'create', '--name', NET_INST, '--organization', TEST_ORG]);
      }

      const inst = await apiGet(`/api/instance/${NET_INST_PATH}`);
      if (inst.state !== 'RUN') {
        await pgfarm(['instance', 'start', NET_INST_PATH], { timeout: 120000 });
      }
      startedNetInst = true;
      await waitForPodReady(NET_HOSTNAME, { timeoutMs: 180000 });
      otherHost = NET_HOSTNAME;
    });

    after(async function () {
      if (!startedNetInst) return;
      this.timeout(120000);
      // best effort, the next run's resetE2EData() removes any leftover resources
      try {
        await pgfarm(['instance', 'stop', NET_INST_PATH], { timeout: 60000 });
      } catch (e) {
        console.warn(`Unable to stop ${NET_INST_PATH}: ${e.message}`);
      }
    });

    it('instance pods cannot reach another instance pg-helper', function () {
      this.timeout(60000);
      const out = httpFromInstancePod(otherHost, 3000, '{}');
      assert.match(out, /^CONNECT_FAILED/, out);
    });

    it('instance pods can still reach another instance on 5432 (fdw links)', function () {
      this.timeout(60000);
      const script = `use IO::Socket::INET; my $s = IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => 5432, Timeout => 5); print $s ? "OK\\n" : "CONNECT_FAILED $@\\n";`;
      const r = spawnSync('kubectl', ['exec', '-n', E2E_NAMESPACE, `${HOSTNAME}-0`, '-c', 'postgres', '--', 'perl', '-e', script, otherHost],
        { encoding: 'utf-8', timeout: 30000 });
      assert.equal((r.stdout || '').trim(), 'OK', r.stderr);
    });

  });

});
