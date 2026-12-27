-- 010: who should be told, resolved by the outbox worker (no signed-in user, so row-level security would hide everything).
-- One narrow SECURITY DEFINER function returns only ids and the encrypted phone of ACTIVE users for a few fixed audiences.
-- The notification text never contains names, medicines or addresses (Decision Brief safeguard).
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
  ELSE
    RAISE EXCEPTION 'unknown audience %', p_kind;
  END IF;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION notify_audience(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notify_audience(text, uuid) TO pontera_app_role;
