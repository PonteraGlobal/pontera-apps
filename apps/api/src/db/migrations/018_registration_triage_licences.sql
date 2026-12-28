-- 018: first-time registration, address after prescription, flexible contributions, triage queue, practising licences.
-- Every number and list here is a benchmarked PLACEHOLDER (see docs/policy-defaults.md and findings F-96 to F-101).

-- ------------------------------------------------------------------ registration details and contribution preference
ALTER TABLE member_profiles
  ADD COLUMN full_name_enc bytea,                                         -- encrypted; never logged
  ADD COLUMN sex text CHECK (sex IN ('female','male','other','prefer_not_to_say')),
  ADD COLUMN home_state text,
  ADD COLUMN home_town text,
  ADD COLUMN occupation text,
  ADD COLUMN association text,
  ADD COLUMN contribution_interval text CHECK (contribution_interval IN ('daily','weekly','monthly')),
  ADD COLUMN contribution_amount_kobo bigint CHECK (contribution_amount_kobo > 0),
  ADD COLUMN registered_at timestamptz;

-- ------------------------------------------------------------------ a prescription can wait for the patient's address
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'prescriptions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%awaiting_second_approval%' LOOP
    EXECUTE format('ALTER TABLE prescriptions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE prescriptions ADD CONSTRAINT prescriptions_status_check CHECK (status IN
  ('awaiting_address','awaiting_second_approval','unrouted','routed','verified','dispensed','collected','delivered','delivery_failed','cancelled','expired'));

-- The patient gives their address AFTER the doctor has prescribed. Only the patient's own waiting prescription can change, and only
-- these columns, and only into a routed/unrouted state (the API picks the nearest pharmacy and passes the answer in).
CREATE FUNCTION rx_member_address(p_rx uuid, p_enc bytea, p_status text, p_pharmacy uuid, p_reason text) RETURNS boolean AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL OR p_status NOT IN ('routed','unrouted') THEN RETURN false; END IF;
  UPDATE prescriptions SET delivery_enc = p_enc, status = p_status, pharmacy_id = p_pharmacy, route_reason = p_reason
   WHERE id = p_rx AND member_user_id = me AND status = 'awaiting_address';
  RETURN FOUND;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION rx_member_address(uuid, bytea, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rx_member_address(uuid, bytea, text, uuid, text) TO pontera_app_role;

-- ------------------------------------------------------------------ flexible contributions
ALTER TABLE payment_intents ADD COLUMN cover_days int CHECK (cover_days > 0);   -- null = the plan's own period

CREATE OR REPLACE FUNCTION settle_payment(
  p_provider text, p_event_key text, p_event_type text, p_reference text,
  p_amount_kobo bigint, p_currency text, p_payload_sha256 text, p_grace jsonb, p_today date)
RETURNS TABLE(outcome text, intent_id uuid, member_user_id uuid, paid_through date) AS $$
DECLARE
  v_pi payment_intents%ROWTYPE;
  v_period int;
  v_rules text;
  v_pol policies%ROWTYPE;
  v_new_through date;
  v_outcome text;
  v_grace int;
BEGIN
  INSERT INTO provider_events(provider, event_key, event_type, reference, payload_sha256, outcome)
  VALUES (p_provider, p_event_key, p_event_type, p_reference, p_payload_sha256, 'received')
  ON CONFLICT (provider, event_key) DO NOTHING;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'duplicate_event'::text, NULL::uuid, NULL::uuid, NULL::date; RETURN;
  END IF;

  SELECT * INTO v_pi FROM payment_intents WHERE reference = p_reference FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE provider_events SET outcome = 'unknown_reference' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'unknown_reference'::text, NULL::uuid, NULL::uuid, NULL::date; RETURN;
  END IF;

  IF v_pi.status <> 'initiated' THEN
    UPDATE provider_events SET outcome = 'already_settled' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'already_settled'::text, v_pi.id, v_pi.member_user_id, NULL::date; RETURN;
  END IF;

  IF v_pi.amount_kobo <> p_amount_kobo OR v_pi.currency <> p_currency THEN
    UPDATE payment_intents SET status = 'amount_mismatch', settled_at = now() WHERE id = v_pi.id;
    UPDATE provider_events SET outcome = 'amount_mismatch' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'amount_mismatch'::text, v_pi.id, v_pi.member_user_id, NULL::date; RETURN;
  END IF;

  SELECT period_days, rules_version INTO v_period, v_rules FROM plans WHERE code = v_pi.plan_code;
  v_period := COALESCE(v_pi.cover_days, v_period);          -- flexible contribution: the days this payment bought
  v_grace := (p_grace ->> v_rules)::int;
  IF v_grace IS NULL THEN RAISE EXCEPTION 'no grace period supplied for rules version %', v_rules; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_pi.member_user_id::text, 0));
  SELECT * INTO v_pol FROM policies WHERE policies.member_user_id = v_pi.member_user_id FOR UPDATE;

  INSERT INTO ledger_entries(member_user_id, payment_intent_id, entry_type, amount_kobo, currency)
  VALUES (v_pi.member_user_id, v_pi.id, 'contribution', p_amount_kobo, p_currency);

  IF v_pol.id IS NULL THEN
    v_new_through := p_today + v_period;
    INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through)
    VALUES (v_pi.member_user_id, v_rules, p_today, v_new_through);
    v_outcome := 'cover_started';
  ELSIF p_today <= v_pol.paid_through + v_grace THEN
    v_new_through := v_pol.paid_through + v_period;
    UPDATE policies SET paid_through = v_new_through WHERE id = v_pol.id;
    v_outcome := 'cover_extended';
  ELSE
    UPDATE payment_intents SET status = 'held_for_review', settled_at = now() WHERE id = v_pi.id;
    UPDATE provider_events SET outcome = 'held_for_review' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'held_for_review'::text, v_pi.id, v_pi.member_user_id, v_pol.paid_through; RETURN;
  END IF;

  UPDATE payment_intents SET status = 'succeeded', settled_at = now() WHERE id = v_pi.id;
  UPDATE provider_events SET outcome = v_outcome WHERE provider = p_provider AND event_key = p_event_key;
  RETURN QUERY SELECT v_outcome, v_pi.id, v_pi.member_user_id, v_new_through;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ------------------------------------------------------------------ practising licences (doctors and nurses; renewed every year)
