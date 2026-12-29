-- 021: gentle reminders. (1) a member who chose a contribution rhythm is reminded once per period when cover is due;
-- (2) a prescription still waiting for the patient's address is chased once after 24 hours.
-- Both only ever send a fixed template (no names/medicines/amounts) and only to members who agreed to SMS (F-85).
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
  ELSIF p_kind = 'member' THEN
    RETURN QUERY SELECT u.id, u.phone_enc FROM users u WHERE u.id = p_id AND u.status = 'active';
  ELSE
    RAISE EXCEPTION 'unknown audience %', p_kind;
  END IF;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION reminders_due(p_today date)
RETURNS TABLE(kind text, subject_id uuid, dedupe text) AS $$
  -- cover ends tomorrow or has just ended (up to 30 days ago, then we stop nagging); one reminder per paid_through value
  SELECT 'contribution_due'::text, p.member_user_id, 'due:' || p.paid_through::text
    FROM policies p JOIN member_profiles m ON m.user_id = p.member_user_id
   WHERE m.contribution_interval IS NOT NULL
     AND p.paid_through <= p_today + 1 AND p.paid_through >= p_today - 30
  UNION ALL
  SELECT 'address_chase'::text, r.id, 'chase:' || r.id::text
    FROM prescriptions r WHERE r.status = 'awaiting_address' AND r.issued_at < now() - interval '24 hours' AND r.expires_at > now();
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION reminders_due(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reminders_due(date) TO pontera_app_role;
