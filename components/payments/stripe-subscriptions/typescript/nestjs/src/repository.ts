// bkit:managed stripe-subscriptions@0.1.0
import type { Subscription } from './types';

/**
 * Storage contract.
 *
 * As with webhook-engine, this is an interface so the component is not married
 * to an ORM. Two methods carry correctness weight:
 *
 * - `upsertIfNewer` must apply the staleness check ATOMICALLY, in the same
 *   statement as the write. Reading, comparing in application code, then
 *   writing is a race between two concurrent handlers.
 * - `linkCustomer` must rely on a unique constraint so one account cannot end
 *   up with two Stripe customers.
 */
export interface SubscriptionRepository {
  /**
   * Write the projection only if it is not older than what is stored.
   * Returns the row in force afterwards, and whether this call changed it.
   */
  upsertIfNewer(
    subscription: Subscription,
  ): Promise<{ applied: boolean; current: Subscription }>;

  findById(subscriptionId: string): Promise<Subscription | null>;

  /** The subscription that currently governs an account's access, if any. */
  findActiveForAccount(accountId: string): Promise<Subscription | null>;

  listByAccount(accountId: string): Promise<Subscription[]>;

  /**
   * Record the account <-> Stripe customer mapping, returning the id already
   * stored if one exists. Must be atomic: see `customer-created-once`.
   */
  linkCustomer(accountId: string, stripeCustomerId: string): Promise<string>;

  findCustomerId(accountId: string): Promise<string | null>;

  /** Subscriptions not refreshed since `before` — reconciliation candidates. */
  findStale(before: Date, limit: number): Promise<Subscription[]>;
}