CREATE TABLE practitioner_licences (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id),
  role          text NOT NULL CHECK (role IN ('physician','triage_nurse')),
  body          text NOT NULL,                              -- issuing body, e.g. MDCN (doctors), NMCN (nurses)
  licence_no_enc bytea NOT NULL,                            -- encrypted; only the last four characters are ever shown
  issued_on     date NOT NULL,
  expires_on    date NOT NULL,
  evidence_ref  text,                                       -- where the scan / certificate is kept (reference only)
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','rejected','revoked')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_on > issued_on AND expires_on <= issued_on + 400),
  CHECK (decided_by IS NULL OR decided_by <> user_id)       -- nobody verifies their own licence
);
CREATE INDEX practitioner_licences_user_idx ON practitioner_licences(user_id, expires_on DESC);
ALTER TABLE practitioner_licences ENABLE ROW LEVEL SECURITY; ALTER TABLE practitioner_licences FORCE ROW LEVEL SECURITY;
CREATE POLICY lic_own_read ON practitioner_licences FOR SELECT USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT ON practitioner_licences TO pontera_app_role;   -- writes only through the functions below

CREATE FUNCTION licence_today() RETURNS date AS $$ SELECT (now() AT TIME ZONE 'Africa/Lagos')::date $$ LANGUAGE sql STABLE;

