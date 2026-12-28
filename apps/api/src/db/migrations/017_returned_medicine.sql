-- 017: medicine that comes back to the pharmacy (failed delivery, or not collected within the hold period) is
-- QUARANTINED, never restocked or resold, then either returned to the supplier or destroyed, with a written record.
-- Defaults come from comparable services and are PLACEHOLDERS awaiting the Medical Director's sign-in (findings F-89, F-92):
-- hold period 15 days for pick-up orders. Controlled medicines need a fuller note (10+ characters) and are flagged.
CREATE TABLE returned_medicine (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prescription_id uuid NOT NULL UNIQUE REFERENCES prescriptions(id),
  pharmacy_id     uuid NOT NULL REFERENCES pharmacies(id),
  controlled      boolean NOT NULL,
  reason          text NOT NULL CHECK (reason IN ('delivery_failed','not_collected')),
  state           text NOT NULL DEFAULT 'quarantined' CHECK (state IN ('quarantined','returned_to_supplier','destroyed')),
  note            text,
  received_by     uuid NOT NULL REFERENCES users(id),
  received_at     timestamptz NOT NULL DEFAULT now(),
  resolved_by     uuid REFERENCES users(id),
  resolved_at     timestamptz,
  CHECK ((state = 'quarantined') = (resolved_at IS NULL))
);
ALTER TABLE returned_medicine ENABLE ROW LEVEL SECURITY; ALTER TABLE returned_medicine FORCE ROW LEVEL SECURITY;
CREATE POLICY rm_pharmacy ON returned_medicine FOR SELECT USING (pharmacy_id IN (SELECT app_user_org_ids('pharmacy')));
CREATE POLICY rm_ops ON returned_medicine FOR SELECT USING (app_user_has_role(ARRAY['operations_manager','medical_director']));
GRANT SELECT ON returned_medicine TO pontera_app_role;   -- writes only through the functions below

CREATE FUNCTION return_receive(p_rx uuid) RETURNS text AS $$
DECLARE r prescriptions%ROWTYPE; d deliveries%ROWTYPE; why text; uid uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF NOT app_user_has_role(ARRAY['pharmacy']) THEN RETURN 'denied'; END IF;
  SELECT * INTO r FROM prescriptions WHERE id = p_rx FOR UPDATE;
  IF NOT FOUND OR r.pharmacy_id IS NULL OR r.pharmacy_id NOT IN (SELECT app_user_org_ids('pharmacy')) THEN RETURN 'not_found'; END IF;
  IF EXISTS (SELECT 1 FROM returned_medicine WHERE prescription_id = p_rx) THEN RETURN 'already_recorded'; END IF;
  IF r.delivery THEN
    SELECT * INTO d FROM deliveries WHERE prescription_id = p_rx;
    IF NOT FOUND OR d.status <> 'failed' THEN RETURN 'invalid_state'; END IF;
    why := 'delivery_failed';
  ELSE
    IF r.status <> 'dispensed' OR r.dispensed_at IS NULL OR r.dispensed_at > now() - interval '15 days' THEN RETURN 'invalid_state'; END IF;
    why := 'not_collected';
  END IF;
  INSERT INTO returned_medicine(prescription_id, pharmacy_id, controlled, reason, received_by) VALUES (p_rx, r.pharmacy_id, r.controlled, why, uid);
  RETURN 'quarantined';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE FUNCTION return_resolve(p_rx uuid, p_state text, p_note text) RETURNS text AS $$
DECLARE m returned_medicine%ROWTYPE; need int; uid uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF NOT app_user_has_role(ARRAY['pharmacy']) THEN RETURN 'denied'; END IF;
  IF p_state NOT IN ('returned_to_supplier','destroyed') THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO m FROM returned_medicine WHERE prescription_id = p_rx FOR UPDATE;
  IF NOT FOUND OR m.pharmacy_id NOT IN (SELECT app_user_org_ids('pharmacy')) THEN RETURN 'not_found'; END IF;
  IF m.state <> 'quarantined' THEN RETURN 'invalid_state'; END IF;
  need := CASE WHEN m.controlled THEN 10 ELSE 3 END;
  IF length(btrim(coalesce(p_note, ''))) < need THEN RETURN 'note_too_short'; END IF;
  UPDATE returned_medicine SET state = p_state, note = btrim(p_note), resolved_by = uid, resolved_at = now() WHERE id = m.id;
  RETURN p_state;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION return_receive(uuid), return_resolve(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION return_receive(uuid), return_resolve(uuid, text, text) TO pontera_app_role;

-- Once medicine has been taken back, the order can no longer be retried or turned into a pick-up.
CREATE OR REPLACE FUNCTION delivery_retry(p_id uuid) RETURNS text AS $$
DECLARE d deliveries%ROWTYPE;
BEGIN
  IF NOT app_user_has_role(ARRAY['operations_manager']) THEN RETURN 'denied'; END IF;
  SELECT * INTO d FROM deliveries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF d.status <> 'failed' THEN RETURN 'invalid_state'; END IF;
  IF EXISTS (SELECT 1 FROM returned_medicine WHERE prescription_id = d.prescription_id) THEN RETURN 'invalid_state'; END IF;
  IF NOT (SELECT delivery FROM prescriptions WHERE id = d.prescription_id) THEN RETURN 'invalid_state'; END IF;
  IF d.failure_count >= 3 THEN RETURN 'limit_reached'; END IF;
  UPDATE deliveries SET status='pending_courier', courier_ref=NULL, tracking_url=NULL, updated_at=now() WHERE id = p_id;
  UPDATE prescriptions SET status='dispensed' WHERE id = d.prescription_id AND status='delivery_failed';
  INSERT INTO delivery_events(delivery_id, status, source, note) VALUES (p_id, 'pending_courier', 'operations', 'retry requested');
  INSERT INTO outbox_events(topic, payload) VALUES ('logistics.delivery_requested', jsonb_build_object('deliveryId', p_id));
  RETURN 'retried';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION delivery_to_collection(p_id uuid) RETURNS text AS $$
DECLARE d deliveries%ROWTYPE; r prescriptions%ROWTYPE;
BEGIN
  IF NOT app_user_has_role(ARRAY['operations_manager']) THEN RETURN 'denied'; END IF;
  SELECT * INTO d FROM deliveries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF d.status <> 'failed' THEN RETURN 'invalid_state'; END IF;
  IF EXISTS (SELECT 1 FROM returned_medicine WHERE prescription_id = d.prescription_id) THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO r FROM prescriptions WHERE id = d.prescription_id FOR UPDATE;
  IF NOT r.delivery THEN RETURN 'invalid_state'; END IF;
  IF r.controlled THEN RETURN 'controlled_needs_manual_handling'; END IF;
  UPDATE prescriptions SET delivery = false, delivery_enc = NULL, status = 'dispensed' WHERE id = r.id;
  INSERT INTO delivery_events(delivery_id, status, source, note) VALUES (p_id, 'failed', 'operations', 'changed to pick-up at the pharmacy');
  RETURN 'collection';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
