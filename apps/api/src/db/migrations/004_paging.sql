-- 004: paging. Outbox retry/lease/dead-letter, notification delivery records, overdue red-flag escalation.
-- Traceability: SDS 4 (outbox, queues), 5 (Notifications: delivery status, retry), 11.5 (page queue owner and
-- Medical Director on overdue red flag), 12.1; finding F-45.

ALTER TABLE outbox_events
  ADD COLUMN attempts        int NOT NULL DEFAULT 0,
  ADD COLUMN last_error      text,
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),   -- also acts as the processing lease
  ADD COLUMN dead_at         timestamptz;                           -- gave up: visible, audited, never silent
DROP INDEX IF EXISTS outbox_unprocessed_idx;
CREATE INDEX outbox_due_idx ON outbox_events(next_attempt_at) WHERE processed_at IS NULL AND dead_at IS NULL;

ALTER TABLE red_flag_events
  ADD COLUMN escalated_at     timestamptz,
  ADD COLUMN escalation_count int NOT NULL DEFAULT 0;

-- One row per (event, recipient, template). Holds delivery status only: no phone number, no message content.
CREATE TABLE notifications (
  id          bigserial PRIMARY KEY,
  dedupe_key  text NOT NULL UNIQUE,                 -- makes retries and double runs safe (at-least-once delivery)
  user_id     uuid NOT NULL REFERENCES users(id),
  template    text NOT NULL,
  channel     text NOT NULL,                        -- sms | push | whatsapp | none
  status      text NOT NULL CHECK (status IN ('sent','sent_not_live','failed','skipped_no_channel')),
  error       text,
  attempts    int NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications(user_id, created_at DESC);
GRANT SELECT, INSERT, UPDATE ON notifications TO pontera_app_role;
GRANT USAGE ON SEQUENCE notifications_id_seq TO pontera_app_role;   -- new sequences are not covered by the grant in 001

-- The background worker has no signed-in user, so it cannot pass the clinical-role row policies on
-- red_flag_events (and must not be able to). These two narrow SECURITY DEFINER functions are the only way the
-- worker touches that table: they return ids only (no complaint text) and can only mark escalation state.
CREATE OR REPLACE FUNCTION worker_claim_overdue_red_flags(repeat_minutes int, max_count int)
RETURNS TABLE(id uuid, escalation_count int) AS $$
  UPDATE red_flag_events e
     SET escalated_at = now(), escalation_count = e.escalation_count + 1
   WHERE e.acknowledged_at IS NULL AND e.response_due_at < now() AND e.escalation_count < max_count
     AND (e.escalated_at IS NULL OR e.escalated_at < now() - make_interval(mins => repeat_minutes))
  RETURNING e.id, e.escalation_count
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

-- If nobody could be reached, release the claim so the very next tick tries again.
CREATE OR REPLACE FUNCTION worker_unclaim_red_flag(event_id uuid) RETURNS void AS $$
  UPDATE red_flag_events SET escalated_at = NULL, escalation_count = GREATEST(escalation_count - 1, 0)
   WHERE id = event_id AND acknowledged_at IS NULL
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION worker_claim_overdue_red_flags(int, int), worker_unclaim_red_flag(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_claim_overdue_red_flags(int, int), worker_unclaim_red_flag(uuid) TO pontera_app_role;
