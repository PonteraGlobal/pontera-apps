-- 020: licence_submit refuses impossible dates itself (a clean "no") instead of tripping the table check (a server error).
CREATE OR REPLACE FUNCTION licence_submit(p_role text, p_body text, p_no_enc bytea, p_issued date, p_expires date, p_evidence text) RETURNS uuid AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; v uuid;
BEGIN
  IF me IS NULL OR p_role NOT IN ('physician','triage_nurse') OR NOT app_user_has_role(ARRAY[p_role]) THEN RETURN NULL; END IF;
  IF p_expires < licence_today() OR p_expires <= p_issued OR p_expires > p_issued + 400 THEN RETURN NULL; END IF;   -- expired, back to front, or longer than about a year
  INSERT INTO practitioner_licences(user_id, role, body, licence_no_enc, issued_on, expires_on, evidence_ref)
  VALUES (me, p_role, p_body, p_no_enc, p_issued, p_expires, p_evidence) RETURNING id INTO v;
  RETURN v;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
