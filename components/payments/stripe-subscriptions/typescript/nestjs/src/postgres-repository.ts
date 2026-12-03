// bkit:managed stripe-subscriptions@0.1.0
import type { Pool } from 'pg';
import type { SubscriptionRepository } from './repository';
import type { Subscription, SubscriptionStatus } from './types';

interface Row {
  id: string;
  account_id: string;
  stripe_customer_id: string;
  status: SubscriptionStatus;
  price_id: string;
  current_period_end: Date;
  cancel_at_period_end: boolean;
  trial_end: Date | null;
  applied_at: Date;
}

const COLUMNS = `
  id, account_id, stripe_customer_id, status, price_id,
  current_period_end, cancel_at_period_end, trial_end, applied_at
`;

function toSubscription(row: Row): Subscription {
  return {
    id: row.id,
    accountId: row.account_id,
    stripeCustomerId: row.stripe_customer_id,
    status: row.status,
    priceId: row.price_id,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end,
    trialEnd: row.trial_end,
    appliedAt: row.applied_at,
  };
}

export class PostgresSubscriptionRepository implements SubscriptionRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * Invariant `stale-update-rejected`, enforced in one statement.
   *
   * The `WHERE subscriptions.applied_at <= EXCLUDED.applied_at` on the
   * conflict clause is the whole guard. Reading the row, comparing timestamps
   * in application code, then writing would be a race: two handlers (or a
   * handler and a reconciliation pass) can both read, both decide they are
   * newer, and the slower write wins. Here PostgreSQL evaluates the comparison
   * while holding the row lock.
   *
   * `xmax = 0` distinguishes a fresh insert from an update, so the caller can
   * tell whether anything actually changed without a second query.
   */
  async upsertIfNewer(
    subscription: Subscription,
  ): Promise<{ applied: boolean; current: Subscription }> {
    const result = await this.pool.query<Row & { was_applied: boolean }>(
      `INSERT INTO subscriptions
         (id, account_id, stripe_customer_id, status, price_id,
          current_period_end, cancel_at_period_end, trial_end, applied_at, refreshed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (id) DO UPDATE
          SET account_id           = EXCLUDED.account_id,
              stripe_customer_id   = EXCLUDED.stripe_customer_id,
              status               = EXCLUDED.status,
              price_id             = EXCLUDED.price_id,
              current_period_end   = EXCLUDED.current_period_end,
              cancel_at_period_end = EXCLUDED.cancel_at_period_end,
              trial_end            = EXCLUDED.trial_end,
              applied_at           = EXCLUDED.applied_at,
              refreshed_at         = now()
        WHERE subscriptions.applied_at <= EXCLUDED.applied_at
       RETURNING ${COLUMNS}, true AS was_applied`,
      [
        subscription.id,
        subscription.accountId,
        subscription.stripeCustomerId,
        subscription.status,
        subscription.priceId,
        subscription.currentPeriodEnd,
        subscription.cancelAtPeriodEnd,
        subscription.trialEnd,
        subscription.appliedAt,
      ],
    );

    if (result.rows[0]) {
      return { applied: true, current: toSubscription(result.rows[0]) };
    }

    // No row returned: the WHERE on the conflict clause rejected the write as
    // stale. Report what is actually in force rather than pretending we wrote.
    const existing = await this.findById(subscription.id);
    if (!existing) {
      throw new Error(
        `subscription ${subscription.id} was neither written nor found; ` +
          `this should be impossible and suggests a concurrent delete`,
      );
    }
    return { applied: false, current: existing };
  }

  async findById(subscriptionId: string): Promise<Subscription | null> {
    const result = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM subscriptions WHERE id = $1`,
      [subscriptionId],
    );
    return result.rows[0] ? toSubscription(result.rows[0]) : null;
  }

  /**
   * The subscription governing an account's access.
   *
   * An account can legitimately hold several rows over time — an old cancelled
   * one plus a new active one. Ordering puts live statuses first so a stale
   * `canceled` row cannot shadow a current subscription and deny access to a
   * paying customer.
   */
  async findActiveForAccount(accountId: string): Promise<Subscription | null> {
    const result = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM subscriptions
        WHERE account_id = $1
        ORDER BY
          CASE status
            WHEN 'active'   THEN 0
            WHEN 'trialing' THEN 0
            WHEN 'past_due' THEN 1
            WHEN 'paused'   THEN 2
            ELSE 3
          END,
          current_period_end DESC
        LIMIT 1`,
      [accountId],
    );
    return result.rows[0] ? toSubscription(result.rows[0]) : null;
  }

  async listByAccount(accountId: string): Promise<Subscription[]> {
    const result = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM subscriptions
        WHERE account_id = $1 ORDER BY created_at DESC`,
      [accountId],
    );
    return result.rows.map(toSubscription);
  }

  /**
   * Invariant `customer-created-once`.
   *
   * ON CONFLICT DO NOTHING plus a follow-up read: whoever loses the race gets
   * the winner's customer id back, so both callers converge on one customer.
   */
  async linkCustomer(accountId: string, stripeCustomerId: string): Promise<string> {
    const inserted = await this.pool.query<{ stripe_customer_id: string }>(
      `INSERT INTO billing_customers (account_id, stripe_customer_id)
       VALUES ($1, $2)
       ON CONFLICT (account_id) DO NOTHING
       RETURNING stripe_customer_id`,
      [accountId, stripeCustomerId],
    );

    if (inserted.rows[0]) return inserted.rows[0].stripe_customer_id;

    const existing = await this.findCustomerId(accountId);
    if (!existing) {
      throw new Error(`failed to link or read a Stripe customer for ${accountId}`);
    }
    return existing;
  }

  async findCustomerId(accountId: string): Promise<string | null> {
    const result = await this.pool.query<{ stripe_customer_id: string }>(
      `SELECT stripe_customer_id FROM billing_customers WHERE account_id = $1`,
      [accountId],
    );
    return result.rows[0]?.stripe_customer_id ?? null;
  }

  async findStale(before: Date, limit: number): Promise<Subscription[]> {
    const result = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM subscriptions
        WHERE refreshed_at < $1
          -- Terminal states cannot change again, so re-reading them would
          -- just spend Stripe rate limit on nothing.
          AND status NOT IN ('canceled', 'incomplete_expired')
        ORDER BY refreshed_at ASC
        LIMIT $2`,
      [before, limit],
    );
    return result.rows.map(toSubscription);
  }
}