-- Is this person allowed to practise right now: a verified licence for the role, in date.
CREATE FUNCTION licence_ok(p_user uuid, p_role text) RETURNS boolean AS $$
  SELECT EXISTS (SELECT 1 FROM practitioner_licences l WHERE l.user_id = p_user AND l.role = p_role AND l.status = 'verified'
                 AND l.issued_on <= licence_today() AND l.expires_on >= licence_today())
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE FUNCTION licence_submit(p_role text, p_body text, p_no_enc bytea, p_issued date, p_expires date, p_evidence text) RETURNS uuid AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; v uuid;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY[p_role]) OR p_role NOT IN ('physician','triage_nurse') THEN RETURN NULL; END IF;
  IF p_expires < licence_today() THEN RETURN NULL; END IF;                                    -- an expired licence cannot be submitted
  INSERT INTO practitioner_licences(user_id, role, body, licence_no_enc, issued_on, expires_on, evidence_ref)
  VALUES (me, p_role, p_body, p_no_enc, p_issued, p_expires, p_evidence) RETURNING id INTO v;
  RETURN v;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE FUNCTION licence_decide(p_id uuid, p_decision text, p_note text) RETURNS text AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; l practitioner_licences%ROWTYPE;
BEGIN
  IF NOT app_user_has_role(ARRAY['medical_director']) THEN RETURN 'denied'; END IF;
  IF p_decision NOT IN ('verified','rejected','revoked') THEN RETURN 'invalid_decision'; END IF;
  SELECT * INTO l FROM practitioner_licences WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF l.user_id = me THEN RETURN 'denied'; END IF;
  IF p_decision IN ('rejected','revoked') AND length(btrim(coalesce(p_note, ''))) < 5 THEN RETURN 'note_too_short'; END IF;
  IF p_decision = 'verified' AND l.status <> 'pending' THEN RETURN 'invalid_state'; END IF;
  IF p_decision = 'rejected' AND l.status <> 'pending' THEN RETURN 'invalid_state'; END IF;
  IF p_decision = 'revoked' AND l.status <> 'verified' THEN RETURN 'invalid_state'; END IF;
  UPDATE practitioner_licences SET status = p_decision, decided_by = me, decided_at = now(), decision_note = nullif(btrim(coalesce(p_note, '')), '') WHERE id = p_id;
  RETURN p_decision;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The Medical Director's list: who, role, number (encrypted), dates, state. Phone is encrypted too; the API masks both.
CREATE FUNCTION licence_list() RETURNS TABLE(id uuid, user_id uuid, role text, body text, licence_no_enc bytea, issued_on date, expires_on date, status text, evidence_ref text, created_at timestamptz, phone_enc bytea) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT l.id, l.user_id, l.role, l.body, l.licence_no_enc, l.issued_on, l.expires_on, l.status, l.evidence_ref, l.created_at, u.phone_enc
    FROM practitioner_licences l JOIN users u ON u.id = l.user_id
    WHERE l.status IN ('pending','verified') ORDER BY (l.status = 'pending') DESC, l.expires_on ASC LIMIT 200;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION licence_ok(uuid, text), licence_submit(text, text, bytea, date, date, text), licence_decide(uuid, text, text), licence_list() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION licence_ok(uuid, text), licence_submit(text, text, bytea, date, date, text), licence_decide(uuid, text, text), licence_list(), licence_today() TO pontera_app_role;

