-- 012: lab orders and results (mock lab until a partner exists; findings F-80+). Traceability: sponsor brief 2026-11-23 ("lab results").
-- Safe defaults, all changeable data: results reach the member ONLY after the ordering physician releases them; a critical
-- value alerts the physician. The catalogue and the critical flags are PLACEHOLDERS awaiting the Medical Director (B8).

CREATE TABLE lab_catalogue (
  code        text PRIMARY KEY CHECK (code ~ '^[A-Z0-9_]{2,40}$'),
  name        text NOT NULL,
  specimen    text NOT NULL,
  placeholder boolean NOT NULL DEFAULT true,
  active      boolean NOT NULL DEFAULT true
);
INSERT INTO lab_catalogue(code, name, specimen) VALUES
  ('FBC','Full blood count','blood'), ('MALARIA_RDT','Malaria rapid test','blood'), ('RANDOM_GLUCOSE','Random blood glucose','blood'),
  ('URINALYSIS','Urinalysis','urine'), ('LIPID_PANEL','Lipid panel','blood');
GRANT SELECT ON lab_catalogue TO pontera_app_role;

CREATE TABLE lab_orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  consultation_id   uuid NOT NULL REFERENCES consultations(id),
  member_user_id    uuid NOT NULL REFERENCES users(id),
  physician_user_id uuid NOT NULL REFERENCES users(id),
  tests             text[] NOT NULL CHECK (cardinality(tests) BETWEEN 1 AND 10),
  status            text NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered','sent','resulted','released')),
  provider          text,
  provider_ref      text UNIQUE,
  results_enc       bytea,
  critical          boolean NOT NULL DEFAULT false,
  ordered_at        timestamptz NOT NULL DEFAULT now(),
  resulted_at       timestamptz,
  released_at       timestamptz,
  released_by       uuid REFERENCES users(id)
);
CREATE INDEX lab_orders_member_idx ON lab_orders(member_user_id, ordered_at DESC);
CREATE INDEX lab_orders_physician_idx ON lab_orders(physician_user_id, ordered_at DESC);
ALTER TABLE lab_orders ENABLE ROW LEVEL SECURITY; ALTER TABLE lab_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY lo_member ON lab_orders FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND status = 'released');
CREATE POLICY lo_physician_read ON lab_orders FOR SELECT USING (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']));
CREATE POLICY lo_physician_insert ON lab_orders FOR INSERT
  WITH CHECK (physician_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY['physician']) AND status = 'ordered');
GRANT SELECT, INSERT ON lab_orders TO pontera_app_role;       -- no UPDATE: state only moves through the functions below

-- Worker: what to send the lab. Opaque reference and test codes only. The patient's identity is NOT sent (placeholder until the
-- lab partner's labelling needs are known, finding F-80).
CREATE OR REPLACE FUNCTION worker_lab_job(p_id uuid) RETURNS TABLE(tests text[], status text) AS $$
  SELECT tests, status FROM lab_orders WHERE id = p_id;
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION lab_mark_sent(p_id uuid, p_provider text, p_ref text) RETURNS boolean AS $$
DECLARE n int;
BEGIN
  UPDATE lab_orders SET status='sent', provider=p_provider, provider_ref=p_ref WHERE id=p_id AND status='ordered';
  GET DIAGNOSTICS n = ROW_COUNT; RETURN n = 1;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION lab_find(p_ref text) RETURNS TABLE(id uuid, status text) AS $$
  SELECT id, status FROM lab_orders WHERE provider_ref = p_ref;
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- A signed lab result. Idempotent (shared provider_events dedupe); only a 'sent' order can be resulted; a repeat never overwrites.
CREATE OR REPLACE FUNCTION lab_apply_result(p_provider text, p_event_key text, p_ref text, p_results_enc bytea, p_critical boolean, p_sha text)
RETURNS TABLE(outcome text, order_id uuid) AS $$
DECLARE v lab_orders%ROWTYPE;
BEGIN
  INSERT INTO provider_events(provider, event_key, event_type, reference, payload_sha256, outcome)
  VALUES (p_provider, p_event_key, 'lab.result', p_ref, p_sha, 'received') ON CONFLICT (provider, event_key) DO NOTHING;
  IF NOT FOUND THEN RETURN QUERY SELECT 'duplicate_event'::text, NULL::uuid; RETURN; END IF;
  SELECT * INTO v FROM lab_orders WHERE provider_ref = p_ref FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE provider_events SET outcome='unknown_reference' WHERE provider=p_provider AND event_key=p_event_key;
    RETURN QUERY SELECT 'unknown_reference'::text, NULL::uuid; RETURN;
  END IF;
  IF v.status <> 'sent' THEN
    UPDATE provider_events SET outcome='invalid_transition' WHERE provider=p_provider AND event_key=p_event_key;
    RETURN QUERY SELECT 'invalid_transition'::text, v.id; RETURN;
  END IF;
  UPDATE lab_orders SET status='resulted', results_enc=p_results_enc, critical=p_critical, resulted_at=now() WHERE id=v.id;
  UPDATE provider_events SET outcome='resulted' WHERE provider=p_provider AND event_key=p_event_key;
  RETURN QUERY SELECT 'resulted'::text, v.id;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Only the ordering physician can release, only once a result exists, only once.
