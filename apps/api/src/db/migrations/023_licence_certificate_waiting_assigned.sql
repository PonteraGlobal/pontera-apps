-- 023: (1) the certificate behind a practising licence is uploaded with it and kept encrypted; only the owner (by name of file) and the
-- Medical Director (the file itself, audited) can see it. (2) the doctor's waiting list says which patients were sent to that doctor.
CREATE TABLE licence_documents (
  licence_id  uuid PRIMARY KEY REFERENCES practitioner_licences(id),
  file_name   text NOT NULL,
  mime        text NOT NULL CHECK (mime IN ('application/pdf','image/jpeg','image/png')),
  size_bytes  int  NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 3000000),
  data_enc    bytea NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE licence_documents ENABLE ROW LEVEL SECURITY; ALTER TABLE licence_documents FORCE ROW LEVEL SECURITY;
-- no runtime policies: only the functions below touch it

CREATE FUNCTION licence_attach(p_licence uuid, p_name text, p_mime text, p_size int, p_data_enc bytea) RETURNS boolean AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL OR NOT EXISTS (SELECT 1 FROM practitioner_licences l WHERE l.id = p_licence AND l.user_id = me AND l.status = 'pending') THEN RETURN false; END IF;
  INSERT INTO licence_documents(licence_id, file_name, mime, size_bytes, data_enc) VALUES (p_licence, p_name, p_mime, p_size, p_data_enc)
  ON CONFLICT (licence_id) DO UPDATE SET file_name = EXCLUDED.file_name, mime = EXCLUDED.mime, size_bytes = EXCLUDED.size_bytes, data_enc = EXCLUDED.data_enc, uploaded_at = now();
  RETURN true;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- File name and size only, for the owner of the licence or the Medical Director.
CREATE FUNCTION licence_doc_meta(p_ids uuid[]) RETURNS TABLE(licence_id uuid, file_name text, size_bytes int) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  RETURN QUERY SELECT d.licence_id, d.file_name, d.size_bytes FROM licence_documents d JOIN practitioner_licences l ON l.id = d.licence_id
   WHERE d.licence_id = ANY(p_ids) AND (l.user_id = me OR app_user_has_role(ARRAY['medical_director']));
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- The file itself: Medical Director only.
CREATE FUNCTION licence_doc_get(p_licence uuid) RETURNS TABLE(user_id uuid, file_name text, mime text, data_enc bytea) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT l.user_id, d.file_name, d.mime, d.data_enc FROM licence_documents d JOIN practitioner_licences l ON l.id = d.licence_id WHERE d.licence_id = p_licence;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

DROP FUNCTION waiting_intakes(int);
CREATE FUNCTION waiting_intakes(p_limit int DEFAULT 50)
RETURNS TABLE(id uuid, status text, created_at timestamptz, red_flag_rule_ids text[], priority text, triaged boolean, has_note boolean, assigned_to_me boolean) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; md boolean;
BEGIN
  IF NOT app_user_has_role(ARRAY['physician','medical_director']) THEN RETURN; END IF;
  md := app_user_has_role(ARRAY['medical_director']);
  RETURN QUERY SELECT q.id, i.status, q.created_at, q.red_flag_rule_ids, q.priority, q.triaged, q.has_note, (q.assigned_physician_id = me)
    FROM open_queue q JOIN intakes i ON i.id = q.id
   WHERE md OR (q.triaged AND (q.assigned_physician_id IS NULL OR q.assigned_physician_id = me)) OR (NOT q.triaged AND NOT triage_nurse_on_duty())
   ORDER BY (q.assigned_physician_id = me) DESC NULLS LAST, priority_rank(q.priority), q.created_at LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION licence_attach(uuid, text, text, int, bytea), licence_doc_meta(uuid[]), licence_doc_get(uuid), waiting_intakes(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION licence_attach(uuid, text, text, int, bytea), licence_doc_meta(uuid[]), licence_doc_get(uuid), waiting_intakes(int) TO pontera_app_role;
