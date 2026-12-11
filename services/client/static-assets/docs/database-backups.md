# Database Backups

This page explains how PG Farm backs up your databases, how to request an on-demand backup, how to store backups in your own Google Cloud Storage bucket, which backup strategy fits your project, and how to restore data.

- [Overview](#overview)
- [What Is Backed Up](#what-is-backed-up)
- [Backup Schedule and Eligibility](#backup-schedule-and-eligibility)
- [How a Backup Runs](#how-a-backup-runs)
- [Backup Storage Layout](#backup-storage-layout)
- [Retention](#retention)
- [On-Demand Backups](#on-demand-backups)
- [Custom Backup Location](#custom-backup-location)
- [Backup Strategies](#backup-strategies)
- [Restoring a Backup](#restoring-a-backup)
- [Viewing Backup Status](#viewing-backup-status)
- [Costs](#costs)
- [Command Line Reference](#command-line-reference)

---

## Overview

PG Farm takes a **monthly backup** of every database instance up to **50GB**. Backups are written to PG Farm's backup storage, or to a Google Cloud Storage (GCS) bucket you own. With your own bucket there is no size limit.

Backup settings are managed per **instance**. If your instance hosts more than one database, all of them share the same backup schedule and location.

PG Farm backups are a safety net, not a replacement for your own data management plan. For data that changes often or can't be recreated, consider [using your own bucket](#custom-backup-location) and running [on-demand backups](#on-demand-backups) before major changes. [Backup Strategies](#backup-strategies) compares the options, including backups you run yourself.

---

## What Is Backed Up

Each backup contains:

- **`roles.sql`**: every user role on the instance, created with `pg_dumpall --roles-only`.
- **`<database>.backup`**: one file per database on the instance, including the `postgres` database, created with `pg_dump` in the custom format (`pg_dump -Fc`). The files are compressed and can be restored with `pg_restore`.
- **`backup.json`**: details about the backup: when it started and finished, who or what requested it, the `pg_dump` version, the database size, and the size and checksum of each file.

Backups are made with the same PostgreSQL version your instance runs, so the dump format always matches your server.

---

## Backup Schedule and Eligibility

- Backups run **monthly**, early on the first day of the month (Pacific time).
- An instance stored in PG Farm's backup storage is backed up only if all of its databases together are **50GB or smaller**. Larger instances are skipped, and the skip is recorded so you can see it on the Backups page. To back up a larger instance, [configure a custom backup location](#custom-backup-location).
- Instances with a custom backup location are backed up whatever their size.
- **Sleeping instances are backed up too.** PG Farm wakes the instance, takes the backup, then puts it back to sleep. If someone connects to the database during the backup, it stays awake and goes back to sleep on its usual schedule.
- Archived instances are not backed up.

---

## How a Backup Runs

PG Farm doesn't run backups inside your database server. Each backup runs as a temporary job that has its own disk:

1. If the instance is asleep, PG Farm wakes it.
2. PG Farm measures the size of every database on the instance.
3. A temporary job starts with a temporary disk sized to fit your databases.
4. The job dumps the roles and every database onto the temporary disk.
5. The files are uploaded to a temporary staging folder in the backup location. Only after every file uploads successfully does the staging folder replace that month's backup. A failed backup never overwrites a good one.
6. The job, its disk and its credentials are deleted.
7. If the instance was asleep, it is put back to sleep.

Your database stays online and usable during the backup. A backup is a consistent snapshot of each database at the moment that database's dump started.

---

## Backup Storage Layout

Backups are organized by organization, instance and month:

```
<backup location>/<organization>/<instance>/<YYYY-MM>/
    backup.json
    roles.sql
    postgres.backup
    <database>.backup
```

For example, a December 2026 backup of instance `inst-weather-stats` in organization `library`, with the custom location `gs://my-lab-backups/pgfarm`, is written to:

```
gs://my-lab-backups/pgfarm/library/inst-weather-stats/2026-12/
```

Running another backup in the same month **overwrites** that month's folder. Only the most recent backup of each month is kept.

---

## Retention

- **PG Farm backup storage:** the **3 most recent** monthly backups are kept. Older months are deleted automatically.
- **Custom backup location:** PG Farm **never deletes** backups from your bucket, apart from overwriting the current month's folder. Use [Object Lifecycle Management](https://cloud.google.com/storage/docs/lifecycle) rules on your bucket to delete old backups. For example, a rule that deletes objects older than 365 days. If [object versioning](https://cloud.google.com/storage/docs/object-versioning) is enabled on your bucket, overwritten backups are kept as noncurrent versions and keep using storage. Add a lifecycle rule that deletes noncurrent versions (for example `daysSinceNoncurrentTime: 30`), or turn versioning off for the backup bucket.

---

## On-Demand Backups

Database administrators can start a backup at any time from the **Backups** page in the database settings (the **Back Up Now** button), or from the [CLI](#command-line-reference).

- On-demand backups are limited to **one per day** for each instance. If you need another backup sooner, or need a backup restored, contact the PG Farm administrators.
- On-demand backups use the same location, size limit and month folder as scheduled backups. A backup taken on the 15th replaces the backup taken on the 1st of that month.
- Only one backup or restore can run on an instance at a time.

---

## Custom Backup Location

You can have PG Farm write your backups to a Google Cloud Storage bucket that you own. Use your own bucket if:

- Your instance is larger than 50GB, or
- You want to control how long backups are kept, or have direct access to the backup files.

PG Farm writes and reads backups using a dedicated **PG Farm backup service account**. The service account email is shown on the **Backups** page in your database settings. It looks like this:

```
pgfarm-backup@<pgfarm-project>.iam.gserviceaccount.com
```

### Requirements

- The bucket must be in the **us-central1** region, the same region as PG Farm. This keeps data transfer free. Buckets in other regions (including multi-region buckets such as `US`) are rejected.
- The PG Farm backup service account needs these roles **on the bucket**:
  - **Storage Object Admin** (`roles/storage.objectAdmin`) to write, read and replace backup files.
  - **Storage Legacy Bucket Reader** (`roles/storage.legacyBucketReader`) so PG Farm can confirm the bucket's region.
- You are responsible for the bucket's storage costs, retention rules and access.

### Step by step setup

1. **Create a bucket** in `us-central1`, if you don't already have one:

```bash
gcloud storage buckets create gs://my-lab-backups \
  --project=my-project \
  --location=us-central1 \
  --uniform-bucket-level-access
```

2. **Grant the PG Farm backup service account access** to the bucket. Replace the service account email with the one shown on your Backups page:

```bash
gcloud storage buckets add-iam-policy-binding gs://my-lab-backups \
  --member="serviceAccount:pgfarm-backup@<pgfarm-project>.iam.gserviceaccount.com" \
  --role="roles/storage.objectAdmin"

gcloud storage buckets add-iam-policy-binding gs://my-lab-backups \
  --member="serviceAccount:pgfarm-backup@<pgfarm-project>.iam.gserviceaccount.com" \
  --role="roles/storage.legacyBucketReader"
```

3. **Optional: add a lifecycle rule** to delete old backups. Save the following as `lifecycle.json`:

```json
{
  "rule": [
    {
      "action": {"type": "Delete"},
      "condition": {"age": 365}
    }
  ]
}
```

Then apply it:

```bash
gcloud storage buckets update gs://my-lab-backups --lifecycle-file=lifecycle.json
```

4. **Set the backup location** in PG Farm. On the database's **Backups** settings page, choose *My own Google Cloud Storage bucket*, enter the bucket and an optional path (for example `gs://my-lab-backups/pgfarm`), and click **Save Backup Location**. Or use the CLI:

```bash
pgfarm instance backup-location my-org/my-instance gs://my-lab-backups/pgfarm
```

When you save, PG Farm checks the bucket's region, then writes, reads and deletes a small test file (`.pgfarm-access-check`) as the backup service account. If any step fails, the location is not saved and the error explains what's missing.

To run the same check **without saving**, click **Test Access** on the Backups page, or use `--test`:

```bash
# test a bucket before saving it
pgfarm instance backup-location my-org/my-instance gs://my-lab-backups/pgfarm --test

# test the saved location, for example after changing the bucket's permissions
pgfarm instance backup-location my-org/my-instance --test
```

Once a custom location is saved, the Backups page also has a **Test access** link next to it.

5. **Optional: run an on-demand backup** to confirm everything works:

```bash
pgfarm instance backup my-org/my-instance --wait
```

To switch back to PG Farm backup storage, choose *PG Farm backup storage* on the Backups page, or run:

```bash
pgfarm instance backup-location my-org/my-instance --clear
```

Backups already in your bucket are not moved or deleted when you change the location.

---

## Backup Strategies

PG Farm's monthly backup is enough for many projects. If your data changes often, can't be recreated, or is larger than 50GB, plan for more. Most projects should combine at least two of these:

| Strategy | How often | What it covers | Size limit | Who can restore | Cost to you |
|---|---|---|---|---|---|
| PG Farm monthly backups ([schedule](#backup-schedule-and-eligibility)) | Monthly, automatic | Every database and user role on the instance | 50GB | PG Farm administrators | None |
| [Your own backup bucket](#custom-backup-location) | Monthly, plus on-demand | Every database and user role on the instance | None | PG Farm administrators, or you from the backup files | GCS storage |
| [On-demand backups](#on-demand-backups) | When you click **Back Up Now**, up to once a day | Same as the monthly backup | Same as your backup location | Same as your backup location | None, or GCS storage with your own bucket |
| [Scheduled backups you run yourself](#scheduled-backups-you-run-yourself) | Whatever you schedule (daily, hourly) | The databases and tables your account can read | None | You | Your own storage |
| [Table exports](#exporting-tables) | When you run them | The tables or queries you choose, as CSV | None | You | Your own storage |
| [Reproducible data](#keeping-your-data-reproducible) | Every change, in git | Your schema and load scripts, and the source files | None | You, by re-running the scripts | None |

Some common combinations:

- **Small, rarely changing databases:** PG Farm monthly backups, plus an on-demand backup before big changes such as a schema migration, a bulk update or delete, or a large data load.
- **Data you can't recreate, or data that changes daily:** your own scheduled `pg_dump`, plus the PG Farm monthly backups as a second copy.
- **Instances over 50GB, or backups kept longer than 3 months:** your own backup bucket.
- **Data loaded from files or other systems:** keep the load scripts and source files in git, so you can rebuild the database from scratch.

A monthly backup can be up to a month old when you need it, and an on-demand backup replaces that month's backup. If a change might not be noticed for a while, also keep your own `pg_dump` copy until you're sure.

General recommendations:

- **Know your recovery point.** With only the monthly backup, you can lose up to a month of changes.
- **Keep at least two copies** in different places, for example the PG Farm monthly backup plus your own daily `pg_dump`.
- **Test a restore** now and then. Restore a backup to your own computer and check that the data you care about is there.

### Scheduled Backups You Run Yourself

You can run `pg_dump` against your PG Farm database at any time, from your own computer or a server. You choose how often it runs and how long the copies are kept, and you can restore them yourself.

#### What you need

- The PostgreSQL client tools (`pg_dump`, `pg_restore`, `psql`). Use a version that is the **same as or newer than** the PG Farm server. To check the server version:

```bash
psql -c "SELECT version();"
```

- An account that can read every table you want to back up. `pg_dump` only includes what your account can read. Running it as a database administrator backs up everything.
- A token to use as the password. For a one-off backup, log in with `pgfarm auth login` and use `pgfarm auth token`. For scheduled backups, use a [service account](/docs/authenticate-service-account), which gets new tokens without an interactive login.

#### A one-off backup

```bash
export PGHOST=pgfarm.library.ucdavis.edu
export PGPORT=5432
export PGSSLMODE=require
export PGUSER=your-username
export PGPASSWORD="$(pgfarm auth token)"

pg_dump -d "my-org/my-database" -Fc -f my-database-$(date +%F).backup
```

`-Fc` writes PostgreSQL's compressed custom format, the same format PG Farm uses. It lets you restore the whole database, or only some tables, with `pg_restore`.

#### A daily backup with cron

This script uses a service account to get a token, dumps the database, optionally copies the file to your own bucket, and deletes local copies older than 14 days. Save it as `pgfarm-backup.sh`:

```bash
#!/bin/bash
set -euo pipefail

DATABASE="my-org/my-database"
SA_USERNAME="my-backup-service-account"
SA_SECRET_FILE="$HOME/.pgfarm-backup-secret"   # chmod 600
BACKUP_DIR="$HOME/pgfarm-backups"
BUCKET_PATH=""                                  # optional, ex: gs://my-lab-backups/manual
KEEP_DAYS=14

mkdir -p "$BACKUP_DIR"

# get a token for the service account
export PGPASSWORD=$(curl -sf -X POST https://pgfarm.library.ucdavis.edu/auth/service-account/login \
  -H "Content-Type: application/json" \
  -d "{\"username\": \"$SA_USERNAME\", \"secret\": \"$(cat "$SA_SECRET_FILE")\"}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')

export PGHOST=pgfarm.library.ucdavis.edu PGPORT=5432 PGSSLMODE=require PGUSER="$SA_USERNAME"

FILE="$BACKUP_DIR/$(echo "$DATABASE" | tr '/' '_')-$(date +%F).backup"
pg_dump -d "$DATABASE" -Fc -f "$FILE"

# make sure the file can be read before keeping it
pg_restore -l "$FILE" > /dev/null

if [ -n "$BUCKET_PATH" ]; then
  gcloud storage cp "$FILE" "$BUCKET_PATH/"
fi

find "$BACKUP_DIR" -name '*.backup' -mtime +$KEEP_DAYS -delete
```

Then schedule it, for example every night at 2am:

```bash
chmod +x pgfarm-backup.sh
crontab -e
# add:
0 2 * * * /path/to/pgfarm-backup.sh >> $HOME/pgfarm-backup.log 2>&1
```

The service account must be a user on the database with read access to every table. Ask a database administrator to add it on the database's **Users** page.

**Notes:**

- If the database is asleep, the first connection wakes it, which can take up to a minute. If your script times out, retry the connection.
- Keep backups somewhere other than the machine they protect. A copy in a bucket or on another server protects you if the machine is lost.
- Check the log now and then. A backup you never look at may have stopped working months ago.

### Exporting Tables

To keep a copy of specific tables, or share data with people who don't use PostgreSQL, export them to CSV with `psql`'s `\copy`. The file is written on your computer.

```bash
# a whole table
psql -d "my-org/my-database" -c "\copy my_schema.my_table TO 'my_table.csv' WITH CSV HEADER"

# the result of a query
psql -d "my-org/my-database" -c "\copy (SELECT * FROM my_table WHERE year = 2026) TO 'my_table_2026.csv' WITH CSV HEADER"
```

CSV exports don't include indexes, constraints, permissions or column types. Use them alongside a `pg_dump` backup, not instead of one. To load a CSV back into an existing table:

```bash
psql -d "my-org/my-database" -c "\copy my_schema.my_table FROM 'my_table.csv' WITH CSV HEADER"
```

### Keeping Your Data Reproducible

The most dependable backup is being able to rebuild your database from scratch:

- Keep your **schema** (the `CREATE TABLE` statements, views and functions) and your **load scripts** in git.
- Keep the **source files** you load from (CSV, spreadsheets, exports from other systems) somewhere safe and versioned, such as a bucket or a shared drive.
- Make the load scripts able to run on an empty database, so a rebuild is a single command.

This also covers mistakes that backups don't, such as a bad load that went unnoticed for months.

---

## Restoring a Backup

### Asking PG Farm to restore a backup

Restores are run by the PG Farm administrators. To request one, [contact PG Farm](/contact) with the organization, the instance, and the month (`YYYY-MM`) you want to restore. If you don't specify a month, the most recent successful backup is used.

If you only need part of the data back, such as one table, a full restore isn't the right tool. [Restore that part yourself](#restoring-a-single-table).

A restore reverses the backup process:

1. The instance is started in a **restoring** state. Database connections and the REST API are unavailable until the restore finishes.
2. A temporary job with a temporary disk downloads the backup files from the backup location (PG Farm storage or your bucket).
3. User roles are restored first, then the `postgres` database, then each of your databases. Each database is **dropped and recreated** from the backup.
4. The temporary job and its disk are deleted.
5. The instance returns to normal operation, and the public user setting is reapplied to match the current setting.

**A restore replaces all data on the instance.** Any changes made after the backup are lost.

### Restoring a whole database from your own backup

To replace a PG Farm database with one of your own `pg_dump` files, restore it into the database with `--clean`. This drops and recreates every object in the backup:

```bash
pg_restore -d "my-org/my-database" --clean --if-exists --no-owner --no-privileges my-database-2026-12-01.backup
```

- `--no-owner` and `--no-privileges` skip ownership and grants, which often refer to users that don't exist on the target. Re-grant access afterwards, or manage users on the database's **Users** page.
- Your account must own the objects being replaced, or be a database administrator.
- `pg_restore` prints any errors and carries on. Read the output: a few errors about objects that already exist are normal, but errors about missing tables or data are not.
- Use a `pg_restore` with the same version as the PG Farm server. A newer `pg_restore` can print errors about settings the server doesn't have (for example `unrecognized configuration parameter "transaction_timeout"`). These are usually harmless, but they make real errors harder to spot.

### Restoring a single table

List what is in a backup, then restore only the table you need:

```bash
# list the contents
pg_restore -l my-database.backup | grep 'TABLE'

# restore one table (definition and data) into a database where it doesn't exist
pg_restore -d "my-org/my-database" --no-owner --no-privileges -n my_schema -t my_table my-database.backup

# or restore only the data, into an existing, empty table
pg_restore -d "my-org/my-database" --data-only -n my_schema -t my_table my-database.backup
```

To compare old and new data before changing anything, restore the table into a different database, or rename the current table first:

```sql
ALTER TABLE my_schema.my_table RENAME TO my_table_current;
```

### Restoring to your own computer

You can restore any backup to a local PostgreSQL server to look at old data without touching PG Farm:

```bash
createdb my_database_copy
pg_restore -d my_database_copy --no-owner --no-privileges my-database.backup
```

### Using PG Farm backup files from your own bucket

If PG Farm backs up to your own bucket, the files are standard `pg_dump` files, one per database, and you can restore them the same way:

```bash
gcloud storage ls gs://my-lab-backups/pgfarm/my-org/my-instance/
gcloud storage cp gs://my-lab-backups/pgfarm/my-org/my-instance/2026-12/my-database.backup .
pg_restore -l my-database.backup
```

The folder also has `roles.sql`, the instance's user roles. You only need it to rebuild a whole instance on another server. See [Backup Storage Layout](#backup-storage-layout).

---

## Viewing Backup Status

The **Backups** page in your database settings shows:

- The time of the **last successful backup**, wherever it was stored.
- The current backup location: *PG Farm backup storage*, or the path in your own bucket.
- The status of the most recent attempt, including why it failed or was skipped.
- Recent backup and restore activity.

While a backup or restore is running, the page shows how long it has been running and **updates on its own** when it finishes. You don't need to refresh the page.

The database **Overview** page also shows the last backup time.

---

## Costs

- **PG Farm backup storage:** no cost to you.
- **Custom backup location:** you pay standard GCS storage costs for your bucket. Because the bucket is in the same region as PG Farm, moving data between PG Farm and your bucket is free.

---

## Command Line Reference

The [PG Farm CLI](/docs/authenticate) provides these backup commands. Database administrators can run the following commands for their instances:

```bash
# show backup location, last backup and recent history
pgfarm instance backup-status my-org/my-instance

# start an on-demand backup (limited to one per day), optionally wait for it to finish
pgfarm instance backup my-org/my-instance --wait

# show, set or clear the custom backup location
pgfarm instance backup-location my-org/my-instance
pgfarm instance backup-location my-org/my-instance gs://my-lab-backups/pgfarm
pgfarm instance backup-location my-org/my-instance --clear

# test access to a bucket, or to the saved location, without saving
pgfarm instance backup-location my-org/my-instance gs://my-lab-backups/pgfarm --test
pgfarm instance backup-location my-org/my-instance --test
```

PG Farm administrators also have:

```bash
# restore the last backup, a specific month, or a specific gs:// folder
pgfarm instance restore my-org/my-instance
pgfarm instance restore my-org/my-instance --period 2026-11
pgfarm instance restore my-org/my-instance --location gs://my-lab-backups/pgfarm/my-org/my-instance/2026-11

# archive an instance (backup to <location>/<org>/<instance>/archive, then stop it)
pgfarm instance archive my-org/my-instance

# backup report for all instances, and run the monthly backup now
pgfarm admin backup-report
pgfarm admin backup-all
```