CREATE OR REPLACE FUNCTION release_lab_order(p_id uuid) RETURNS boolean AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; n int;
BEGIN
  IF me IS NULL OR NOT app_user_has_role(ARRAY['physician']) THEN RETURN false; END IF;
  UPDATE lab_orders SET status='released', released_at=now(), released_by=me WHERE id=p_id AND physician_user_id=me AND status='resulted';
  GET DIAGNOSTICS n = ROW_COUNT; RETURN n = 1;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Telling people: the physician behind an order, and the member once released.
CREATE OR REPLACE FUNCTION notify_audience(p_kind text, p_id uuid)
RETURNS TABLE(user_id uuid, phone_enc bytea) AS $$
BEGIN
  IF p_kind = 'pharmacy_staff' THEN
    RETURN QUERY SELECT DISTINCT u.id, u.phone_enc FROM role_assignments ra JOIN users u ON u.id = ra.user_id
      WHERE ra.role = 'pharmacy' AND ra.organisation_id = p_id AND ra.revoked_at IS NULL AND ra.valid_from <= now()
        AND (ra.valid_to IS NULL OR ra.valid_to > now()) AND u.status = 'active';
  ELSIF p_kind = 'rx_member' THEN
    RETURN QUERY SELECT u.id, u.phone_enc FROM prescriptions r JOIN users u ON u.id = r.member_user_id WHERE r.id = p_id AND u.status = 'active';
  ELSIF p_kind = 'delivery_member' THEN
    RETURN QUERY SELECT u.id, u.phone_enc FROM deliveries d JOIN users u ON u.id = d.member_user_id WHERE d.id = p_id AND u.status = 'active';
  ELSIF p_kind = 'consultation_member' THEN
    RETURN QUERY SELECT u.id, u.phone_enc FROM consultations c JOIN users u ON u.id = c.member_user_id WHERE c.id = p_id AND u.status = 'active';
  ELSIF p_kind = 'lab_physician' THEN
    RETURN QUERY SELECT u.id, u.phone_enc FROM lab_orders l JOIN users u ON u.id = l.physician_user_id WHERE l.id = p_id AND u.status = 'active';
  ELSIF p_kind = 'lab_member' THEN
    RETURN QUERY SELECT u.id, u.phone_enc FROM lab_orders l JOIN users u ON u.id = l.member_user_id WHERE l.id = p_id AND u.status = 'active';
  ELSE
    RAISE EXCEPTION 'unknown audience %', p_kind;
  END IF;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION worker_lab_job(uuid), lab_mark_sent(uuid,text,text), lab_find(text),
  lab_apply_result(text,text,text,bytea,boolean,text), release_lab_order(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_lab_job(uuid), lab_mark_sent(uuid,text,text), lab_find(text),
  lab_apply_result(text,text,text,bytea,boolean,text), release_lab_order(uuid) TO pontera_app_role;
