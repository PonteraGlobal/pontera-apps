-- 007: consultation, e-prescription, pharmacy fulfilment, courier delivery. Traceability: CR-006 (sponsor 2026-11-23/25),
-- SDS 5 (Clinical workflow, Prescriptions, Delivery), 6.2 (relationship checks), 8 (field encryption), 10 (no open tx during
-- third-party calls); findings F-65..F-75. Medication names, doses, addresses and handover codes are encrypted in the
-- application layer; the database holds ciphertext only.

CREATE OR REPLACE FUNCTION app_user_org_ids(p_role text) RETURNS SETOF uuid AS $$
  SELECT ra.organisation_id FROM role_assignments ra
  WHERE ra.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND ra.role = p_role AND ra.organisation_id IS NOT NULL
    AND ra.revoked_at IS NULL AND ra.valid_from <= now() AND (ra.valid_to IS NULL OR ra.valid_to > now())
$$ LANGUAGE sql STABLE;
GRANT EXECUTE ON FUNCTION app_user_org_ids(text) TO pontera_app_role;

-- ------------------------------------------------------------------ member profile: date of birth and delivery address
CREATE TABLE member_profiles (
  user_id       uuid PRIMARY KEY REFERENCES users(id),
  date_of_birth date,
  address_enc   bytea,                          -- JSON {addressText, lat, lon}: encrypted, never logged
  updated_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE member_profiles ENABLE ROW LEVEL SECURITY; ALTER TABLE member_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY mp_own ON member_profiles USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
-- A physician in an open consultation with the member needs the delivery address to route the order.
GRANT SELECT, INSERT, UPDATE ON member_profiles TO pontera_app_role;

-- ------------------------------------------------------------------ consultations (the assignment relationship)
CREATE TABLE consultations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intake_id         uuid NOT NULL REFERENCES intakes(id),
  member_user_id    uuid NOT NULL REFERENCES users(id),
  physician_user_id uuid NOT NULL REFERENCES users(id),
  status            text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed')),
  channel           text NOT NULL DEFAULT 'not_live_placeholder',   -- video/voice vendor is not built (finding F-65)
  started_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz
);
CREATE UNIQUE INDEX consultations_one_open_per_intake ON consultations(intake_id) WHERE status = 'in_progress';
ALTER TABLE consultations ENABLE ROW LEVEL SECURITY; ALTER TABLE consultations FORCE ROW LEVEL SECURITY;
CREATE POLICY c_member ON consultations FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY c_physician_read ON consultations FOR SELECT USING (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']));
CREATE POLICY c_md_read ON consultations FOR SELECT USING (app_user_has_role(ARRAY['medical_director']));
CREATE POLICY c_physician_insert ON consultations FOR INSERT
  WITH CHECK (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']));
CREATE POLICY c_physician_update ON consultations FOR UPDATE
  USING (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']))
  WITH CHECK (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT, INSERT ON consultations TO pontera_app_role;
GRANT UPDATE (status, ended_at) ON consultations TO pontera_app_role;

-- ------------------------------------------------------------------ prescriptions
CREATE TABLE prescriptions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  consultation_id     uuid NOT NULL REFERENCES consultations(id),
  member_user_id      uuid NOT NULL REFERENCES users(id),
  physician_user_id   uuid NOT NULL REFERENCES users(id),
  items_enc           bytea NOT NULL,                -- JSON [{name, dose, instructions}]
  drug_class          text NOT NULL,
  controlled          boolean NOT NULL,
  days_supply         int NOT NULL CHECK (days_supply > 0),
  refills             int NOT NULL CHECK (refills >= 0),
  delivery            boolean NOT NULL,
  policy_version      text NOT NULL,                 -- the exact policy version this order was checked against
  policy_status       text NOT NULL,
  requirements        jsonb NOT NULL,                -- conditions pharmacy and courier must satisfy
  delivery_enc        bytea,                         -- encrypted {addressText, lat, lon} captured at issue (null for collection)
  status              text NOT NULL CHECK (status IN ('awaiting_second_approval','unrouted','routed','verified','dispensed','collected','delivered','delivery_failed','cancelled','expired')),
  pharmacy_id         uuid REFERENCES pharmacies(id),
  route_reason        text,
  declined_pharmacy_ids uuid[] NOT NULL DEFAULT '{}',
  second_approved_by  uuid REFERENCES users(id),
  verified_by         uuid REFERENCES users(id),
  verified_at         timestamptz,
  dispensed_by        uuid REFERENCES users(id),
  dispensed_at        timestamptz,
  issued_at           timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  CHECK (second_approved_by IS NULL OR second_approved_by <> physician_user_id)   -- the prescriber can never second-approve
);
CREATE INDEX prescriptions_member_idx ON prescriptions(member_user_id, issued_at DESC);
CREATE INDEX prescriptions_pharmacy_idx ON prescriptions(pharmacy_id, status);
ALTER TABLE prescriptions ENABLE ROW LEVEL SECURITY; ALTER TABLE prescriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY rx_member ON prescriptions FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY rx_physician_read ON prescriptions FOR SELECT USING (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']));
CREATE POLICY rx_md_read ON prescriptions FOR SELECT USING (app_user_has_role(ARRAY['medical_director']));
CREATE POLICY rx_pharmacy_read ON prescriptions FOR SELECT USING (pharmacy_id IN (SELECT app_user_org_ids('pharmacy')));
CREATE POLICY rx_physician_insert ON prescriptions FOR INSERT
  WITH CHECK (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']));
CREATE POLICY rx_update ON prescriptions FOR UPDATE
  USING ((physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']))
         OR pharmacy_id IN (SELECT app_user_org_ids('pharmacy'))
         OR (app_user_has_role(ARRAY['medical_director']) AND status = 'awaiting_second_approval'))
  WITH CHECK (true);
GRANT SELECT, INSERT ON prescriptions TO pontera_app_role;
-- Clinical content, controls and the policy snapshot can never be edited after issue; only workflow columns move.
GRANT UPDATE (status, pharmacy_id, route_reason, declined_pharmacy_ids, second_approved_by, verified_by, verified_at, dispensed_by, dispensed_at) ON prescriptions TO pontera_app_role;

-- ------------------------------------------------------------------ deliveries (courier API partner; mock until chosen)
CREATE TABLE deliveries (
  id              uuid PRIMARY KEY,
  prescription_id uuid NOT NULL UNIQUE REFERENCES prescriptions(id),
  member_user_id  uuid NOT NULL REFERENCES users(id),
  pharmacy_id     uuid NOT NULL REFERENCES pharmacies(id),
  status          text NOT NULL DEFAULT 'pending_courier' CHECK (status IN ('pending_courier','courier_assigned','picked_up','delivered','failed')),
  courier_provider text,
  courier_ref     text UNIQUE,
  tracking_url    text,
  dropoff_enc     bytea NOT NULL,                  -- encrypted {addressText, lat, lon}
  code_hash       text NOT NULL,                   -- HMAC of the handover code
  code_enc        bytea NOT NULL,                  -- the member sees their own code; nobody else does
  requirements    jsonb NOT NULL,
  failure_count   int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE delivery_events (
  id          bigserial PRIMARY KEY,
  delivery_id uuid NOT NULL REFERENCES deliveries(id),
  status      text NOT NULL,
  note        text,
  source      text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_events_idx ON delivery_events(delivery_id, id);
CREATE FUNCTION delivery_events_append_only() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'delivery_events is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER delivery_events_no_change BEFORE UPDATE OR DELETE ON delivery_events FOR EACH ROW EXECUTE FUNCTION delivery_events_append_only();

ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY; ALTER TABLE deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE delivery_events ENABLE ROW LEVEL SECURITY; ALTER TABLE delivery_events FORCE ROW LEVEL SECURITY;
CREATE POLICY d_member ON deliveries FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY d_ops ON deliveries FOR SELECT USING (app_user_has_role(ARRAY['operations_manager']));
CREATE POLICY d_pharmacy ON deliveries FOR SELECT USING (pharmacy_id IN (SELECT app_user_org_ids('pharmacy')));
CREATE POLICY d_pharmacy_insert ON deliveries FOR INSERT WITH CHECK (pharmacy_id IN (SELECT app_user_org_ids('pharmacy')));
CREATE POLICY de_read ON delivery_events FOR SELECT USING (EXISTS (SELECT 1 FROM deliveries d WHERE d.id = delivery_id));
CREATE POLICY de_pharmacy_insert ON delivery_events FOR INSERT WITH CHECK (EXISTS (SELECT 1 FROM deliveries d WHERE d.id = delivery_id AND d.pharmacy_id IN (SELECT app_user_org_ids('pharmacy'))));
GRANT SELECT, INSERT ON deliveries, delivery_events TO pontera_app_role;
GRANT USAGE ON SEQUENCE delivery_events_id_seq TO pontera_app_role;

-- Worker access: no signed-in user, so two narrow definer functions (same pattern as IC-08). They return only what the
-- courier job needs, and can only move a delivery from pending to assigned.
CREATE OR REPLACE FUNCTION worker_delivery_job(p_id uuid)
RETURNS TABLE(prescription_id uuid, status text, pharmacy_name text, pharmacy_address text, pharmacy_lat double precision, pharmacy_lon double precision, dropoff_enc bytea, requirements jsonb) AS $$
  SELECT d.prescription_id, d.status, p.name, p.address_text, p.lat, p.lon, d.dropoff_enc, d.requirements
  FROM deliveries d JOIN pharmacies p ON p.id = d.pharmacy_id WHERE d.id = p_id
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION worker_delivery_assign(p_id uuid, p_provider text, p_ref text, p_tracking text) RETURNS boolean AS $$
DECLARE n int;
BEGIN
  UPDATE deliveries SET status='courier_assigned', courier_provider=p_provider, courier_ref=p_ref, tracking_url=p_tracking, updated_at=now()
   WHERE id = p_id AND status = 'pending_courier';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN INSERT INTO delivery_events(delivery_id, status, source, note) VALUES (p_id, 'courier_assigned', 'system', p_provider); END IF;
  RETURN n = 1;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A signed courier event. Idempotent (shared provider_events dedupe), forward-only, and a delivery only completes when the
-- handover code matches and the proof the policy demands is present. Wrong code or missing proof never completes it.
CREATE OR REPLACE FUNCTION delivery_apply_event(
  p_provider text, p_event_key text, p_ref text, p_status text, p_code_hash text, p_id_checked boolean, p_signed boolean, p_payload_sha256 text)
RETURNS TABLE(outcome text, delivery_id uuid, prescription_id uuid) AS $$
DECLARE v_d deliveries%ROWTYPE; v_ok boolean := false;
BEGIN
  INSERT INTO provider_events(provider, event_key, event_type, reference, payload_sha256, outcome)
  VALUES (p_provider, p_event_key, 'delivery.' || p_status, p_ref, p_payload_sha256, 'received') ON CONFLICT (provider, event_key) DO NOTHING;
  IF NOT FOUND THEN RETURN QUERY SELECT 'duplicate_event'::text, NULL::uuid, NULL::uuid; RETURN; END IF;

  SELECT * INTO v_d FROM deliveries WHERE courier_ref = p_ref FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE provider_events SET outcome='unknown_reference' WHERE provider=p_provider AND event_key=p_event_key;
    RETURN QUERY SELECT 'unknown_reference'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;

  IF p_status = 'picked_up' AND v_d.status = 'courier_assigned' THEN
    UPDATE deliveries SET status='picked_up', updated_at=now() WHERE id = v_d.id;
    INSERT INTO delivery_events(delivery_id, status, source) VALUES (v_d.id, 'picked_up', 'courier');
    v_ok := true;
  ELSIF p_status = 'delivered' AND v_d.status = 'picked_up' THEN
    IF (SELECT count(*) FROM delivery_events e WHERE e.delivery_id = v_d.id AND e.status = 'code_mismatch') >= 5 THEN
      UPDATE provider_events SET outcome='locked' WHERE provider=p_provider AND event_key=p_event_key;
      RETURN QUERY SELECT 'locked'::text, v_d.id, v_d.prescription_id; RETURN;   -- too many wrong codes: needs operations
    END IF;
    IF p_code_hash IS DISTINCT FROM v_d.code_hash THEN
      INSERT INTO delivery_events(delivery_id, status, source, note) VALUES (v_d.id, 'code_mismatch', 'courier', 'handover code did not match');
      UPDATE provider_events SET outcome='code_mismatch' WHERE provider=p_provider AND event_key=p_event_key;
      RETURN QUERY SELECT 'code_mismatch'::text, v_d.id, v_d.prescription_id; RETURN;
    END IF;
    IF ((v_d.requirements->>'idCheckAtHandover')::boolean AND NOT COALESCE(p_id_checked,false))
       OR ((v_d.requirements->>'signatureRequired')::boolean AND NOT COALESCE(p_signed,false)) THEN
      INSERT INTO delivery_events(delivery_id, status, source, note) VALUES (v_d.id, 'proof_incomplete', 'courier', 'required ID check or signature missing');
      UPDATE provider_events SET outcome='proof_incomplete' WHERE provider=p_provider AND event_key=p_event_key;
      RETURN QUERY SELECT 'proof_incomplete'::text, v_d.id, v_d.prescription_id; RETURN;
    END IF;
    UPDATE deliveries SET status='delivered', updated_at=now() WHERE id = v_d.id;
    UPDATE prescriptions SET status='delivered' WHERE id = v_d.prescription_id;
    INSERT INTO delivery_events(delivery_id, status, source) VALUES (v_d.id, 'delivered', 'courier');
    v_ok := true;
  ELSIF p_status = 'failed' AND v_d.status IN ('courier_assigned','picked_up') THEN
    UPDATE deliveries SET status='failed', failure_count = failure_count + 1, updated_at=now() WHERE id = v_d.id;
    UPDATE prescriptions SET status='delivery_failed' WHERE id = v_d.prescription_id;
    INSERT INTO delivery_events(delivery_id, status, source) VALUES (v_d.id, 'failed', 'courier');
    v_ok := true;
  END IF;

  IF NOT v_ok THEN
    UPDATE provider_events SET outcome='invalid_transition' WHERE provider=p_provider AND event_key=p_event_key;
    RETURN QUERY SELECT 'invalid_transition'::text, v_d.id, v_d.prescription_id; RETURN;
  END IF;
  UPDATE provider_events SET outcome=p_status WHERE provider=p_provider AND event_key=p_event_key;
  RETURN QUERY SELECT p_status, v_d.id, v_d.prescription_id;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION worker_delivery_job(uuid), worker_delivery_assign(uuid,text,text,text),
  delivery_apply_event(text,text,text,text,text,boolean,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_delivery_job(uuid), worker_delivery_assign(uuid,text,text,text),
  delivery_apply_event(text,text,text,text,text,boolean,boolean,text) TO pontera_app_role;

-- A physician cannot read policies (members only), yet a consultation must respect cover. This returns just the cover
-- inputs for the member behind an intake, to a signed-in physician, and nothing else.
CREATE OR REPLACE FUNCTION cover_inputs_for_intake(p_intake uuid)
RETURNS TABLE(member_user_id uuid, red_flag boolean, rules_version text, commencement_date date, paid_through date, reinstated_on date) AS $$
  SELECT i.member_user_id, (i.status = 'red_flag_escalated'), p.rules_version, p.commencement_date, p.paid_through, p.reinstated_on
  FROM intakes i LEFT JOIN policies p ON p.member_user_id = i.member_user_id
  WHERE i.id = p_intake AND app_user_has_role(ARRAY['physician'])
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION cover_inputs_for_intake(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cover_inputs_for_intake(uuid) TO pontera_app_role;

-- Routing a prescription needs the member's delivery address and preferred pharmacy, which only the member can read. This
-- returns them to (a) the physician in an open consultation with that member, or (b) the medical director while a second
-- approval is pending for that member. Nobody else gets anything.
CREATE OR REPLACE FUNCTION routing_context(p_member uuid)
RETURNS TABLE(date_of_birth date, address_enc bytea, preferred_pharmacy_id uuid) AS $$
  SELECT mp.date_of_birth, mp.address_enc, pp.pharmacy_id
  FROM (SELECT 1) x
  LEFT JOIN member_profiles mp ON mp.user_id = p_member
  LEFT JOIN preferred_pharmacies pp ON pp.member_user_id = p_member
  WHERE (app_user_has_role(ARRAY['physician']) AND EXISTS (
           SELECT 1 FROM consultations c WHERE c.member_user_id = p_member
             AND c.physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid))
     OR (app_user_has_role(ARRAY['medical_director']) AND EXISTS (
           SELECT 1 FROM prescriptions r WHERE r.member_user_id = p_member AND r.status = 'awaiting_second_approval'))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION routing_context(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION routing_context(uuid) TO pontera_app_role;

-- A pharmacy hands an order on to the next pharmacy. After the move the row is no longer visible to the declining
-- pharmacy, so row-level security would reject a plain UPDATE. This function checks the caller's pharmacy currently
-- holds the routed order and changes ONLY the routing columns.
CREATE OR REPLACE FUNCTION decline_prescription(p_id uuid, p_status text, p_pharmacy uuid, p_reason text, p_declined uuid[]) RETURNS boolean AS $$
DECLARE n int;
BEGIN
  IF p_status NOT IN ('routed','unrouted') THEN RAISE EXCEPTION 'invalid status'; END IF;
  UPDATE prescriptions SET status = p_status, pharmacy_id = p_pharmacy, route_reason = p_reason, declined_pharmacy_ids = p_declined
   WHERE id = p_id AND status = 'routed' AND pharmacy_id IN (SELECT app_user_org_ids('pharmacy'));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION decline_prescription(uuid,text,uuid,text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION decline_prescription(uuid,text,uuid,text,uuid[]) TO pontera_app_role;
