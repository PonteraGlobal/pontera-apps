-- 015: when a delivery fails, operations can try again (up to a limit) or turn the order into a pick-up at the pharmacy.
-- Limits and the return of medicine to the pharmacy are PLACEHOLDERS (delivery service levels and controlled-drug returns are
-- undecided, finding F-89). Controlled medicines are never moved automatically.
CREATE OR REPLACE FUNCTION delivery_retry(p_id uuid) RETURNS text AS $$
DECLARE d deliveries%ROWTYPE;
BEGIN
  IF NOT app_user_has_role(ARRAY['operations_manager']) THEN RETURN 'denied'; END IF;
  SELECT * INTO d FROM deliveries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF d.status <> 'failed' THEN RETURN 'invalid_state'; END IF;
  IF NOT (SELECT delivery FROM prescriptions WHERE id = d.prescription_id) THEN RETURN 'invalid_state'; END IF;   -- already changed to pick-up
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
  SELECT * INTO r FROM prescriptions WHERE id = d.prescription_id FOR UPDATE;
  IF NOT r.delivery THEN RETURN 'invalid_state'; END IF;                                   -- already a pick-up
  IF r.controlled THEN RETURN 'controlled_needs_manual_handling'; END IF;
  UPDATE prescriptions SET delivery = false, delivery_enc = NULL, status = 'dispensed' WHERE id = r.id;
  INSERT INTO delivery_events(delivery_id, status, source, note) VALUES (p_id, 'failed', 'operations', 'changed to pick-up at the pharmacy');
  RETURN 'collection';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION delivery_retry(uuid), delivery_to_collection(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delivery_retry(uuid), delivery_to_collection(uuid) TO pontera_app_role;
