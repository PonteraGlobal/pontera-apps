-- 013: enrolment. Consent records, dependants, enrolment agents (apply, approve, capture) and groups.
-- Traceability: SDS 5 (Accounts, roles, groups, dependants, consent, identity evidence), 6.1, 12.2.
-- Every limit and list below is a PLACEHOLDER pending the Medical Director / legal / finance decisions (findings F-84..F-88).

-- ---------------------------------------------------------------- consent (append-only)
-- The current state of a purpose is its latest row. Withdrawal is a new row, never an update.
CREATE TABLE consent_records (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_user_id uuid NOT NULL REFERENCES users(id),       -- the member (for a dependant: the guardian)
  dependant_id    uuid,                                      -- set when the consent is for a dependant
  purpose         text NOT NULL CHECK (purpose IN ('care_delivery','share_with_cover_partner','contact_sms','contact_whatsapp','ai_processing','analytics','group_status_sharing')),
  granted         boolean NOT NULL,
  wording_version text NOT NULL,                             -- which wording the person saw or heard (placeholder text until legal approves)
  language        text NOT NULL DEFAULT 'en',
  method          text NOT NULL CHECK (method IN ('self','agent_signature','agent_voice','guardian')),
  captured_by     uuid REFERENCES users(id),
  proof_ref       text CHECK (proof_ref IS NULL OR length(proof_ref) <= 200),   -- reference to a signature/voice proof held elsewhere; never the proof itself
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (method NOT IN ('agent_signature','agent_voice') OR proof_ref IS NOT NULL)
);
CREATE INDEX consent_subject_idx ON consent_records(subject_user_id, purpose, created_at DESC);
ALTER TABLE consent_records ENABLE ROW LEVEL SECURITY; ALTER TABLE consent_records FORCE ROW LEVEL SECURITY;
CREATE POLICY consent_own_read ON consent_records FOR SELECT USING (subject_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY consent_own_insert ON consent_records FOR INSERT
  WITH CHECK (subject_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND method IN ('self','guardian') AND captured_by = subject_user_id);
GRANT SELECT, INSERT ON consent_records TO pontera_app_role;      -- no UPDATE or DELETE

-- ---------------------------------------------------------------- dependants (no login; managed by the guardian)
CREATE TABLE dependants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guardian_user_id  uuid NOT NULL REFERENCES users(id),
  full_name_enc     bytea NOT NULL,
  born_on_enc       bytea NOT NULL,                          -- date of birth, encrypted; age is worked out when read
  relationship      text NOT NULL CHECK (relationship IN ('spouse','child','parent','sibling','other')),
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  added_via         text NOT NULL DEFAULT 'self' CHECK (added_via IN ('self','agent')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  removed_at        timestamptz
);
CREATE INDEX dependants_guardian_idx ON dependants(guardian_user_id) WHERE status = 'active';
ALTER TABLE dependants ENABLE ROW LEVEL SECURITY; ALTER TABLE dependants FORCE ROW LEVEL SECURITY;
CREATE POLICY dep_guardian ON dependants USING (guardian_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (guardian_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT, INSERT ON dependants TO pontera_app_role;
GRANT UPDATE (status, removed_at) ON dependants TO pontera_app_role;   -- only removal; names and birth dates are never edited in place

-- ---------------------------------------------------------------- enrolment agents
CREATE TABLE agent_profiles (
  user_id      uuid PRIMARY KEY REFERENCES users(id),
  status       text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','active','rejected','suspended')),
  area         text NOT NULL CHECK (length(area) BETWEEN 2 AND 120),
  applied_at   timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid REFERENCES users(id),
  decided_at   timestamptz,
  decision_note text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  CHECK (decided_by IS NULL OR decided_by <> user_id)         -- nobody approves themselves
);
ALTER TABLE agent_profiles ENABLE ROW LEVEL SECURITY; ALTER TABLE agent_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_own ON agent_profiles FOR SELECT USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT ON agent_profiles TO pontera_app_role;           -- writes only through the functions below

CREATE TABLE enrolments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_user_id      uuid NOT NULL REFERENCES users(id),
  member_user_id     uuid NOT NULL REFERENCES users(id),
  client_ref         text NOT NULL CHECK (length(client_ref) BETWEEN 8 AND 80),   -- chosen on the agent's phone; makes a retry harmless
  evidence_type      text NOT NULL CHECK (evidence_type IN ('nin_slip','voters_card','drivers_licence','intl_passport','community_attestation','none')),
  evidence_ref_enc   bytea,                                   -- may hold an ID number, so encrypted
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_user_id, client_ref),
  UNIQUE (member_user_id)
);
CREATE INDEX enrolments_agent_idx ON enrolments(agent_user_id, created_at DESC);
ALTER TABLE enrolments ENABLE ROW LEVEL SECURITY; ALTER TABLE enrolments FORCE ROW LEVEL SECURITY;
CREATE POLICY enrol_own_batch ON enrolments FOR SELECT USING (agent_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT ON enrolments TO pontera_app_role;

-- Apply to become an agent. A member applies; a supervisor decides.
CREATE OR REPLACE FUNCTION agent_apply(p_area text) RETURNS text AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; cur text;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['member']) THEN RETURN 'denied'; END IF;
  SELECT status INTO cur FROM agent_profiles WHERE user_id = me;
  IF cur IS NOT NULL AND cur <> 'rejected' THEN RETURN 'already_' || cur; END IF;
  INSERT INTO agent_profiles(user_id, area) VALUES (me, p_area)
    ON CONFLICT (user_id) DO UPDATE SET status='applied', area=EXCLUDED.area, applied_at=now(), decided_by=NULL, decided_at=NULL, decision_note=NULL;
  RETURN 'applied';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Supervisor's queue: area and a masked phone only (the phone is decrypted and masked by the API).
CREATE OR REPLACE FUNCTION agent_applications(p_status text DEFAULT 'applied')
RETURNS TABLE(user_id uuid, status text, area text, applied_at timestamptz, phone_enc bytea) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['agent_supervisor']) THEN RETURN; END IF;
  RETURN QUERY SELECT a.user_id, a.status, a.area, a.applied_at, u.phone_enc FROM agent_profiles a JOIN users u ON u.id = a.user_id
    WHERE a.status = p_status ORDER BY a.applied_at LIMIT 100;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- Approve, reject or suspend. Approval grants the enrolment_agent role; suspension takes it away. Never one's own.
