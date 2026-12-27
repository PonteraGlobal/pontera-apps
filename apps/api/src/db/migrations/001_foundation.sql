-- 001_foundation: identity, sessions, audit (hash-chained, append-only), outbox, feature flags, break-glass.
-- Traceability: SDS 5 (Identity), 6 (roles), 12.1 (audit, auth), IF Step 5. Findings: F-05, F-06.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Runtime role is created by infra bootstrap (non-superuser, non-owner). Fail loudly if missing.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pontera_app_role') THEN
    CREATE ROLE pontera_app_role NOLOGIN;
  END IF;
END $$;

-- ---------------------------------------------------------------- identity
CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_blind_index  text NOT NULL UNIQUE,          -- HMAC of E.164 phone; lookup without storing plaintext
  phone_enc          bytea NOT NULL,                -- AES-256-GCM application-layer encryption
  display_name_enc   bytea,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','locked')),
  pin_hash           text,                          -- scrypt; never the PIN
  pin_failed_count   int  NOT NULL DEFAULT 0,
  pin_locked_until   timestamptz,
  totp_secret_enc    bytea,
  totp_enrolled_at   timestamptz,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  disabled_at        timestamptz
);

CREATE TABLE role_assignments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id),
  role             text NOT NULL CHECK (role IN (
    'member','group_admin','enrolment_agent','agent_supervisor','physician','triage_nurse',
    'medical_director','pharmacy','laboratory','logistics','support_agent','claims_officer',
    'finance_officer','network_manager','operations_manager','compliance_dpo','executive',
    'system_admin','ai_service')),
  organisation_id  uuid,                            -- provider scoping: cross-org reads denied by default
  granted_by       uuid REFERENCES users(id),
  valid_from       timestamptz NOT NULL DEFAULT now(),
  valid_to         timestamptz,                     -- time-boxed privileged roles (SDS 6.2)
  revoked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX role_assignments_unique_active
  ON role_assignments (user_id, role, COALESCE(organisation_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE revoked_at IS NULL;

CREATE TABLE devices (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id),
  fingerprint_hash    text NOT NULL,
  label               text,
  bound_at            timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz,
  UNIQUE (user_id, fingerprint_hash)
);

CREATE TABLE sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id),
  token_hash      text NOT NULL UNIQUE,             -- sha256 of opaque bearer token
  device_id       uuid REFERENCES devices(id),
  active_role     text,                             -- explicit context switch for multi-role users
  assurance       text[] NOT NULL DEFAULT '{}',     -- otp, pin, mfa, device
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  idle_timeout_s  int NOT NULL DEFAULT 1800,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE otp_challenges (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_blind_index   text NOT NULL,
  code_hash           text NOT NULL,
  attempts            int NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  consumed_at         timestamptz
);
CREATE INDEX otp_phone_created_idx ON otp_challenges(phone_blind_index, created_at DESC);

-- ---------------------------------------------------------------- audit (SDS 12.1, F-06)
-- seq is assigned INSIDE the append lock (see trigger) so sequence order always equals chain order.
CREATE SEQUENCE audit_events_seq;
CREATE TABLE audit_events (
  seq             bigint PRIMARY KEY,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  occurred_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_user_id   uuid,
  actor_role      text,
  action          text NOT NULL,
  resource_type   text,
  resource_id     text,
  outcome         text NOT NULL CHECK (outcome IN ('success','denied','error')),
  correlation_id  text,
  retention_class text NOT NULL DEFAULT 'standard' CHECK (retention_class IN ('standard','clinical_access')),
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- must never contain PHI (enforced by caller + tests)
  prev_hash       text NOT NULL,
  hash            text NOT NULL
);

