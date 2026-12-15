# Instance Passwords: Sync and Rotation

PG Farm stores the password of every instance user (`pgfarm.instance_user.password`)
in the admin database. The gateway sends that password to the instance when a user
logs in with their PG Farm token, PostgREST reads the `pgfarm-authenticator`
password when it starts, and the admin service connects as `postgres` with it.

The passwords are applied to the instance by the **pg-helper** sidecar, and they
are rotated weekly.

## pg-helper sidecar

Each instance pod runs a `pg-helper` container next to postgres
(`services/pg-helpers`). It shares the postgres unix socket
(`/var/run/postgresql`), where `postgres` logs in without a password, so it can
set any role's password even when the stored `postgres` password no longer
matches the instance, for example after a restore.

It has a single endpoint, `POST /users/apply`, with the body
`{users: [{username, password, type}]}`. It creates missing roles and sets the
password of existing ones in **one transaction**, so either every user is
applied or none are. It also grants users to `pgfarm-authenticator`, and makes
that role `NOINHERIT` when it creates it. Roles are never dropped. Statement
logging is off for the transaction, and passwords are never logged.

The sidecar never connects to the admin database and holds no credentials.

### Request signing

Anything running in the instance pod can reach the sidecar, including a postgres
superuser running `COPY ... TO PROGRAM`. So every request must be signed by the
admin service (`services/lib/pg-helper-auth.js`):

- The admin service has an **ed25519 private key**. Instance pods get only the
  public key(s), through `PG_HELPER_PUBLIC_KEYS`, which `instance.apply()`
  injects into the pg-helper container.
- `PG_HELPER_PUBLIC_KEYS` must be set for the admin service **and** the
  gateway, because the gateway also starts instances when it wakes them. It
  takes the single-line base64 form of the key (the line between the PEM
  `BEGIN`/`END` lines), comma separated for more than one. Without it, an
  instance started by that service gets no key, and its syncs fail with a 401
  until the instance is restarted from a service that has the key.
- The signature covers the method, the path, the target instance name, a
  timestamp, a random nonce and the sha256 of the body.
- The sidecar rejects these requests with a 401:
  - a missing or invalid signature
  - a request signed for another instance
  - a timestamp more than 60s off (`PG_HELPER_SIGNING_MAX_SKEW_MS`)
  - a nonce it has already seen

### NetworkPolicy

`allow-database` (in pg-farm-deployment, `kustomize/networking/base`) allows:

- port 5432 from database, core-service, gateway and backup-job pods
- port 3000 (pg-helper) only from the admin service (`app: admin`)

Instances can't reach each other's sidecar at all. Within the same pod the sidecar
is still reachable, which is why requests must be signed.

## Sync

```bash
pgfarm instance sync-users <org/instance>                     # apply the stored passwords
pgfarm instance sync-users <org/instance> --rotate-passwords  # new passwords, restarts PostgREST
pgfarm instance sync-users <org/instance> --hard-reset        # also always restart PostgREST
```

`instance.syncUsers()` works in three steps:

1. Write any new passwords to `instance_user.pending_password`.
2. Send every user in one signed request to the sidecar.
3. Promote `pending_password` to `password`.

If step 2 fails, the pending passwords stay, and the next sync applies them.
Users of the types ADMIN, USER, PUBLIC, PGREST and SERVICE_ACCOUNT are synced. The
public user always gets the shared public password.

The new passwords are live on the instance a moment before they're promoted. To
cover that window:

- The gateway retries a rejected login (28P01) once, with the pending password or
  a newly promoted one. It also reloads the password before a sleeping
  connection reconnects.
- The admin service's own instance connections fall back to the pending
  `postgres` password.

A restore re-applies the current passwords after the restore job and before
PostgREST starts, because `roles.sql` brings back the passwords from when the
backup was taken.

## Weekly rotation

- **Schedule:** Sunday at 3am Pacific (`PASSWORD_ROTATION_CRON`, default
  `0 3 * * 0`), with `PASSWORD_ROTATION_CONCURRENCY` instances at a time.
  `PASSWORD_ROTATION_ENABLED=false` turns it off.
- **RUN instances:** every user except the public user gets a new password,
  including `postgres` and `pgfarm-authenticator`. PostgREST is then restarted for
  every database on the instance, which is a short REST API interruption.
- **SLEEP instances:** these aren't woken. They're marked due in
  `pgfarm.instance_password_rotation`, and they're rotated by a sweep every 10
  minutes (`PASSWORD_ROTATION_DUE_CRON`) once they're running again. The rotation
  can't happen during the wake itself, because instances are usually woken by the
  gateway, which has no signing key.
- **Other states** (for example archived) are skipped.

```bash
pgfarm admin rotate-passwords            # run the weekly rotation now
pgfarm admin password-rotation-report    # last rotation, due flag and last error per instance
```

## Deployment

1. Create the signing key in Secret Manager. This is a one-time step, and it
   prints the `PG_HELPER_PUBLIC_KEYS=...` line:
   ```bash
   cd pg-farm-deployment/cmds
   ./create-pg-helper-signing-key.sh
   ```
   Add that line to `kustomize/env/overlays/<env>/config.env`.
   The script runs:
   ```bash
   openssl genpkey -algorithm ed25519 -out private.pem
   openssl pkey -in private.pem -pubout
   ```
2. Create the k8s secret. `pg-helper-signing` is defined in the `secrets` section of
   `.cork-kube-config` in pg-farm-deployment. It is deployed with the rest of the secrets by
   `cork-kube up <env>` or `cork-kube secrets deploy <env>`, or on its own with
   `cork-kube secrets deploy <env> -s pg-helper-signing`. The admin deployment mounts it at
   `/etc/pgfarm/pg-helper-signing/private.pem` (`PG_HELPER_SIGNING_KEY_FILE`). The mount
   is required, so admin won't start until the secret exists.
3. Deploy the env, admin, gateway and the NetworkPolicy, then restart each instance
   (`pgfarm instance restart`, or stop and start it). `apply()` recreates the
   StatefulSet with `PG_HELPER_PUBLIC_KEYS`, and the new sidecar no longer mounts
   the `service-account` secret. Until an instance is restarted, its old sidecar
   rejects the new requests, and syncs fail with a clear error.
4. Run `pgfarm instance sync-users <org/instance>` to check an instance.

**Rotating the signing key:**

1. Add a new version with `./create-pg-helper-signing-key.sh --force`.
2. Set `PG_HELPER_PUBLIC_KEYS` in `config.env` to the old **and** new keys,
   comma separated.
3. Run `cork-kube secrets deploy <env> -s pg-helper-signing`, restart admin and the gateway,
   then restart the instances.
4. Remove the old public key.

## Not covered yet

- Passwords are still stored in plaintext in the admin database. Encrypting them
  at rest is a separate change.
- Request bodies travel in plaintext over the pod network. Port 3000 is reachable
  only from admin.
- Gateway to instance connections don't use TLS.
