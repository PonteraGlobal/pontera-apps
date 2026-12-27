-- 002: member policies (cover state inputs) and rules-only intake with red-flag events.
-- Traceability: SDS 5 (Eligibility, Clinical workflow), 11.3 (deterministic screen), IF Step 6/7.
-- Cover is NOT granted here: paid_through is written only by the verified-payment path (not built; Paystack not live).

CREATE TABLE policies (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_user_id    uuid NOT NULL REFERENCES users(id),
  rules_version     text NOT NULL,                 -- which rule set decides eligibility for this policy
  commencement_date date NOT NULL,
  paid_through      date NOT NULL CHECK (paid_through >= commencement_date),
  reinstated_on     date,                          -- set only from an insurer-approved reinstatement
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX policies_one_per_member ON policies(member_user_id);

CREATE TABLE intakes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_user_id     uuid NOT NULL REFERENCES users(id),
  complaint_enc      bytea NOT NULL,               -- member's own words: encrypted at application layer, never logged
  status             text NOT NULL CHECK (status IN ('awaiting_clinician_review','red_flag_escalated','reviewed')),
  screen_rules_version text NOT NULL,
  screen_rules_status  text NOT NULL,
  red_flag_rule_ids  text[] NOT NULL DEFAULT '{}',
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX intakes_member_idx ON intakes(member_user_id, created_at DESC);

CREATE TABLE red_flag_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intake_id         uuid NOT NULL REFERENCES intakes(id),
  rule_ids          text[] NOT NULL,
  owner_queue       text NOT NULL DEFAULT 'on_duty_clinician',
  response_due_at   timestamptz NOT NULL,          -- an owner and a deadline (SDS 11.3)
  acknowledged_by   uuid REFERENCES users(id),
  acknowledged_at   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX red_flag_open_idx ON red_flag_events(response_due_at) WHERE acknowledged_at IS NULL;

-- Defence in depth: a member can only ever see their own rows. Clinician-queue policies are added with the
-- clinical module, together with their tests.
ALTER TABLE policies ENABLE ROW LEVEL SECURITY;  ALTER TABLE policies FORCE ROW LEVEL SECURITY;
ALTER TABLE intakes  ENABLE ROW LEVEL SECURITY;  ALTER TABLE intakes  FORCE ROW LEVEL SECURITY;
CREATE POLICY policies_own ON policies USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (false);                                -- the runtime role can never write policies
CREATE POLICY intakes_own ON intakes USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);

GRANT SELECT ON policies TO pontera_app_role;
GRANT SELECT, INSERT ON intakes TO pontera_app_role;
GRANT SELECT, INSERT ON red_flag_events TO pontera_app_role;
