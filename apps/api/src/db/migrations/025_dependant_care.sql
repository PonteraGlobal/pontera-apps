-- 025: care for dependants. A member (the guardian) can ask for care on behalf of a registered dependant. Cover, payment, delivery and
-- the prescription all stay with the guardian (one family cover); the record only says who the patient is. (Policy default: docs/policy-defaults.md.)
ALTER TABLE intakes        ADD COLUMN dependant_id uuid REFERENCES dependants(id);
ALTER TABLE consultations  ADD COLUMN dependant_id uuid REFERENCES dependants(id);
ALTER TABLE prescriptions  ADD COLUMN dependant_id uuid REFERENCES dependants(id);

-- Who is the patient behind an intake? Clinical staff only. Returns nothing when the patient is the member themself.
CREATE FUNCTION patient_of_intake(p_intake uuid) RETURNS TABLE(dependant_id uuid, full_name_enc bytea, born_on_enc bytea, relationship text) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['physician','triage_nurse','medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT d.id, d.full_name_enc, d.born_on_enc, d.relationship FROM intakes i JOIN dependants d ON d.id = i.dependant_id WHERE i.id = p_intake;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

CREATE FUNCTION intake_dependant(p_intake uuid) RETURNS uuid AS $$
  SELECT dependant_id FROM intakes WHERE id = p_intake AND app_user_has_role(ARRAY['physician'])
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

DROP FUNCTION my_history(int);
CREATE FUNCTION my_history(p_limit int) RETURNS TABLE(intake_id uuid, created_at timestamptz, intake_status text, complaint_enc bytea,
  consultation_id uuid, consultation_status text, started_at timestamptz, ended_at timestamptz, doctor_id uuid, doctor_name_enc bytea, prescriptions int, dependant_id uuid) AS $$
DECLARE me uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF me IS NULL THEN RETURN; END IF;
  RETURN QUERY
    SELECT i.id, i.created_at, i.status, i.complaint_enc, c.id, c.status, c.started_at, c.ended_at,
           CASE WHEN c.id IS NOT NULL AND licence_ok(c.physician_user_id, 'physician') THEN c.physician_user_id END,
           CASE WHEN c.id IS NOT NULL AND licence_ok(c.physician_user_id, 'physician') THEN (SELECT p.full_name_enc FROM practitioner_profiles p WHERE p.user_id = c.physician_user_id) END,
           (SELECT count(*)::int FROM prescriptions r WHERE r.consultation_id = c.id), i.dependant_id
      FROM intakes i LEFT JOIN consultations c ON c.intake_id = i.id
     WHERE i.member_user_id = me ORDER BY i.created_at DESC LIMIT LEAST(GREATEST(p_limit, 1), 50);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION patient_of_intake(uuid), intake_dependant(uuid), my_history(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patient_of_intake(uuid), intake_dependant(uuid), my_history(int) TO pontera_app_role;
