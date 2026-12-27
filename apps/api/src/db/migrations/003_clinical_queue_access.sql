-- 003: clinician access to the red-flag queue, enforced in the database as well as the API.
-- The policies check the caller's ACTIVE role assignment in role_assignments (not a session setting the app could
-- set to anything), so a revoked or never-assigned user reads nothing even if application code were wrong.
-- Traceability: SDS 6.2 (relationship checks, defence in depth), 11.3 (queue with owner and deadline), F-43.

CREATE OR REPLACE FUNCTION app_user_has_role(roles text[]) RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1 FROM role_assignments ra
    WHERE ra.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
      AND ra.revoked_at IS NULL AND ra.role = ANY(roles)
      AND ra.valid_from <= now() AND (ra.valid_to IS NULL OR ra.valid_to > now()))
$$ LANGUAGE sql STABLE;
GRANT EXECUTE ON FUNCTION app_user_has_role(text[]) TO pontera_app_role;

-- Clinical staff may read intakes. (Members keep the own-rows policy from 002; policies combine with OR.)
CREATE POLICY intakes_clinical_read ON intakes FOR SELECT
  USING (app_user_has_role(ARRAY['triage_nurse','physician','medical_director']));

ALTER TABLE red_flag_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE red_flag_events FORCE ROW LEVEL SECURITY;

-- A member's own intake submission may raise an event for that intake, and nothing else.
CREATE POLICY red_flag_insert_own ON red_flag_events FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM intakes i WHERE i.id = intake_id
                      AND i.member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid));
CREATE POLICY red_flag_clinical_read ON red_flag_events FOR SELECT
  USING (app_user_has_role(ARRAY['triage_nurse','physician','medical_director']));
-- Only triage nurses acknowledge (matrix: intake update).
CREATE POLICY red_flag_ack ON red_flag_events FOR UPDATE
  USING (app_user_has_role(ARRAY['triage_nurse'])) WITH CHECK (app_user_has_role(ARRAY['triage_nurse']));

-- Column-level: the runtime role may change only the acknowledgement fields.
REVOKE UPDATE ON red_flag_events FROM pontera_app_role;
GRANT UPDATE (acknowledged_by, acknowledged_at) ON red_flag_events TO pontera_app_role;
