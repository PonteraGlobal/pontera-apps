-- 016: duty roster. Triage nurses and physicians say when they are on duty; paging goes to whoever is on duty, and to ALL holders of
-- the role if nobody is (a page is never dropped because nobody signed in as on duty). Shift length cap and who may set a roster are
-- PLACEHOLDERS (finding F-44, decision D-04).
CREATE TABLE duty_shifts (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id   uuid NOT NULL REFERENCES users(id),
  role      text NOT NULL CHECK (role IN ('triage_nurse','physician')),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at   timestamptz NOT NULL,
  ended_early_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '24 hours')
);
CREATE INDEX duty_shifts_user_idx ON duty_shifts(user_id, ends_at DESC);
ALTER TABLE duty_shifts ENABLE ROW LEVEL SECURITY; ALTER TABLE duty_shifts FORCE ROW LEVEL SECURITY;
CREATE POLICY duty_own_read ON duty_shifts FOR SELECT USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY duty_own_insert ON duty_shifts FOR INSERT WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND app_user_has_role(ARRAY[role]));
CREATE POLICY duty_own_update ON duty_shifts FOR UPDATE USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT, INSERT ON duty_shifts TO pontera_app_role;
GRANT UPDATE (ended_early_at) ON duty_shifts TO pontera_app_role;

-- The relay has no signed-in user, so it asks through this: who is on duty right now, by role. Ids only.
CREATE OR REPLACE FUNCTION on_duty_user_ids(p_roles text[]) RETURNS TABLE(user_id uuid, role text) AS $$
  SELECT DISTINCT s.user_id, s.role FROM duty_shifts s
  WHERE s.role = ANY(p_roles) AND s.starts_at <= now() AND s.ends_at > now() AND s.ended_early_at IS NULL
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The Medical Director's view of who is on duty: role, window and a masked phone (decrypted and masked by the API).
CREATE OR REPLACE FUNCTION duty_roster() RETURNS TABLE(role text, starts_at timestamptz, ends_at timestamptz, phone_enc bytea) AS $$
BEGIN
  IF NOT app_user_has_role(ARRAY['medical_director']) THEN RETURN; END IF;
  RETURN QUERY SELECT s.role, s.starts_at, s.ends_at, u.phone_enc FROM duty_shifts s JOIN users u ON u.id = s.user_id
    WHERE s.starts_at <= now() AND s.ends_at > now() AND s.ended_early_at IS NULL ORDER BY s.role, s.starts_at;
END $$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION on_duty_user_ids(text[]), duty_roster() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION on_duty_user_ids(text[]), duty_roster() TO pontera_app_role;
