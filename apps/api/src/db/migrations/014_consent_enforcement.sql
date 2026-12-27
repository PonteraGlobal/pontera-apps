-- 014: consent is enforced, not just recorded. A message to a member needs their current "yes" for that purpose; the relay asks
-- through this narrow function (it has no signed-in user, and consent rows are private to their owner). The current state of a
-- purpose is its latest record, so a withdrawal takes effect at once.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('sent','sent_not_live','failed','skipped_no_channel','skipped_no_consent'));

CREATE OR REPLACE FUNCTION consent_granted_among(p_users uuid[], p_purpose text) RETURNS TABLE(user_id uuid) AS $$
  SELECT l.subject_user_id FROM (
    SELECT DISTINCT ON (c.subject_user_id) c.subject_user_id, c.granted
    FROM consent_records c
    WHERE c.subject_user_id = ANY(p_users) AND c.purpose = p_purpose AND c.dependant_id IS NULL
    ORDER BY c.subject_user_id, c.created_at DESC, c.id DESC) l
  WHERE l.granted
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION consent_granted_among(uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION consent_granted_among(uuid[], text) TO pontera_app_role;
