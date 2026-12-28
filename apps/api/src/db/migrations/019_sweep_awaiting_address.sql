-- 019: prescriptions still waiting for the patient's address also expire on schedule.
CREATE OR REPLACE FUNCTION sweep_expired(p_today date)
RETURNS TABLE(prescriptions_expired int, pharmacies_suspended int, orders_stranded int) AS $$
DECLARE a int; b int; c int;
BEGIN
  UPDATE prescriptions SET status = 'expired'
   WHERE status IN ('awaiting_address','awaiting_second_approval','unrouted','routed','verified') AND expires_at < now();
  GET DIAGNOSTICS a = ROW_COUNT;

  UPDATE pharmacies p SET status = 'suspended',
         status_reason = CASE WHEN p.licence_expires_on < p_today THEN 'licence expired' ELSE 'no current agreement' END
   WHERE p.status = 'active'
     AND (p.licence_expires_on < p_today
          OR NOT EXISTS (SELECT 1 FROM pharmacy_agreements g WHERE g.pharmacy_id = p.id AND g.valid_until >= p_today));
  GET DIAGNOSTICS b = ROW_COUNT;

  SELECT count(*) INTO c FROM prescriptions r JOIN pharmacies p ON p.id = r.pharmacy_id
   WHERE p.status = 'suspended' AND r.status IN ('routed','verified');
  RETURN QUERY SELECT a, b, c;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
