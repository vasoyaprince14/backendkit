-- bkit:managed stripe-subscriptions@0.1.0
-- Local projection of Stripe subscriptions.
--
-- Review before applying. `bkit` never runs migrations for you.

-- One Stripe customer per account.
--
-- THE constraint behind `customer-created-once`. Two concurrent checkout
-- requests both try to insert; the database admits one. Without it an account
-- can acquire two Stripe customers, splitting its billing history in a way
-- that is painful to merge and invisible to any customer-scoped query.
CREATE TABLE IF NOT EXISTS billing_customers (
  account_id          text        PRIMARY KEY,
  stripe_customer_id  text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Also unique in the other direction: one Stripe customer must not be shared
-- by two accounts, or entitlement leaks across tenants.
CREATE UNIQUE INDEX IF NOT EXISTS billing_customers_stripe_id_key
  ON billing_customers (stripe_customer_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  -- Stripe's id, not one we mint. Local ids would need their own mapping
  -- table and give nothing in return.
  id                     text        PRIMARY KEY,

  account_id             text        NOT NULL,
  stripe_customer_id     text        NOT NULL,

  -- Stripe's status verbatim. Deliberately not collapsed to a boolean:
  -- `incomplete` (never paid) and `past_due` (card just failed) call for
  -- different treatment, and that distinction cannot be recovered once lost.
  status                 text        NOT NULL,

  price_id               text        NOT NULL,
  current_period_end     timestamptz NOT NULL,
  cancel_at_period_end   boolean     NOT NULL DEFAULT false,
  trial_end              timestamptz,

  -- When the Stripe event behind this row occurred. The staleness guard
  -- compares against this, so an out-of-order write cannot revert state.
  applied_at             timestamptz NOT NULL,

  -- When we last wrote the row, for picking reconciliation candidates.
  -- Distinct from applied_at: a reconciliation pass that confirms no change
  -- still refreshes this.
  refreshed_at           timestamptz NOT NULL DEFAULT now(),

  created_at             timestamptz NOT NULL DEFAULT now()
);

-- Entitlement checks run on hot paths and are always scoped by account.
CREATE INDEX IF NOT EXISTS subscriptions_account_idx
  ON subscriptions (account_id, current_period_end DESC);

-- Supports findStale: reconciliation only ever scans subscriptions that could
-- still change, so terminal ones are excluded and the index stays small.
CREATE INDEX IF NOT EXISTS subscriptions_reconcile_idx
  ON subscriptions (refreshed_at)
  WHERE status NOT IN ('canceled', 'incomplete_expired');

CREATE INDEX IF NOT EXISTS subscriptions_customer_idx
  ON subscriptions (stripe_customer_id);