-- Hash is computed in the database so tamper evidence does not depend on application code.
CREATE OR REPLACE FUNCTION audit_events_chain() RETURNS trigger AS $$
DECLARE last_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(7701);               -- serialise appends so the chain is linear
  NEW.seq := nextval('audit_events_seq');            -- taken under the lock: seq order == chain order
  SELECT hash INTO last_hash FROM audit_events ORDER BY seq DESC LIMIT 1;
  NEW.prev_hash := COALESCE(last_hash, repeat('0', 64));
  NEW.hash := encode(digest(
    NEW.prev_hash || '|' || NEW.id::text || '|' || to_char(NEW.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '|' ||
    COALESCE(NEW.actor_user_id::text,'') || '|' || COALESCE(NEW.actor_role,'') || '|' || NEW.action || '|' ||
    COALESCE(NEW.resource_type,'') || '|' || COALESCE(NEW.resource_id,'') || '|' || NEW.outcome || '|' ||
    COALESCE(NEW.correlation_id,'') || '|' || NEW.retention_class || '|' || NEW.metadata::text,
    'sha256'), 'hex');
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_events_chain_trg BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_chain();

CREATE OR REPLACE FUNCTION audit_events_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_events is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_immutable();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_immutable();

-- Returns NULL if the chain is intact, otherwise the first broken seq.
CREATE OR REPLACE FUNCTION audit_verify_chain() RETURNS bigint AS $$
DECLARE r record; expected_prev text := repeat('0', 64); calc text;
BEGIN
  FOR r IN SELECT * FROM audit_events ORDER BY seq LOOP
    calc := encode(digest(
      expected_prev || '|' || r.id::text || '|' || to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '|' ||
      COALESCE(r.actor_user_id::text,'') || '|' || COALESCE(r.actor_role,'') || '|' || r.action || '|' ||
      COALESCE(r.resource_type,'') || '|' || COALESCE(r.resource_id,'') || '|' || r.outcome || '|' ||
      COALESCE(r.correlation_id,'') || '|' || r.retention_class || '|' || r.metadata::text,
      'sha256'), 'hex');
    IF r.prev_hash <> expected_prev OR r.hash <> calc THEN RETURN r.seq; END IF;
    expected_prev := r.hash;
  END LOOP;
  RETURN NULL;
END $$ LANGUAGE plpgsql STABLE;

-- ---------------------------------------------------------------- outbox, flags, break-glass
CREATE TABLE outbox_events (
  id            bigserial PRIMARY KEY,
  topic         text NOT NULL,
  payload       jsonb NOT NULL,                     -- no PHI
  created_at    timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);
CREATE INDEX outbox_unprocessed_idx ON outbox_events(id) WHERE processed_at IS NULL;

CREATE TABLE feature_flags (
  key         text PRIMARY KEY,
  enabled     boolean NOT NULL,
  description text,
  updated_by  uuid REFERENCES users(id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  reason      text
);
-- AI is OFF by default. It can only be used when ai.enabled = true AND ai.kill_switch = false.
INSERT INTO feature_flags(key, enabled, description) VALUES
  ('ai.enabled',      false, 'AI features available at all (requires Clinical and AI Safety Board stage approval)'),
  ('ai.kill_switch',  false, 'Instant AI off; falls back to rules-only intake and cached dashboards'),
  ('ai.intake',       false, 'AI-assisted intake (Stage A shadow first)'),
  ('ai.executive',    false, 'Claude executive intelligence over aggregate metric tools');

CREATE TABLE break_glass_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id   uuid NOT NULL REFERENCES users(id),
  resource_type   text NOT NULL,
  resource_id     text NOT NULL,
  reason          text NOT NULL CHECK (length(btrim(reason)) >= 10),
  created_at      timestamptz NOT NULL DEFAULT now(),
  review_due_at   timestamptz NOT NULL,
  reviewed_by     uuid REFERENCES users(id),
  reviewed_at     timestamptz,
  CHECK (reviewed_by IS NULL OR reviewed_by <> actor_user_id)   -- nobody reviews their own break-glass
);

-- ---------------------------------------------------------------- row level security (defence in depth)
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE devices FORCE ROW LEVEL SECURITY;
CREATE POLICY devices_owner_only ON devices
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);

-- ---------------------------------------------------------------- privileges (least privilege)
GRANT SELECT, INSERT, UPDATE ON users, role_assignments, sessions, otp_challenges, feature_flags TO pontera_app_role;
GRANT SELECT, INSERT, UPDATE ON devices TO pontera_app_role;
GRANT SELECT, INSERT, UPDATE ON break_glass_events TO pontera_app_role;
GRANT SELECT, INSERT, UPDATE ON outbox_events TO pontera_app_role;
GRANT SELECT, INSERT ON audit_events TO pontera_app_role;          -- no UPDATE / DELETE / TRUNCATE
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO pontera_app_role;  -- includes audit_events_seq
GRANT EXECUTE ON FUNCTION audit_verify_chain() TO pontera_app_role;