CREATE OR REPLACE FUNCTION agent_decide(p_user uuid, p_decision text, p_note text) RETURNS text AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; cur text;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['agent_supervisor']) THEN RETURN 'denied'; END IF;
  IF p_user = me THEN RETURN 'self_decision'; END IF;
  SELECT status INTO cur FROM agent_profiles WHERE user_id = p_user FOR UPDATE;
  IF cur IS NULL THEN RETURN 'not_found'; END IF;
  IF p_decision = 'approve' AND cur = 'applied' THEN
    UPDATE agent_profiles SET status='active', decided_by=me, decided_at=now(), decision_note=p_note WHERE user_id=p_user;
    INSERT INTO role_assignments(user_id, role, granted_by) VALUES (p_user, 'enrolment_agent', me) ON CONFLICT DO NOTHING;
    RETURN 'active';
  ELSIF p_decision = 'reject' AND cur = 'applied' THEN
    UPDATE agent_profiles SET status='rejected', decided_by=me, decided_at=now(), decision_note=p_note WHERE user_id=p_user;
    RETURN 'rejected';
  ELSIF p_decision = 'suspend' AND cur = 'active' THEN
    UPDATE agent_profiles SET status='suspended', decided_by=me, decided_at=now(), decision_note=p_note WHERE user_id=p_user;
    UPDATE role_assignments SET revoked_at = now() WHERE user_id = p_user AND role = 'enrolment_agent' AND revoked_at IS NULL;
    RETURN 'suspended';
  END IF;
  RETURN 'invalid_state';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Register a member on the agent's behalf. Idempotent per (agent, client_ref). A phone that already has an account is a
-- conflict (nothing is created or changed). Consent must carry proof. Dependants arrive base64-encrypted.
CREATE OR REPLACE FUNCTION enrol_member(
  p_client_ref text, p_phone_bi text, p_phone_enc bytea, p_name_enc bytea, p_evidence_type text, p_evidence_ref_enc bytea,
  p_purposes text[], p_method text, p_proof_ref text, p_wording text, p_language text, p_dependants jsonb)
