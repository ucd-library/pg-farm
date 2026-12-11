# Testing PG Farm

All tests live in `tests/` and use Mocha + Chai. Run every command below from the
`tests/` directory after `npm install`.

## Quick reference

| Command | What runs | Needs | Dev cluster on? |
|---|---|---|---|
| `npm run test:unit` | `unit/` | Nothing (no Docker, no network) | No |
| `npm test` | `unit/`, `integration/`, `api/`, `gateway/` | Docker (test Postgres container) | No |
| `npm run test:integration` | `integration/` | Docker | No |
| `npm run test:api` | `api/` | Docker | No |
| `npm run test:gateway` | `gateway/` | Docker | No |
| `npm run test:e2e` | `e2e/cli/` against a local stack | Docker Desktop k8s with the pgfarm stack running | No |
| `npm run test:e2e:gke-dev` | `e2e/cli/` against dev | Dev cluster on, the branch under test deployed to dev | **Yes** |

Only the e2e suites talk to a real pgfarm deployment. Everything else is
self-contained and safe to run anywhere.

## Unit, integration, api and gateway tests

```bash
cd tests
npm install
npm test
```

`npm test` uses `.mocharc.yml`, which loads `helpers/env.cjs` (sets
`K8S_DISABLED=true` and points the admin client at the test database) and
`helpers/hooks.js`. The hooks start a throwaway Postgres container on port
`15432`, load the admin schema, and remove the container when the run ends.
Docker must be running. Nothing talks to kubernetes or Google Cloud.

| Folder | Scope |
|---|---|
| `unit/` | Pure functions and models with stubbed dependencies |
| `integration/` | Models against the real test Postgres (admin schema loaded) |
| `api/` | Express routes with a fake auth layer, via HTTP |
| `gateway/` | HTTP and Postgres wire protocol proxy behavior |

### Running a subset

```bash
# one file
npx mocha unit/backup-model.test.js

# several files (quote globs)
npx mocha 'unit/backup-*.test.js'

# by test name
npx mocha --grep "backup API"

# unit tests only, no Docker
npm run test:unit
```

When you pass file paths to `npx mocha`, `.mocharc.yml` still supplies the env
and Docker hooks, so integration/api files work the same way.

## E2E tests

The e2e suite drives the real `pgfarm` CLI against a running stack and checks the
result through the API and `kubectl`. It does not import service code. Files run
in order (`01-auth` through `09-backup`) and later files depend on the org,
instance and database created by earlier ones.

| File | Covers |
|---|---|
| `01-auth.test.js` | Login state, `auth token` |
| `02-org.test.js` | Organization create/get/update |
| `03-instance.test.js` | Instance create, StatefulSet and pod readiness |
| `04-database.test.js` | Database create/get/list |
| `05-users.test.js` | Instance users and grants |
| `06-sleep-wake.test.js` | Stop/start, sleep and wake through the gateway |
| `07-database-features.test.js` | `restart-api`, `update-api-cache`, `expose-table`, `init` |
| `08-public-user.test.js` | `instance public-user` status/enable/disable |
| `09-backup.test.js` | `backup-status`, `backup-location`, `backup-location --test` (no saved location, unreadable bucket); with `E2E_BACKUP=true` a real backup and a real restore verified against known data; with `E2E_ARCHIVE=true` also archive and restore from archive |

Test resources use fixed names prefixed with `e2e-` (`e2e-org`, `e2e-inst`,
`e2e-db`). `resetE2EData()` in `helpers/db.js` deletes `e2e-%` rows directly from
the admin database at the start of the run, which is why the admin DB must be
reachable.

### Against the dev cluster (`npm run test:e2e:gke-dev`)

Requires the **dev cluster to be on** and the code you want to test **built and
deployed to dev** (see the pg-farm-deployment repo). The tests run against what is
deployed, not your working tree.

1. Point kubectl at dev. The hooks refuse to run unless the current context is
   the `pgfarm-dev` cluster, so prod cannot be hit by accident.

   ```bash
   cd pg-farm-deployment
   cork-kube init dev
   kubectl config current-context   # gke_pgfarm-419213_us-central1-c_pgfarm-dev
   ```

   If you set `KUBECONFIG` in your shell profile to another file, `cork-kube init`
   still writes to `~/.kube/config`. Use `export KUBECONFIG=~/.kube/config` in the
   terminal you run tests from.

2. Point the CLI at dev and log in (opens a browser):

   ```bash
   pgfarm config set host https://dev.pgfarm.library.ucdavis.edu
   pgfarm auth login
   ```

   The tests read the token from `~/.pg-farm.json` and stop immediately if it is
   missing or expired. The account must be a PG Farm admin.

3. Port-forward the admin database (keep it running in another terminal):

   ```bash
   kubectl port-forward svc/admin-db 30544:5432 -n default
   ```