-- ------------------------------------------------------------------ triage: a nurse sorts patients and sends them to a doctor
CREATE TABLE triage_decisions (
  intake_id     uuid PRIMARY KEY REFERENCES intakes(id),
  priority      text NOT NULL CHECK (priority IN ('emergency','urgent','routine')),
  assigned_physician_id uuid REFERENCES users(id),          -- null = whichever doctor is free first
  note_enc      bytea,                                      -- the nurse's note to the doctor; encrypted
  triaged_by    uuid NOT NULL REFERENCES users(id),
  triaged_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE triage_decisions ENABLE ROW LEVEL SECURITY; ALTER TABLE triage_decisions FORCE ROW LEVEL SECURITY;
-- no runtime policies: everything goes through the functions below

-- How long a request stays in the queue before it is treated as stale (PLACEHOLDER; the member can send a new one).
CREATE FUNCTION queue_window() RETURNS interval AS $$ SELECT interval '48 hours' $$ LANGUAGE sql IMMUTABLE;
CREATE FUNCTION priority_rank(p text) RETURNS int AS $$ SELECT CASE p WHEN 'emergency' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END $$ LANGUAGE sql IMMUTABLE;

CREATE FUNCTION triage_nurse_on_duty() RETURNS boolean AS $$
  SELECT EXISTS (SELECT 1 FROM duty_shifts s WHERE s.role = 'triage_nurse' AND s.starts_at <= now() AND s.ends_at > now() AND s.ended_early_at IS NULL)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The open queue with its effective priority. An untriaged intake with a red flag is shown as an emergency until a nurse decides.
CREATE VIEW open_queue AS
  SELECT i.id, i.created_at, i.red_flag_rule_ids,
         COALESCE(t.priority, CASE WHEN cardinality(i.red_flag_rule_ids) > 0 THEN 'emergency' ELSE 'routine' END) AS priority,
         (t.intake_id IS NOT NULL) AS triaged, t.assigned_physician_id, t.triaged_at, (t.note_enc IS NOT NULL) AS has_note,
         i.member_user_id
    FROM intakes i LEFT JOIN triage_decisions t ON t.intake_id = i.id
   WHERE i.created_at > now() - queue_window()
     AND NOT EXISTS (SELECT 1 FROM consultations c WHERE c.intake_id = i.id);
REVOKE ALL ON open_queue FROM PUBLIC;

-- Nurse's board: everything open, emergencies first, then urgent, then oldest first.
CREATE FUNCTION triage_board(p_limit int DEFAULT 100) RETURNS TABLE(id uuid, created_at timestamptz, red_flag_rule_ids text[], priority text, triaged boolean, assigned_physician_id uuid, has_note boolean) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['triage_nurse','medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT q.id, q.created_at, q.red_flag_rule_ids, q.priority, q.triaged, q.assigned_physician_id, q.has_note FROM open_queue q
    ORDER BY priority_rank(q.priority), q.created_at LIMIT LEAST(GREATEST(p_limit, 1), 200);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- Doctors currently on duty, and how many consultations each has open. For the nurse to choose from.
CREATE FUNCTION triage_doctors() RETURNS TABLE(user_id uuid, phone_enc bytea, until timestamptz, open_consultations bigint, licensed boolean) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['triage_nurse','medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT s.user_id, u.phone_enc, max(s.ends_at), (SELECT count(*) FROM consultations c WHERE c.physician_user_id = s.user_id AND c.status = 'in_progress'), licence_ok(s.user_id, 'physician')
    FROM duty_shifts s JOIN users u ON u.id = s.user_id
   WHERE s.role = 'physician' AND s.starts_at <= now() AND s.ends_at > now() AND s.ended_early_at IS NULL GROUP BY s.user_id, u.phone_enc;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

CREATE FUNCTION triage_set(p_intake uuid, p_priority text, p_physician uuid, p_note_enc bytea) RETURNS text AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF NOT app_user_has_role(ARRAY['triage_nurse']) THEN RETURN 'denied'; END IF;
  IF NOT licence_ok(me, 'triage_nurse') THEN RETURN 'licence_required'; END IF;
  IF p_priority NOT IN ('emergency','urgent','routine') THEN RETURN 'invalid_priority'; END IF;
  IF NOT EXISTS (SELECT 1 FROM open_queue WHERE id = p_intake) THEN RETURN 'not_found'; END IF;
  IF p_physician IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM duty_shifts s WHERE s.user_id = p_physician AND s.role = 'physician' AND s.starts_at <= now() AND s.ends_at > now() AND s.ended_early_at IS NULL)
    THEN RETURN 'doctor_not_on_duty'; END IF;
  IF p_physician IS NOT NULL AND NOT licence_ok(p_physician, 'physician') THEN RETURN 'doctor_not_licensed'; END IF;
  INSERT INTO triage_decisions(intake_id, priority, assigned_physician_id, note_enc, triaged_by)
  VALUES (p_intake, p_priority, p_physician, p_note_enc, me)
  ON CONFLICT (intake_id) DO UPDATE SET priority = EXCLUDED.priority, assigned_physician_id = EXCLUDED.assigned_physician_id,
    note_enc = EXCLUDED.note_enc, triaged_by = EXCLUDED.triaged_by, triaged_at = now();
  RETURN 'triaged';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A doctor can open the nurse's note only for a patient who was sent to them (or to anyone) and is still open.
CREATE FUNCTION triage_note_for(p_intake uuid) RETURNS bytea AS $$
  SELECT t.note_enc FROM triage_decisions t
   WHERE t.intake_id = p_intake AND app_user_has_role(ARRAY['physician','medical_director'])
     AND (t.assigned_physician_id IS NULL OR t.assigned_physician_id = NULLIF(current_setting('app.user_id', true), '')::uuid OR app_user_has_role(ARRAY['medical_director']))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The doctor's waiting list: patients the nurse has sent to this doctor or to "any doctor"; emergencies first. If no nurse is on duty,
-- doctors see untriaged patients too, so nobody waits because the triage desk is empty.
DROP FUNCTION IF EXISTS waiting_intakes(int);
CREATE FUNCTION waiting_intakes(p_limit int DEFAULT 50)
RETURNS TABLE(id uuid, status text, created_at timestamptz, red_flag_rule_ids text[], priority text, triaged boolean, has_note boolean) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; md boolean;
BEGIN
  IF NOT app_user_has_role(ARRAY['physician','medical_director']) THEN RETURN; END IF;
  md := app_user_has_role(ARRAY['medical_director']);
  RETURN QUERY SELECT q.id, i.status, q.created_at, q.red_flag_rule_ids, q.priority, q.triaged, q.has_note
    FROM open_queue q JOIN intakes i ON i.id = q.id
   WHERE md OR (q.triaged AND (q.assigned_physician_id IS NULL OR q.assigned_physician_id = me)) OR (NOT q.triaged AND NOT triage_nurse_on_duty())
   ORDER BY priority_rank(q.priority), q.created_at LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- What the patient sees: their place in line and how many doctors are on duty. Counts only; never anybody else's details.
CREATE FUNCTION my_queue_status() RETURNS TABLE(state text, intake_id uuid, priority text, triaged boolean, ahead bigint, doctors_on_duty bigint) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; mine record; n bigint;
BEGIN
  IF me IS NULL THEN RETURN; END IF;
  SELECT c.intake_id AS iid INTO mine FROM consultations c WHERE c.member_user_id = me AND c.status = 'in_progress' LIMIT 1;
  IF FOUND THEN RETURN QUERY SELECT 'with_doctor'::text, mine.iid, NULL::text, true, 0::bigint, 0::bigint; RETURN; END IF;
  SELECT q.id, q.created_at, q.priority, q.triaged INTO mine FROM open_queue q WHERE q.member_user_id = me ORDER BY q.created_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT count(*) INTO n FROM open_queue q WHERE q.id <> mine.id
     AND (priority_rank(q.priority), q.created_at) < (priority_rank(mine.priority), mine.created_at);
  RETURN QUERY SELECT 'waiting'::text, mine.id, mine.priority, mine.triaged, n,
    (SELECT count(DISTINCT s.user_id) FROM duty_shifts s WHERE s.role = 'physician' AND s.starts_at <= now() AND s.ends_at > now() AND s.ended_early_at IS NULL);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION triage_nurse_on_duty(), triage_board(int), triage_doctors(), triage_set(uuid, text, uuid, bytea), triage_note_for(uuid), waiting_intakes(int), my_queue_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION triage_nurse_on_duty(), triage_board(int), triage_doctors(), triage_set(uuid, text, uuid, bytea), triage_note_for(uuid), waiting_intakes(int), my_queue_status() TO pontera_app_role;
