set search_path to pgfarm, public;

DO $$ BEGIN
  CREATE TYPE pgfarm.backup_status AS ENUM (
    'RUNNING',
    'COMPLETED',
    'FAILED',
    'SKIPPED'
  );
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE pgfarm.backup_type AS ENUM (
    'BACKUP',
    'RESTORE'
  );
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE pgfarm.backup_trigger AS ENUM (
    'CRON', -- scheduled monthly backup
    'USER', -- instance admin on demand backup (rate limited)
    'ADMIN' -- pgfarm admin backup, restore or archive
  );
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- One row per backup or restore run of an instance
CREATE TABLE IF NOT EXISTS pgfarm.instance_backup (
  instance_backup_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  instance_id UUID NOT NULL REFERENCES pgfarm.instance(instance_id) ON DELETE CASCADE,
  type backup_type NOT NULL DEFAULT 'BACKUP',
  status backup_status NOT NULL DEFAULT 'RUNNING',
  trigger backup_trigger NOT NULL,
  requested_by text,
  period text NOT NULL, -- YYYY-MM
  location text, -- full gs:// url of the backup period folder
  custom_location boolean NOT NULL DEFAULT false,
  job_name text,
  db_size_bytes bigint,
  dump_size_bytes bigint,
  started_at timestamp NOT NULL DEFAULT now(),
  completed_at timestamp,
  message text
);
CREATE INDEX IF NOT EXISTS instance_backup_instance_idx ON pgfarm.instance_backup(instance_id, started_at DESC);
CREATE INDEX IF NOT EXISTS instance_backup_status_idx ON pgfarm.instance_backup(status);

-- Per instance backup configuration.  A null gcs_path means the pgfarm default bucket.
CREATE TABLE IF NOT EXISTS pgfarm.instance_backup_config (
  instance_id UUID PRIMARY KEY REFERENCES pgfarm.instance(instance_id) ON DELETE CASCADE,
  gcs_path text,
  updated_by text,
  updated_at timestamp NOT NULL DEFAULT now()
);