4. Run the suite. The admin DB password is the `POSTGRES_PASSWORD` of the
   `admin-db` StatefulSet:

   ```bash
   cd tests
   export E2E_ADMIN_DB_PASSWORD=$(kubectl get sts admin-db -n default \
     -o jsonpath='{.spec.template.spec.containers[?(@.name=="admin-db")].env[?(@.name=="POSTGRES_PASSWORD")].value}')

   npm run test:e2e:gke-dev

   # include the real backup run (see below)
   E2E_BACKUP=true npm run test:e2e:gke-dev

   # a single file (earlier files must have run once so e2e-org/e2e-inst exist)
   E2E_BACKUP=true npx mocha --config .mocharc.e2e.gke-dev.yml e2e/cli/09-backup.test.js
   ```

5. Afterwards, point the CLI back at production:

   ```bash
   pgfarm config set host https://pgfarm.library.ucdavis.edu
   ```

The `e2e-inst` instance is left running or asleep on dev after the run. The next
run resets it.

### Against a local stack (`npm run test:e2e`)

Requires Docker Desktop kubernetes with the pgfarm stack running and reachable at
`http://localhost:30000` (see the pg-farm-deployment README). No dev cluster.

```bash
kubectl config use-context docker-desktop
pgfarm config set host http://localhost:30000
pgfarm auth login

# admin DB port-forward, in another terminal
kubectl port-forward svc/admin-db 30544:5432 -n pg-farm

cd tests
npm run test:e2e
```

### Opt-in flags

Some e2e tests are skipped unless you turn them on, because they cost money or
affect other instances on the cluster.

| Variable | Effect | Extra requirements |
|---|---|---|
| `E2E_BACKUP=true` | `09-backup` writes a marker row to `e2e-db`, runs a real backup of `e2e-org/e2e-inst` (k8s Job, throwaway disk, upload to GCS), changes the data, then runs a real restore while PostgREST is connected. Asserts both records are `COMPLETED` without pg_restore errors, the data matches the backup, PostgREST comes back, and no backup Job, Secret or PVC is left behind. | Backup build deployed; `pgfarm-backup` service account set up (`cmds/setup-backup-service-account.sh <env>` in pg-farm-deployment); `BACKUP_BUCKET` set in the env ConfigMap |
| `E2E_ARCHIVE=true` | With `E2E_BACKUP=true`: archives `e2e-inst` (final backup to the `archive` folder, instance resources removed), then restores it with `--period archive` and checks the data. Adds several minutes | Same as `E2E_BACKUP` |
| `PGFARM_E2E_TEST_ADMIN_SLEEP=true` | Runs `pgfarm admin sleep`, which puts **every** eligible instance on the cluster to sleep | Only use on dev |

### E2E environment variables

| Variable | Local default | gke-dev default | Description |
|---|---|---|---|
| `PGFARM_HOST` | `http://localhost:30000` | `https://dev.pgfarm.library.ucdavis.edu` | API base URL used for verification calls |
| `E2E_K8S_NAMESPACE` | `pg-farm` | `default` | Namespace pgfarm deploys instances into |
| `E2E_ADMIN_DB_HOST` | `localhost` | `localhost` | Admin DB host (port-forwarded) |
| `E2E_ADMIN_DB_PORT` | `30544` | `30544` | Admin DB port |
| `E2E_ADMIN_DB_USER` | `postgres` | `postgres` | Admin DB user |
| `E2E_ADMIN_DB_PASSWORD` | `postgres` | *(set it, see above)* | Admin DB password |
| `E2E_ADMIN_DB_NAME` | `postgres` | `postgres` | Admin DB name |
| `PGFARM_CONF_FILE` | `~/.pg-farm.json` | `~/.pg-farm.json` | CLI config with the login token |
| `E2E_BACKUP` | unset | unset | See opt-in flags |
| `PGFARM_E2E_TEST_ADMIN_SLEEP` | unset | unset | See opt-in flags |

## Backup testing

Backups touch kubernetes Jobs, GCS and instance sleep/wake, so they are covered at
every level.

