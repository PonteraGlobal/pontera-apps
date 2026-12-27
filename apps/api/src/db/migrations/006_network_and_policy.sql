-- 006: pharmacy network (any licensed pharmacy can be onboarded under agreement) and the versioned dispensing policy
-- (controlled drugs allowed under stringent, changeable rules). Traceability: sponsor decisions 2026-11-25 (CR-006),
-- SDS 5 (Provider network), 6.2 (relationship checks), findings F-59..F-64.

-- ------------------------------------------------------------------ dispensing policy: versioned data, two approvers
CREATE TABLE dispensing_policy_versions (
  version      text PRIMARY KEY,
  document     jsonb NOT NULL,
  doc_status   text NOT NULL CHECK (doc_status IN ('placeholder','approved')),
  state        text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','retired')),
  change_reason text NOT NULL,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz
);
CREATE UNIQUE INDEX dispensing_policy_one_active ON dispensing_policy_versions ((true)) WHERE state = 'active';

CREATE FUNCTION dispensing_policy_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'policy versions are never deleted'; END IF;
  IF NEW.version <> OLD.version OR NEW.document <> OLD.document OR NEW.doc_status <> OLD.doc_status OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'a policy version is immutable; publish a new version instead';
  END IF;
  IF OLD.state = 'retired' AND NEW.state <> 'retired' THEN RAISE EXCEPTION 'a retired policy cannot return'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER dispensing_policy_immutable BEFORE UPDATE OR DELETE ON dispensing_policy_versions FOR EACH ROW EXECUTE FUNCTION dispensing_policy_guard();

CREATE TABLE dispensing_policy_approvals (
  version          text NOT NULL REFERENCES dispensing_policy_versions(version),
  approver_user_id uuid NOT NULL REFERENCES users(id),
  approver_role    text NOT NULL CHECK (approver_role IN ('medical_director','compliance_dpo')),
  approved_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version, approver_role),
  UNIQUE (version, approver_user_id)              -- one person can never supply both approvals
);

ALTER TABLE dispensing_policy_versions ENABLE ROW LEVEL SECURITY; ALTER TABLE dispensing_policy_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY dpv_read ON dispensing_policy_versions FOR SELECT USING (true);
CREATE POLICY dpv_draft_insert ON dispensing_policy_versions FOR INSERT
  WITH CHECK (state = 'draft' AND created_by = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['system_admin']));
GRANT SELECT, INSERT ON dispensing_policy_versions TO pontera_app_role;
GRANT SELECT ON dispensing_policy_approvals TO pontera_app_role;

