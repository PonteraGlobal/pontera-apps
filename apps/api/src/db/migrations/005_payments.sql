-- 005: contributions. Plans, payment intents, provider event dedupe, append-only ledger, and verified-payment settlement.
-- Traceability: SDS 5 (Contributions, Ledger), 8 (idempotent payments), 10 (no open tx during third-party calls),
-- IF Step 6; decisions D-13 (wallet = read-only ledger view), D-03 (placeholder benefit rules); findings F-51..F-54.
-- Cover starts or extends ONLY through settle_payment(), which the webhook path calls after a verified provider event.

-- The price is NOT an approved figure. It is a labelled placeholder (finding F-52) and the API surfaces its status.
CREATE TABLE plans (
  code         text PRIMARY KEY,
  name         text NOT NULL,
  amount_kobo  bigint NOT NULL CHECK (amount_kobo > 0),
  currency     text NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  period_days  int NOT NULL CHECK (period_days > 0),
  rules_version text NOT NULL,
  status       text NOT NULL CHECK (status IN ('placeholder','approved')),
  active       boolean NOT NULL DEFAULT true
);
INSERT INTO plans(code, name, amount_kobo, period_days, rules_version, status)
VALUES ('placeholder-monthly', 'Placeholder monthly contribution (price NOT approved)', 100000, 30, 'placeholder-v0', 'placeholder');
GRANT SELECT ON plans TO pontera_app_role;

CREATE TABLE payment_intents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_user_id uuid NOT NULL REFERENCES users(id),
  plan_code      text NOT NULL REFERENCES plans(code),
  reference      text NOT NULL UNIQUE,            -- ours, sent to the provider, echoed back in the webhook
  amount_kobo    bigint NOT NULL CHECK (amount_kobo > 0),
  currency       text NOT NULL,
  provider       text NOT NULL,
  status         text NOT NULL DEFAULT 'initiated'
                 CHECK (status IN ('initiated','succeeded','failed','amount_mismatch','held_for_review')),
  settled_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_intents_member_idx ON payment_intents(member_user_id, created_at DESC);
CREATE INDEX payment_intents_held_idx ON payment_intents(created_at) WHERE status IN ('amount_mismatch','held_for_review');

-- One row per provider event ever received. The unique key makes webhook retries and replays harmless.
-- No raw payload is stored (it carries customer details): only a hash, the reference and the outcome.
CREATE TABLE provider_events (
  id            bigserial PRIMARY KEY,
  provider      text NOT NULL,
  event_key     text NOT NULL,
  event_type    text NOT NULL,
  reference     text,
  payload_sha256 text NOT NULL,
  outcome       text NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, event_key)
);

-- The ledger records money facts and is append-only. "Wallet" is a read-only sum over it (D-13): it holds no funds.
-- Single-entry for now; double-entry accounting waits for the finance owner and D-13 (finding F-53).
CREATE TABLE ledger_entries (
  id                bigserial PRIMARY KEY,
  member_user_id    uuid NOT NULL REFERENCES users(id),
  payment_intent_id uuid REFERENCES payment_intents(id),
  entry_type        text NOT NULL CHECK (entry_type IN ('contribution','refund','adjustment')),
  amount_kobo       bigint NOT NULL,              -- contributions positive; refunds and reversals negative
  currency          text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_one_contribution_per_intent ON ledger_entries(payment_intent_id) WHERE entry_type = 'contribution';
CREATE INDEX ledger_member_idx ON ledger_entries(member_user_id, id DESC);

CREATE FUNCTION ledger_append_only() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'ledger_entries is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_no_update BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION ledger_append_only();

ALTER TABLE payment_intents ENABLE ROW LEVEL SECURITY;  ALTER TABLE payment_intents FORCE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries  ENABLE ROW LEVEL SECURITY;  ALTER TABLE ledger_entries  FORCE ROW LEVEL SECURITY;
ALTER TABLE provider_events ENABLE ROW LEVEL SECURITY;  ALTER TABLE provider_events FORCE ROW LEVEL SECURITY;

CREATE POLICY pi_own_select ON payment_intents FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY pi_own_insert ON payment_intents FOR INSERT
  WITH CHECK (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND status = 'initiated');
CREATE POLICY pi_finance_select ON payment_intents FOR SELECT USING (app_user_has_role(ARRAY['finance_officer']));
-- A member may mark their own never-paid intent failed (provider could not be reached). Nothing else.
CREATE POLICY pi_own_fail ON payment_intents FOR UPDATE
  USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND status = 'initiated')
  WITH CHECK (status = 'failed');

