-- 008: telemedicine session on a consultation. Vendor is not chosen (finding F-65); this is the provider seam, with a mock.
-- The vendor only ever sees an opaque session reference. Join links are issued on demand and never stored.

ALTER TABLE consultations
  ADD COLUMN provider      text,
  ADD COLUMN session_ref   text UNIQUE,
  ADD COLUMN session_state text NOT NULL DEFAULT 'none' CHECK (session_state IN ('none','created','live','ended')),
  ADD COLUMN session_started_at timestamptz,
  ADD COLUMN session_ended_at   timestamptz;

-- The physician (already restricted by RLS to their own consultation) records the session they opened and may end it.
GRANT UPDATE (channel, provider, session_ref, session_state) ON consultations TO pontera_app_role;

-- A signed vendor event. Idempotent (shared provider_events dedupe) and forward-only: created -> live -> ended.
-- A late or repeated "started" after "ended" is recorded and ignored.
CREATE OR REPLACE FUNCTION telemedicine_apply_event(
  p_provider text, p_event_key text, p_session_ref text, p_type text, p_payload_sha256 text)
RETURNS TABLE(outcome text, consultation_id uuid) AS $$
DECLARE v_c consultations%ROWTYPE;
BEGIN
  INSERT INTO provider_events(provider, event_key, event_type, reference, payload_sha256, outcome)
  VALUES (p_provider, p_event_key, 'telemedicine.' || p_type, p_session_ref, p_payload_sha256, 'received') ON CONFLICT (provider, event_key) DO NOTHING;
  IF NOT FOUND THEN RETURN QUERY SELECT 'duplicate_event'::text, NULL::uuid; RETURN; END IF;

  SELECT * INTO v_c FROM consultations WHERE session_ref = p_session_ref FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE provider_events SET outcome='unknown_reference' WHERE provider=p_provider AND event_key=p_event_key;
    RETURN QUERY SELECT 'unknown_reference'::text, NULL::uuid; RETURN;
  END IF;

  IF p_type = 'started' AND v_c.session_state = 'created' THEN
    UPDATE consultations SET session_state='live', session_started_at=now() WHERE id = v_c.id;
  ELSIF p_type = 'ended' AND v_c.session_state IN ('created','live') THEN
    UPDATE consultations SET session_state='ended', session_ended_at=now() WHERE id = v_c.id;
  ELSE
    UPDATE provider_events SET outcome='invalid_transition' WHERE provider=p_provider AND event_key=p_event_key;
    RETURN QUERY SELECT 'invalid_transition'::text, v_c.id; RETURN;
  END IF;
  UPDATE provider_events SET outcome=p_type WHERE provider=p_provider AND event_key=p_event_key;
  RETURN QUERY SELECT p_type, v_c.id;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION telemedicine_apply_event(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemedicine_apply_event(text,text,text,text,text) TO pontera_app_role;
