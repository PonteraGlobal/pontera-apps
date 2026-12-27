-- 011: the physician's waiting list. A physician can only see their OWN consultations (row-level security), so "has anyone
-- picked this up yet?" needs a narrow function. It returns ids, status, time and flag ids only: never the member's words
-- (those are read one at a time through an audited endpoint) and never who the member is.
CREATE OR REPLACE FUNCTION waiting_intakes(p_limit int DEFAULT 50)
RETURNS TABLE(id uuid, status text, created_at timestamptz, red_flag_rule_ids text[]) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['physician','medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT i.id, i.status, i.created_at, i.red_flag_rule_ids FROM intakes i
    WHERE NOT EXISTS (SELECT 1 FROM consultations c WHERE c.intake_id = i.id)
    ORDER BY (cardinality(i.red_flag_rule_ids) > 0) DESC, i.created_at ASC LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION waiting_intakes(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION waiting_intakes(int) TO pontera_app_role;