CREATE POLICY ledger_own_select ON ledger_entries FOR SELECT USING (member_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY ledger_finance_select ON ledger_entries FOR SELECT USING (app_user_has_role(ARRAY['finance_officer']));
-- No runtime INSERT policy on ledger_entries or provider_events: only settle_payment() (SECURITY DEFINER) writes them.

GRANT SELECT, INSERT, UPDATE ON payment_intents TO pontera_app_role;
GRANT SELECT ON ledger_entries TO pontera_app_role;
GRANT USAGE ON SEQUENCE ledger_entries_id_seq, provider_events_id_seq TO pontera_app_role;

-- Settle one verified provider event. Runs in the caller's transaction so the dedupe row, ledger row, intent state
-- and policy change commit or roll back together. Rules for cover (the placeholder grace period is passed in from
-- the rules engine, never hard-coded here):
--   no policy yet                      -> cover starts today, paid through today + period
--   within paid period or grace        -> extends from the existing paid_through (renewal)
--   beyond grace (lapsed)              -> money is recorded but cover is NOT extended: held for review, because
--                                         reinstatement needs insurer approval (D-03, F-37)
--   amount or currency differs         -> nothing is credited; held as amount_mismatch
CREATE OR REPLACE FUNCTION settle_payment(
  p_provider text, p_event_key text, p_event_type text, p_reference text,
  p_amount_kobo bigint, p_currency text, p_payload_sha256 text, p_grace jsonb, p_today date)
RETURNS TABLE(outcome text, intent_id uuid, member_user_id uuid, paid_through date) AS $$
DECLARE
  v_pi payment_intents%ROWTYPE;
  v_period int;
  v_rules text;
  v_pol policies%ROWTYPE;
  v_new_through date;
  v_outcome text;
  v_grace int;
BEGIN
  INSERT INTO provider_events(provider, event_key, event_type, reference, payload_sha256, outcome)
  VALUES (p_provider, p_event_key, p_event_type, p_reference, p_payload_sha256, 'received')
  ON CONFLICT (provider, event_key) DO NOTHING;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'duplicate_event'::text, NULL::uuid, NULL::uuid, NULL::date; RETURN;
  END IF;

  SELECT * INTO v_pi FROM payment_intents WHERE reference = p_reference FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE provider_events SET outcome = 'unknown_reference' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'unknown_reference'::text, NULL::uuid, NULL::uuid, NULL::date; RETURN;
  END IF;

  IF v_pi.status <> 'initiated' THEN   -- already settled by another event for the same reference
    UPDATE provider_events SET outcome = 'already_settled' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'already_settled'::text, v_pi.id, v_pi.member_user_id, NULL::date; RETURN;
  END IF;

  IF v_pi.amount_kobo <> p_amount_kobo OR v_pi.currency <> p_currency THEN
    UPDATE payment_intents SET status = 'amount_mismatch', settled_at = now() WHERE id = v_pi.id;
    UPDATE provider_events SET outcome = 'amount_mismatch' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'amount_mismatch'::text, v_pi.id, v_pi.member_user_id, NULL::date; RETURN;
  END IF;

  SELECT period_days, rules_version INTO v_period, v_rules FROM plans WHERE code = v_pi.plan_code;
  v_grace := (p_grace ->> v_rules)::int;          -- grace days per rule-set version, supplied by the rules engine
  IF v_grace IS NULL THEN RAISE EXCEPTION 'no grace period supplied for rules version %', v_rules; END IF;

  -- Serialise concurrent settlements for one member so two payments cannot both extend from the same date.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_pi.member_user_id::text, 0));
  SELECT * INTO v_pol FROM policies WHERE policies.member_user_id = v_pi.member_user_id FOR UPDATE;

  INSERT INTO ledger_entries(member_user_id, payment_intent_id, entry_type, amount_kobo, currency)
  VALUES (v_pi.member_user_id, v_pi.id, 'contribution', p_amount_kobo, p_currency);

  IF v_pol.id IS NULL THEN
    v_new_through := p_today + v_period;
    INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through)
    VALUES (v_pi.member_user_id, v_rules, p_today, v_new_through);
    v_outcome := 'cover_started';
  ELSIF p_today <= v_pol.paid_through + v_grace THEN
    v_new_through := v_pol.paid_through + v_period;
    UPDATE policies SET paid_through = v_new_through WHERE id = v_pol.id;
    v_outcome := 'cover_extended';
  ELSE
    UPDATE payment_intents SET status = 'held_for_review', settled_at = now() WHERE id = v_pi.id;
    UPDATE provider_events SET outcome = 'held_for_review' WHERE provider = p_provider AND event_key = p_event_key;
    RETURN QUERY SELECT 'held_for_review'::text, v_pi.id, v_pi.member_user_id, v_pol.paid_through; RETURN;
  END IF;

  UPDATE payment_intents SET status = 'succeeded', settled_at = now() WHERE id = v_pi.id;
  UPDATE provider_events SET outcome = v_outcome WHERE provider = p_provider AND event_key = p_event_key;
  RETURN QUERY SELECT v_outcome, v_pi.id, v_pi.member_user_id, v_new_through;
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Provider told us the charge failed: record it, never touch cover.
CREATE OR REPLACE FUNCTION fail_payment(p_provider text, p_event_key text, p_event_type text, p_reference text, p_payload_sha256 text)
RETURNS text AS $$
BEGIN
  INSERT INTO provider_events(provider, event_key, event_type, reference, payload_sha256, outcome)
  VALUES (p_provider, p_event_key, p_event_type, p_reference, p_payload_sha256, 'failed')
  ON CONFLICT (provider, event_key) DO NOTHING;
  IF NOT FOUND THEN RETURN 'duplicate_event'; END IF;
  UPDATE payment_intents SET status = 'failed', settled_at = now() WHERE reference = p_reference AND status = 'initiated';
  RETURN 'failed';
END $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION settle_payment(text,text,text,text,bigint,text,text,jsonb,date), fail_payment(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION settle_payment(text,text,text,text,bigint,text,text,jsonb,date), fail_payment(text,text,text,text,text) TO pontera_app_role;