RETURNS TABLE(outcome text, member_user_id uuid) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; st text; existing uuid; mid uuid; d jsonb; pur text;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['enrolment_agent']) THEN RETURN QUERY SELECT 'denied'::text, NULL::uuid; RETURN; END IF;
  SELECT status INTO st FROM agent_profiles WHERE user_id = me;
  IF st IS DISTINCT FROM 'active' THEN RETURN QUERY SELECT 'denied'::text, NULL::uuid; RETURN; END IF;
  SELECT e.member_user_id INTO existing FROM enrolments e WHERE e.agent_user_id = me AND e.client_ref = p_client_ref;
  IF existing IS NOT NULL THEN RETURN QUERY SELECT 'duplicate_ignored'::text, existing; RETURN; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE phone_blind_index = p_phone_bi) THEN RETURN QUERY SELECT 'conflict'::text, NULL::uuid; RETURN; END IF;
  INSERT INTO users(phone_blind_index, phone_enc, display_name_enc) VALUES (p_phone_bi, p_phone_enc, p_name_enc) RETURNING id INTO mid;
  INSERT INTO role_assignments(user_id, role, granted_by) VALUES (mid, 'member', me);
  INSERT INTO enrolments(agent_user_id, member_user_id, client_ref, evidence_type, evidence_ref_enc) VALUES (me, mid, p_client_ref, p_evidence_type, p_evidence_ref_enc);
  FOREACH pur IN ARRAY p_purposes LOOP
    INSERT INTO consent_records(subject_user_id, purpose, granted, wording_version, language, method, captured_by, proof_ref)
    VALUES (mid, pur, true, p_wording, p_language, p_method, me, p_proof_ref);
  END LOOP;
  FOR d IN SELECT * FROM jsonb_array_elements(COALESCE(p_dependants, '[]'::jsonb)) LOOP
    INSERT INTO dependants(id, guardian_user_id, full_name_enc, born_on_enc, relationship, added_via)    -- the id is bound into each ciphertext, so it is kept
    VALUES ((d->>'id')::uuid, mid, decode(d->>'name', 'base64'), decode(d->>'born', 'base64'), d->>'relationship', 'agent');
  END LOOP;
  RETURN QUERY SELECT 'accepted'::text, mid;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The agent's own batch, with the member's name and phone for masking by the API.
CREATE OR REPLACE FUNCTION agent_batch(p_limit int DEFAULT 50)
RETURNS TABLE(enrolment_id uuid, member_user_id uuid, created_at timestamptz, name_enc bytea, phone_enc bytea, signed_in boolean) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['enrolment_agent']) THEN RETURN; END IF;
  RETURN QUERY SELECT e.id, e.member_user_id, e.created_at, u.display_name_enc, u.phone_enc, (u.last_login_at IS NOT NULL)
    FROM enrolments e JOIN users u ON u.id = e.member_user_id WHERE e.agent_user_id = me
    ORDER BY e.created_at DESC LIMIT LEAST(GREATEST(p_limit, 1), 200);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- ---------------------------------------------------------------- groups
CREATE TABLE groups (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  admin_user_id  uuid NOT NULL REFERENCES users(id),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX groups_admin_idx ON groups(admin_user_id);
CREATE TABLE group_members (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id          uuid NOT NULL REFERENCES groups(id),
  invite_phone_bi   text NOT NULL,
  invite_phone_enc  bytea NOT NULL,
  label             text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),   -- chosen by the admin ("Ada, tailor")
  member_user_id    uuid REFERENCES users(id),                               -- set when the person accepts
  status            text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','declined','left','removed')),
  invited_at        timestamptz NOT NULL DEFAULT now(),
  decided_at        timestamptz
);
CREATE UNIQUE INDEX group_members_live ON group_members(group_id, invite_phone_bi) WHERE status IN ('invited','active');
CREATE INDEX group_members_phone_idx ON group_members(invite_phone_bi) WHERE status = 'invited';
ALTER TABLE groups ENABLE ROW LEVEL SECURITY; ALTER TABLE groups FORCE ROW LEVEL SECURITY;
ALTER TABLE group_members ENABLE ROW LEVEL SECURITY; ALTER TABLE group_members FORCE ROW LEVEL SECURITY;
CREATE POLICY groups_admin ON groups FOR SELECT USING (admin_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY gm_admin ON group_members FOR SELECT USING (EXISTS (SELECT 1 FROM groups g WHERE g.id = group_id AND g.admin_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid));
CREATE POLICY gm_self ON group_members FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT ON groups, group_members TO pontera_app_role;       -- writes only through the functions below

-- Any member can start a group (placeholder rule, F-86). Starting one gives them the group_admin role.
CREATE OR REPLACE FUNCTION group_create(p_name text) RETURNS uuid AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; gid uuid;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['member']) THEN RETURN NULL; END IF;
  IF (SELECT count(*) FROM groups WHERE admin_user_id = me AND status = 'active') >= 3 THEN RETURN NULL; END IF;   -- placeholder cap
  INSERT INTO groups(name, admin_user_id) VALUES (p_name, me) RETURNING id INTO gid;
  INSERT INTO role_assignments(user_id, role, granted_by) VALUES (me, 'group_admin', me) ON CONFLICT DO NOTHING;
  RETURN gid;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION group_invite(p_group uuid, p_phone_bi text, p_phone_enc bytea, p_label text) RETURNS text AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['group_admin']) THEN RETURN 'denied'; END IF;
  IF NOT EXISTS (SELECT 1 FROM groups WHERE id = p_group AND admin_user_id = me AND status = 'active') THEN RETURN 'not_found'; END IF;
  IF (SELECT count(*) FROM group_members WHERE group_id = p_group AND status IN ('invited','active')) >= 200 THEN RETURN 'group_full'; END IF;   -- placeholder cap
  IF EXISTS (SELECT 1 FROM users WHERE id = me AND phone_blind_index = p_phone_bi) THEN RETURN 'self'; END IF;
  BEGIN
    INSERT INTO group_members(group_id, invite_phone_bi, invite_phone_enc, label) VALUES (p_group, p_phone_bi, p_phone_enc, p_label);
  EXCEPTION WHEN unique_violation THEN RETURN 'already_invited'; END;
  RETURN 'invited';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION group_remove(p_membership uuid) RETURNS boolean AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; n int;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['group_admin']) THEN RETURN false; END IF;
  UPDATE group_members m SET status = 'removed', decided_at = now()
    WHERE m.id = p_membership AND m.status IN ('invited','active') AND EXISTS (SELECT 1 FROM groups g WHERE g.id = m.group_id AND g.admin_user_id = me);
  GET DIAGNOSTICS n = ROW_COUNT; RETURN n = 1;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- What the admin may see: the admin's own label, last-4 (masked by the API), status, and the two policy dates (payment status only).