| File | Covers | Needs |
|---|---|---|
| `unit/backup-model.test.js` | Period, GCS path parsing, disk sizing, Job manifests, rate limit, size cap; `restore` source selection (last backup, period, location, 404/409); `_runRestore` (PostgREST stopped before the job, instance back to RUN, warnings, failures); `archive`; the monthly `backupAll`; `reconcileRunning` after an admin restart; custom bucket validation, `testLocation` and service account impersonation; hiding the PG Farm bucket (`redactDefaultLocation`); Job cleanup and failure log tails; no auto sleep during a backup | Nothing |
| `unit/backup-job-runner.test.js` | `services/backup-job/index.js` upload/download: staging, month overwrite, `backup.json`, retention pruning, failure handling. Uses a fake `gcloud` (`tests/helpers/fake-gcloud/`) that mimics real `gcloud storage` output, including `#generation` suffixes on `storage_url` | Nothing |
| `integration/backup-scripts.test.js` | Runs the real dump and restore bash scripts from the backup model in the test Postgres container: roles and custom format dumps, then a restore over changed data **while clients keep reconnecting, like a PostgREST pod that is still shutting down**, checking rows, tables and grants match the dump | Docker |
| `integration/backup.test.js` | Backup schema re-apply, backup records and config in the admin DB, last-backup lookups, rows removed with the instance | Docker |
| `api/backup-api.test.js` | Status and history, 24h rate limit for instance admins (none for PG Farm admins, failed runs not counted), 409 while running, location validation, `POST /backup/config/test` (saved or given path, PG Farm bucket refused, error messages, nothing saved), PG Farm bucket hidden from instance admins but shown to PG Farm admins and custom locations always shown, last backup time on the instance, restore | Docker |
| `gateway/http-proxy-restore.test.js`, `gateway/pg-proxy-restore.test.js` | PostgREST requests get a 503 and Postgres logins are refused while an instance is RESTORING or ARCHIVING, without waking it | Docker |
| `e2e/cli/09-backup.test.js` | CLI `backup-status`, `backup-location`, `backup-location --test`; real backup and restore with `E2E_BACKUP=true`; archive with `E2E_ARCHIVE=true` | Dev cluster (or local stack) |

### Manual checks on dev

The e2e suite covers backup and restore of an awake instance in the default bucket,
and optionally archive. These paths need a manual run on dev (replace `e2e-org/e2e-inst` as needed):

```bash
# 1. Sleeping instance: wakes, backs up, goes back to sleep
pgfarm instance stop e2e-org/e2e-inst
pgfarm instance backup e2e-org/e2e-inst --wait
pgfarm instance backup-status e2e-org/e2e-inst          # instance state should be SLEEP again

# 2. Files in the bucket (one month folder, no .staging-* left behind)
gcloud storage ls -l "gs://app-database-backups-dev/e2e-org/inst-e2e-inst/**"
gcloud storage cat "gs://app-database-backups-dev/e2e-org/inst-e2e-inst/$(date +%Y-%m)/backup.json"

# 3. Same-month overwrite: run again, the month folder holds only the new files
pgfarm instance backup e2e-org/e2e-inst --wait

# 4. Custom bucket (bucket in us-central1, pgfarm-backup SA granted Storage Object Admin)
pgfarm instance backup-location e2e-org/e2e-inst gs://<your-bucket>/pgfarm-test
pgfarm instance backup e2e-org/e2e-inst --wait
pgfarm instance backup-location e2e-org/e2e-inst --clear

# 5. Restore (admin only, replaces the instance's data)
pgfarm instance restore e2e-org/e2e-inst --wait --yes

# 6. Archive (admin only, final backup then instance resources removed)
pgfarm instance archive e2e-org/e2e-inst --wait

# 7. Monthly cron equivalent, all instances (admin)
pgfarm admin backup-all
pgfarm admin backup-report

# Nothing left behind after any of the above
kubectl get jobs,secrets,pvc -l pgfarm-type=backup-job -n default
```

While a backup or restore runs, its pod is visible with
`kubectl get pods -l pgfarm-type=backup-job -n default`. Job logs include
`PGFARM_BACKUP_RESULT` (upload summary) and `PGFARM_RESTORE_WARNING` lines.

## Troubleshooting e2e runs

| Symptom | Cause | Fix |
|---|---|---|
| Many k8s checks fail at once (`StatefulSet exists` false, `Pod ... not ready after 120000ms`, port-forward never opens) while API checks pass | kubectl lost its context mid-run. The hooks only check the context at the start; another tool clearing `current-context` in `~/.kube/config` breaks every later kubectl call (`kubectl get pods` then hits `localhost:8080`) | Re-run `cork-kube init dev`, avoid switching clusters in other terminals during the run, and re-run the suite |
| Later files fail with `Database 'e2e-db' not found` | An earlier file (`03-instance`, `04-database`) failed, so its resources were never created | Fix the first failure, then re-run the whole suite |
| Backup fails with `pg_dumpall: ... Connection timed out` | The `allow-database` NetworkPolicy (pg-farm-deployment `kustomize/networking`) does not admit `pgfarm-type=backup-job` pods | Apply the networking kustomization with `backup-job` in the allowed list |
| Backup fails with a GCS permission error | Backup service account not set up for that environment | Run `cmds/setup-backup-service-account.sh <env>` in pg-farm-deployment |
| `05-users` `sync-users` times out (the request eventually returns after ~9 minutes) | The instance's pg-helper sidecar (`pgfarm-type=database`) builds its context from the admin DB, but the `allow-core` NetworkPolicy only admits `core-service` and `gateway` pods, so the connection hangs until the TCP timeout | Known issue, not test-related. See the networking policies in pg-farm-deployment |
| `06-sleep-wake` "start (wake from sleep)" hook times out at 30s | Waking re-creates the StatefulSet and waits for Postgres; on GKE this takes roughly 20-40s depending on node scheduling | Re-run; if it keeps happening, raise the hook timeout |
