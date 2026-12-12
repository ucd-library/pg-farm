set search_path to pgfarm, public;

-- Weekly instance password rotation status.  One row per instance.
-- due is set for instances that were asleep when the rotation ran, they are rotated when
-- they next start.
CREATE TABLE IF NOT EXISTS pgfarm.instance_password_rotation (
  instance_id UUID PRIMARY KEY REFERENCES pgfarm.instance(instance_id) ON DELETE CASCADE,
  due boolean NOT NULL DEFAULT false,
  rotated_at timestamp,
  last_attempt_at timestamp,
  last_error text,
  updated_at timestamp NOT NULL DEFAULT now()
);