-- Approval: the caller must hold the named role now, must not be the author, and the draft must still be a draft.
CREATE OR REPLACE FUNCTION approve_dispensing_policy(p_version text, p_as_role text) RETURNS void AS $$
DECLARE v_user uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; v_pv dispensing_policy_versions%ROWTYPE;
BEGIN
  IF v_user IS NULL OR p_as_role NOT IN ('medical_director','compliance_dpo') THEN RAISE EXCEPTION 'not permitted'; END IF;
  IF NOT app_user_has_role(ARRAY[p_as_role]) THEN RAISE EXCEPTION 'not permitted'; END IF;
  SELECT * INTO v_pv FROM dispensing_policy_versions WHERE version = p_version FOR UPDATE;
  IF NOT FOUND OR v_pv.state <> 'draft' THEN RAISE EXCEPTION 'policy version is not a draft'; END IF;
  IF v_pv.created_by = v_user THEN RAISE EXCEPTION 'the author cannot approve their own policy'; END IF;
  INSERT INTO dispensing_policy_approvals(version, approver_user_id, approver_role) VALUES (p_version, v_user, p_as_role);
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Activation needs BOTH approvals (medical director and compliance/DPO). The previous version is retired, not edited.
CREATE OR REPLACE FUNCTION activate_dispensing_policy(p_version text) RETURNS void AS $$
DECLARE v_pv dispensing_policy_versions%ROWTYPE;
BEGIN
  IF NOT app_user_has_role(ARRAY['system_admin']) THEN RAISE EXCEPTION 'not permitted'; END IF;
  SELECT * INTO v_pv FROM dispensing_policy_versions WHERE version = p_version FOR UPDATE;
  IF NOT FOUND OR v_pv.state <> 'draft' THEN RAISE EXCEPTION 'policy version is not a draft'; END IF;
  IF (SELECT count(DISTINCT approver_role) FROM dispensing_policy_approvals WHERE version = p_version) < 2 THEN
    RAISE EXCEPTION 'both the medical director and compliance approvals are required';
  END IF;
  UPDATE dispensing_policy_versions SET state = 'retired' WHERE state = 'active';
  UPDATE dispensing_policy_versions SET state = 'active', activated_at = now() WHERE version = p_version;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION approve_dispensing_policy(text,text), activate_dispensing_policy(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION approve_dispensing_policy(text,text), activate_dispensing_policy(text) TO pontera_app_role;

-- The shipped starting point. It is a PLACEHOLDER: doc_status says so and production refuses to use it.
INSERT INTO dispensing_policy_versions(version, document, doc_status, state, change_reason, activated_at)
VALUES ('placeholder-v0', $policy${
  "version": "placeholder-v0",
  "status": "placeholder",
  "source": "Engineering placeholder, 2026-11-25, from the sponsor direction that controlled drugs are allowed under stringent rules that can change. Class names, limits and conditions are NOT legal advice and NOT approved by the Medical Director, a pharmacist-in-charge or counsel. Mapping of actual drugs to classes is not built.",
  "classes": {
    "non_controlled": {
      "controlled": false,
      "allowed": true,
      "prescriberRoles": [
        "physician"
      ],
      "maxDaysSupply": 90,
      "refillsAllowed": 3,
      "validityDays": 30,
      "minPatientAge": 0,
      "pharmacistVerification": true,
      "pharmacyAuthorisationRequired": false,
      "secondApproval": false,
      "delivery": {
        "allowed": true,
        "idCheckAtHandover": false,
        "signatureRequired": true,
        "recipientMustBePatient": false
      }
    },
    "controlled_tier_1": {
      "controlled": true,
      "allowed": true,
      "prescriberRoles": [
        "physician"
      ],
      "maxDaysSupply": 14,
      "refillsAllowed": 0,
      "validityDays": 7,
      "minPatientAge": 18,
      "pharmacistVerification": true,
      "pharmacyAuthorisationRequired": true,
      "secondApproval": false,
      "delivery": {
        "allowed": true,
        "idCheckAtHandover": true,
        "signatureRequired": true,
        "recipientMustBePatient": true
      }
    },
    "controlled_tier_2": {
      "controlled": true,
      "allowed": true,
      "prescriberRoles": [
        "physician"
      ],
      "maxDaysSupply": 7,
      "refillsAllowed": 0,
      "validityDays": 3,
      "minPatientAge": 18,
      "pharmacistVerification": true,
      "pharmacyAuthorisationRequired": true,
      "secondApproval": true,
      "delivery": {
        "allowed": false,
        "idCheckAtHandover": true,
        "signatureRequired": true,
        "recipientMustBePatient": true
      }
    }
  }
}$policy$::jsonb, 'placeholder', 'active', 'Initial placeholder; replace after Medical Director, pharmacist and legal review', now());

-- ------------------------------------------------------------------ pharmacy network
CREATE TABLE pharmacies (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                        text NOT NULL,
  licence_no                  text NOT NULL UNIQUE,
  licence_expires_on          date NOT NULL,
  address_text                text NOT NULL,
  state                       text NOT NULL,
  lat                         double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon                         double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  hours                       jsonb,                           -- null = 24 hours; else {"0":[480,1080],"1":null,...} minutes, Lagos time
  accepts_after_hours         boolean NOT NULL DEFAULT false,
  status                      text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','under_review','agreement_pending','active','suspended','rejected')),
  status_reason               text,
  credentials_verified_by     uuid REFERENCES users(id),
  credentials_verified_at     timestamptz,
  controlled_authorised_until date,
  controlled_authorisation_ref text,
  created_by                  uuid REFERENCES users(id),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pharmacies_active_idx ON pharmacies(status) WHERE status = 'active';

CREATE TABLE pharmacy_agreements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pharmacy_id   uuid NOT NULL REFERENCES pharmacies(id),
  terms_version text NOT NULL,
  signed_by_name text NOT NULL,
  signed_on     date NOT NULL,
  valid_until   date NOT NULL CHECK (valid_until > signed_on),
  evidence_ref  text NOT NULL,                       -- reference to the signed document held elsewhere
  recorded_by   uuid NOT NULL REFERENCES users(id),
  recorded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pharmacy_agreements_idx ON pharmacy_agreements(pharmacy_id, valid_until DESC);

CREATE TABLE preferred_pharmacies (
  member_user_id uuid PRIMARY KEY REFERENCES users(id),
  pharmacy_id    uuid NOT NULL REFERENCES pharmacies(id),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- A pharmacy can only be 'active' if its credentials were verified and it holds a current agreement. Enforced here,
-- so no application bug or manual edit can switch on an unverified pharmacy.
CREATE FUNCTION pharmacy_activation_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status <> 'active') THEN
    IF NEW.credentials_verified_at IS NULL THEN RAISE EXCEPTION 'credentials must be verified before activation'; END IF;
    IF NEW.licence_expires_on < (now() AT TIME ZONE 'Africa/Lagos')::date THEN RAISE EXCEPTION 'licence has expired'; END IF;
    IF NOT EXISTS (SELECT 1 FROM pharmacy_agreements a WHERE a.pharmacy_id = NEW.id AND a.valid_until >= (now() AT TIME ZONE 'Africa/Lagos')::date) THEN
      RAISE EXCEPTION 'a current agreement is required before activation';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER pharmacy_activation BEFORE INSERT OR UPDATE ON pharmacies FOR EACH ROW EXECUTE FUNCTION pharmacy_activation_guard();

ALTER TABLE pharmacies ENABLE ROW LEVEL SECURITY;           ALTER TABLE pharmacies FORCE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_agreements ENABLE ROW LEVEL SECURITY;  ALTER TABLE pharmacy_agreements FORCE ROW LEVEL SECURITY;
ALTER TABLE preferred_pharmacies ENABLE ROW LEVEL SECURITY; ALTER TABLE preferred_pharmacies FORCE ROW LEVEL SECURITY;

-- Everyone signed in may see ACTIVE pharmacies (to pick one); only network staff see the rest and may change anything.
CREATE POLICY ph_read ON pharmacies FOR SELECT USING (status = 'active' OR app_user_has_role(ARRAY['network_manager','operations_manager']));
CREATE POLICY ph_insert ON pharmacies FOR INSERT WITH CHECK (app_user_has_role(ARRAY['network_manager']));
CREATE POLICY ph_update ON pharmacies FOR UPDATE USING (app_user_has_role(ARRAY['network_manager'])) WITH CHECK (app_user_has_role(ARRAY['network_manager']));
CREATE POLICY pha_read ON pharmacy_agreements FOR SELECT USING (app_user_has_role(ARRAY['network_manager','operations_manager']));
CREATE POLICY pha_insert ON pharmacy_agreements FOR INSERT WITH CHECK (app_user_has_role(ARRAY['network_manager']) AND recorded_by = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY pref_own ON preferred_pharmacies USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON pharmacies TO pontera_app_role;
GRANT SELECT, INSERT ON pharmacy_agreements TO pontera_app_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON preferred_pharmacies TO pontera_app_role;

-- Routing needs only the END DATE of the latest agreement. Members cannot read agreements, so this returns just that date.
CREATE OR REPLACE FUNCTION pharmacy_agreement_until(p_id uuid) RETURNS date AS $$
  SELECT max(valid_until) FROM pharmacy_agreements WHERE pharmacy_id = p_id
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION pharmacy_agreement_until(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pharmacy_agreement_until(uuid) TO pontera_app_role;
