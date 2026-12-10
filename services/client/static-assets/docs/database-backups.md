# Database Backups

This page explains how PG Farm backs up your databases, how to request an on-demand backup, how to store backups in your own Google Cloud Storage bucket, and how restores work.

- [Overview](#overview)
- [What Is Backed Up](#what-is-backed-up)
- [Backup Schedule and Eligibility](#backup-schedule-and-eligibility)
- [How a Backup Runs](#how-a-backup-runs)
- [Backup Storage Layout](#backup-storage-layout)
- [Retention](#retention)
- [On-Demand Backups](#on-demand-backups)
- [Custom Backup Location](#custom-backup-location)
- [Restoring a Backup](#restoring-a-backup)
- [Viewing Backup Status](#viewing-backup-status)
- [Costs](#costs)
- [Command Line Reference](#command-line-reference)

---

## Overview

PG Farm takes a **monthly backup** of every database instance up to **50GB**. Backups are written to PG Farm's backup storage, or to a Google Cloud Storage (GCS) bucket you own. With your own bucket there is no size limit.

Backup settings are managed per **instance**. If your instance hosts more than one database, all of them share the same backup schedule and location.

PG Farm backups are a safety net, not a replacement for your own data management plan. For data that changes often or can't be recreated, consider [using your own bucket](#custom-backup-location) and running [on-demand backups](#on-demand-backups) before major changes.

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

## Restoring a Backup

Restores are run by the PG Farm administrators. To request one, [contact PG Farm](/contact) with the organization, the instance, and the month (`YYYY-MM`) you want to restore. If you don't specify a month, the most recent successful backup is used.

A restore reverses the backup process:

1. The instance is started in a **restoring** state. Database connections and the REST API are unavailable until the restore finishes.
2. A temporary job with a temporary disk downloads the backup files from the backup location (PG Farm storage or your bucket).
3. User roles are restored first, then the `postgres` database, then each of your databases. Each database is **dropped and recreated** from the backup.
4. The temporary job and its disk are deleted.
5. The instance returns to normal operation, and the public user setting is reapplied to match the current setting.

**A restore replaces all data on the instance.** Any changes made after the backup are lost.

Since the backup files are standard `pg_dump` custom-format files, you can also restore them yourself to any PostgreSQL server of the same or a newer version, using `pg_restore`:

```bash
gcloud storage cp gs://my-lab-backups/pgfarm/my-org/my-instance/2026-12/my-database.backup .
pg_restore --no-owner -d my_local_database my-database.backup
```

---

## Viewing Backup Status

The **Backups** page in your database settings shows:

- The time of the **last successful backup**, wherever it was stored.
- The current backup location.
- The status of the most recent attempt, including why it failed or was skipped.
- Recent backup and restore activity.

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