-- Never names, clinical data, or anything a member did not agree to share.
CREATE OR REPLACE FUNCTION group_roster(p_group uuid)
RETURNS TABLE(membership_id uuid, label text, status text, invited_at timestamptz, phone_enc bytea, commencement_date date, paid_through date) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['group_admin']) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM groups WHERE id = p_group AND admin_user_id = me) THEN RETURN; END IF;
  RETURN QUERY SELECT m.id, m.label, m.status, m.invited_at, m.invite_phone_enc,
      CASE WHEN m.status = 'active' THEN p.commencement_date END, CASE WHEN m.status = 'active' THEN p.paid_through END
    FROM group_members m LEFT JOIN policies p ON p.member_user_id = m.member_user_id
    WHERE m.group_id = p_group AND m.status IN ('invited','active') ORDER BY m.invited_at LIMIT 500;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- The member's side: invitations addressed to their own phone, and groups they are in.
CREATE OR REPLACE FUNCTION my_group_invitations()
RETURNS TABLE(membership_id uuid, group_name text, status text, invited_at timestamptz) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT m.id, g.name, m.status, m.invited_at FROM group_members m JOIN groups g ON g.id = m.group_id
    WHERE g.status = 'active' AND ((m.status = 'invited' AND m.invite_phone_bi = (SELECT u.phone_blind_index FROM users u WHERE u.id = me))
       OR (m.status = 'active' AND m.member_user_id = me)) ORDER BY m.invited_at DESC;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- Accepting records the member's agreement to share cover and payment status with the group admin; leaving withdraws it.
CREATE OR REPLACE FUNCTION group_respond(p_membership uuid, p_accept boolean, p_wording text) RETURNS text AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; m group_members%ROWTYPE;
BEGIN
  IF me IS NULL THEN RETURN 'denied'; END IF;
  SELECT * INTO m FROM group_members WHERE id = p_membership FOR UPDATE;
  IF NOT FOUND OR m.status <> 'invited' OR m.invite_phone_bi IS DISTINCT FROM (SELECT phone_blind_index FROM users WHERE id = me) THEN RETURN 'not_found'; END IF;
  IF p_accept THEN
    UPDATE group_members SET status='active', member_user_id=me, decided_at=now() WHERE id = p_membership;
    INSERT INTO consent_records(subject_user_id, purpose, granted, wording_version, method, captured_by) VALUES (me, 'group_status_sharing', true, p_wording, 'self', me);
    RETURN 'active';
  END IF;
  UPDATE group_members SET status='declined', decided_at=now() WHERE id = p_membership;
  RETURN 'declined';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION group_leave(p_membership uuid, p_wording text) RETURNS boolean AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; n int;
BEGIN
  IF me IS NULL THEN RETURN false; END IF;
  UPDATE group_members SET status='left', decided_at=now() WHERE id = p_membership AND member_user_id = me AND status = 'active';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN INSERT INTO consent_records(subject_user_id, purpose, granted, wording_version, method, captured_by) VALUES (me, 'group_status_sharing', false, p_wording, 'self', me); END IF;
  RETURN n = 1;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['agent_apply(text)','agent_applications(text)','agent_decide(uuid,text,text)',
    'enrol_member(text,text,bytea,bytea,text,bytea,text[],text,text,text,text,jsonb)','agent_batch(int)','group_create(text)',
    'group_invite(uuid,text,bytea,text)','group_remove(uuid)','group_roster(uuid)','my_group_invitations()','group_respond(uuid,boolean,text)','group_leave(uuid,text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO pontera_app_role', f);
  END LOOP;
END $$;
