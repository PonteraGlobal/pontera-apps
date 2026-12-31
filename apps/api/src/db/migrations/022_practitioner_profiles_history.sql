-- 022: doctor/nurse registration profile, the patient's consultation history, and the doctor's name on the patient's queue.
-- A practitioner's name is shown to a patient ONLY while that person holds a verified, in-date licence.
CREATE TABLE practitioner_profiles (
  user_id        uuid PRIMARY KEY REFERENCES users(id),
  role           text NOT NULL CHECK (role IN ('physician','triage_nurse')),
  full_name_enc  bytea NOT NULL,
  specialty      text,                      -- doctors: e.g. General practice
  qualification  text,                      -- e.g. MBBS, BNSc
  facility       text,                      -- where they usually work (optional)
  home_state     text,
  registered_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE practitioner_profiles ENABLE ROW LEVEL SECURITY; ALTER TABLE practitioner_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY pp_own_read ON practitioner_profiles FOR SELECT USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT ON practitioner_profiles TO pontera_app_role;

CREATE FUNCTION practitioner_register(p_role text, p_name_enc bytea, p_specialty text, p_qualification text, p_facility text, p_state text) RETURNS boolean AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL OR p_role NOT IN ('physician','triage_nurse') OR NOT app_user_has_role(ARRAY[p_role]) THEN RETURN false; END IF;
  INSERT INTO practitioner_profiles(user_id, role, full_name_enc, specialty, qualification, facility, home_state)
    VALUES (me, p_role, p_name_enc, p_specialty, p_qualification, p_facility, p_state)
  ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, full_name_enc = EXCLUDED.full_name_enc, specialty = EXCLUDED.specialty,
    qualification = EXCLUDED.qualification, facility = EXCLUDED.facility, home_state = EXCLUDED.home_state;
  RETURN true;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The Medical Director sees the registered name next to a licence they are asked to verify.
CREATE FUNCTION practitioner_names(p_users uuid[]) RETURNS TABLE(user_id uuid, full_name_enc bytea) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT p.user_id, p.full_name_enc FROM practitioner_profiles p WHERE p.user_id = ANY(p_users);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- The doctor a patient is waiting for or is with: the consultation's doctor, else the one the nurse chose.
-- Returns the encrypted name only when that doctor's licence is verified and in date, otherwise nothing.
CREATE FUNCTION my_doctor_name_enc() RETURNS TABLE(doctor_id uuid, name_enc bytea) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid; doc uuid;
BEGIN
  IF me IS NULL THEN RETURN; END IF;
  SELECT c.physician_user_id INTO doc FROM consultations c WHERE c.member_user_id = me AND c.status = 'in_progress' ORDER BY c.started_at DESC LIMIT 1;
  IF doc IS NULL THEN
    SELECT t.assigned_physician_id INTO doc FROM open_queue q JOIN triage_decisions t ON t.intake_id = q.id WHERE q.member_user_id = me ORDER BY q.created_at DESC LIMIT 1;
  END IF;
  IF doc IS NULL OR NOT licence_ok(doc, 'physician') THEN RETURN; END IF;
  RETURN QUERY SELECT p.user_id, p.full_name_enc FROM practitioner_profiles p WHERE p.user_id = doc;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- The patient's own history: every complaint they made, with the consultation (if any) and the doctor's name (if verified).
CREATE FUNCTION my_history(p_limit int) RETURNS TABLE(intake_id uuid, created_at timestamptz, intake_status text, complaint_enc bytea,
  consultation_id uuid, consultation_status text, started_at timestamptz, ended_at timestamptz, doctor_id uuid, doctor_name_enc bytea, prescriptions int) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL THEN RETURN; END IF;
  RETURN QUERY
    SELECT i.id, i.created_at, i.status, i.complaint_enc, c.id, c.status, c.started_at, c.ended_at,
           CASE WHEN c.id IS NOT NULL AND licence_ok(c.physician_user_id, 'physician') THEN c.physician_user_id END,
           CASE WHEN c.id IS NOT NULL AND licence_ok(c.physician_user_id, 'physician') THEN (SELECT p.full_name_enc FROM practitioner_profiles p WHERE p.user_id = c.physician_user_id) END,
           (SELECT count(*)::int FROM prescriptions r WHERE r.consultation_id = c.id)
      FROM intakes i LEFT JOIN consultations c ON c.intake_id = i.id
     WHERE i.member_user_id = me ORDER BY i.created_at DESC LIMIT LEAST(GREATEST(p_limit, 1), 50);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION practitioner_register(text, bytea, text, text, text, text), practitioner_names(uuid[]), my_doctor_name_enc(), my_history(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION practitioner_register(text, bytea, text, text, text, text), practitioner_names(uuid[]), my_doctor_name_enc(), my_history(int) TO pontera_app_role;
