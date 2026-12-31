-- 024: the triage nurse picks a doctor by name (registered name), not just a masked phone number.
CREATE FUNCTION triage_doctor_names() RETURNS TABLE(user_id uuid, full_name_enc bytea) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['triage_nurse','medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT p.user_id, p.full_name_enc FROM practitioner_profiles p WHERE p.role = 'physician';
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION triage_doctor_names() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION triage_doctor_names() TO pontera_app_role;
