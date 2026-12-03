-- bkit:managed webhook-engine@0.1.0
-- Inbound webhook event store (inbox pattern).
--
-- Review this before applying it. `bkit` never runs migrations for you.

CREATE TABLE IF NOT EXISTS webhook_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Which sender this came from. Scopes the dedupe key, so two providers
  -- can both use event id "evt_1" without colliding.
  source          text        NOT NULL,

  -- The sender's own event id. Together with source this is the dedupe key.
  event_id        text        NOT NULL,
  event_type      text        NOT NULL,

  -- The entity this event concerns. Ordering is enforced per resource so an
  -- unrelated resource's backlog never blocks this one.
  resource_id     text,

  -- When the event happened AT THE SENDER. Distinct from received_at: ordering
  -- decisions must use the sender's clock, because our receive order is exactly
  -- what cannot be trusted.
  occurred_at     timestamptz NOT NULL,

  payload         jsonb       NOT NULL,

  status          text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','processing','processed','failed','dead_lettered','superseded')),

  attempts        integer     NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  last_error      text,

  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz
);

-- THE correctness constraint.
--
-- Deduplication depends on this unique index, not on application code. Two
-- concurrent deliveries of the same event both issue INSERT ... ON CONFLICT
-- DO NOTHING; the database decides which one wins. Dropping this index silently
-- breaks the `concurrent-duplicate-safe` invariant without any test failing
-- unless the test runs truly concurrently.
CREATE UNIQUE INDEX IF NOT EXISTS webhook_events_source_event_id_key
  ON webhook_events (source, event_id);

-- Supports claimDueEvents: find due work in sender-order, cheaply.
-- Partial, because processed rows dominate the table over time and are never
-- scanned by the dispatcher.
CREATE INDEX IF NOT EXISTS webhook_events_due_idx
  ON webhook_events (next_attempt_at, occurred_at)
  WHERE status IN ('pending', 'failed');

-- Supports latestProcessedOccurredAt, the out-of-order check.
CREATE INDEX IF NOT EXISTS webhook_events_resource_processed_idx
  ON webhook_events (source, resource_id, occurred_at)
  WHERE status = 'processed';

-- Supports the operational query you will actually run at 3am:
-- "what is stuck in the dead-letter queue?"
CREATE INDEX IF NOT EXISTS webhook_events_dead_lettered_idx
  ON webhook_events (received_at DESC)
  WHERE status = 'dead_lettered';
