// bkit:managed stripe-subscriptions@0.1.0
import { shouldApply } from '../projection';
import type { SubscriptionRepository } from '../repository';
import type { Subscription } from '../types';

/**
 * In-memory repository for unit tests.
 *
 * Models the properties the real store guarantees: `upsertIfNewer` evaluates
 * staleness atomically with the write, and `linkCustomer` arbitrates on a
 * unique constraint. As with webhook-engine's fake, this proves the *callers*
 * never do their own check-then-write — it cannot prove the SQL is correct.
 * That is what the integration suite is for.
 */
export class FakeSubscriptionRepository implements SubscriptionRepository {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly customers = new Map<string, string>();
  private readonly refreshedAt = new Map<string, Date>();

  /** Set by tests to interleave concurrent callers at the await point. */
  writeDelay = 0;

  now: () => Date = () => new Date();

  async upsertIfNewer(
    subscription: Subscription,
  ): Promise<{ applied: boolean; current: Subscription }> {
    if (this.writeDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.writeDelay));
    }

    // Synchronous from here: no interleaving between the staleness check and
    // the write, mirroring the WHERE clause on the real ON CONFLICT.
    const existing = this.subscriptions.get(subscription.id) ?? null;
    const decision = shouldApply(subscription, existing);

    if (!decision.apply) {
      return { applied: false, current: existing! };
    }

    this.subscriptions.set(subscription.id, subscription);
    this.refreshedAt.set(subscription.id, this.now());
    return { applied: true, current: subscription };
  }

  async findById(subscriptionId: string): Promise<Subscription | null> {
    return this.subscriptions.get(subscriptionId) ?? null;
  }

  async findActiveForAccount(accountId: string): Promise<Subscription | null> {
    const rank = (status: string) =>
      status === 'active' || status === 'trialing'
        ? 0
        : status === 'past_due'
          ? 1
          : status === 'paused'
            ? 2
            : 3;

    const candidates = [...this.subscriptions.values()]
      .filter((s) => s.accountId === accountId)
      .sort(
        (a, b) =>
          rank(a.status) - rank(b.status) ||
          b.currentPeriodEnd.getTime() - a.currentPeriodEnd.getTime(),
      );
    return candidates[0] ?? null;
  }

  async listByAccount(accountId: string): Promise<Subscription[]> {
    return [...this.subscriptions.values()].filter((s) => s.accountId === accountId);
  }

  async linkCustomer(accountId: string, stripeCustomerId: string): Promise<string> {
    if (this.writeDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.writeDelay));
    }
    // Atomic from here, like INSERT ... ON CONFLICT DO NOTHING.
    const existing = this.customers.get(accountId);
    if (existing) return existing;

    this.customers.set(accountId, stripeCustomerId);
    return stripeCustomerId;
  }

  async findCustomerId(accountId: string): Promise<string | null> {
    return this.customers.get(accountId) ?? null;
  }

  async findStale(before: Date, limit: number): Promise<Subscription[]> {
    return [...this.subscriptions.values()]
      .filter((s) => s.status !== 'canceled' && s.status !== 'incomplete_expired')
      .filter((s) => (this.refreshedAt.get(s.id) ?? new Date(0)) < before)
      .slice(0, limit);
  }

  // --- test helpers -----------------------------------------------------

  seed(subscription: Subscription, refreshedAt = new Date(0)): void {
    this.subscriptions.set(subscription.id, subscription);
    this.refreshedAt.set(subscription.id, refreshedAt);
  }

  all(): Subscription[] {
    return [...this.subscriptions.values()];
  }

  customerCount(): number {
    return this.customers.size;
  }
}
