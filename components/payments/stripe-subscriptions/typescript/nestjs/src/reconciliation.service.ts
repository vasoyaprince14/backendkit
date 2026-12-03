// bkit:managed stripe-subscriptions@0.1.0
import { projectSubscription } from './projection';
import type { SubscriptionRepository } from './repository';
import type { StripeSubscriptionObject } from './types';

/**
 * Periodic reconciliation against the Stripe API.
 *
 * Invariant `reconciliation-closes-webhook-gaps`. Webhooks are not a reliable
 * transport on their own: an endpoint can be down past Stripe's retry window,
 * a signing secret can be rotated badly, a deploy can 500 for an hour. Every
 * one of those silently leaves local state wrong — a customer who cancelled
 * still has access, or a customer who paid does not.
 *
 * Nothing in the webhook path can detect this, because the symptom is an event
 * that never arrived. Only a pull can.
 *
 * This is the piece most implementations skip, and the reason "our billing
 * state drifts and we don't know why" is such a common report.
 */

export interface StripeSubscriptionClient {
  subscriptions: {
    retrieve(id: string): Promise<StripeSubscriptionObject & { object?: string }>;
  };
}

export interface ReconciliationSummary {
  checked: number;
  corrected: number;
  unchanged: number;
  failed: number;
  /** Subscriptions Stripe no longer knows about. */
  missing: number;
}

export class ReconciliationService {
  private readonly stripe: StripeSubscriptionClient;
  private readonly repository: SubscriptionRepository;
  private readonly onDrift?: (drift: {
    subscriptionId: string;
    was: string;
    now: string;
  }) => void;

  constructor(
    stripe: StripeSubscriptionClient,
    repository: SubscriptionRepository,
    onDrift?: (drift: { subscriptionId: string; was: string; now: string }) => void,
  ) {
    this.stripe = stripe;
    this.repository = repository;
    this.onDrift = onDrift;
  }

  /**
   * Refresh subscriptions untouched since `staleAfter`.
   *
   * Runs on a schedule (hourly is usually plenty). Keep `limit` modest: this
   * makes one API call per subscription and Stripe rate-limits.
   */
  async reconcile(options: {
    staleAfter: Date;
    limit?: number;
    now?: () => Date;
  }): Promise<ReconciliationSummary> {
    const limit = options.limit ?? 100;
    const now = options.now ?? (() => new Date());

    const summary: ReconciliationSummary = {
      checked: 0,
      corrected: 0,
      unchanged: 0,
      failed: 0,
      missing: 0,
    };

    const stale = await this.repository.findStale(options.staleAfter, limit);

    for (const local of stale) {
      summary.checked += 1;

      let remote: StripeSubscriptionObject;
      try {
        remote = await this.stripe.subscriptions.retrieve(local.id);
      } catch (error) {
        // One unreachable subscription must not abort the whole pass; the
        // next run retries it. Reconciliation is a safety net, and a safety
        // net that stops at the first snag is not one.
        summary.failed += 1;
        continue;
      }

      if (!remote?.id) {
        summary.missing += 1;
        continue;
      }

      // Stamped with the time of the PULL, not of any event. This is current
      // truth read directly from Stripe, so it is by definition at least as
      // new as anything a webhook could have delivered before now.
      const projected = projectSubscription(remote, {
        accountId: local.accountId,
        occurredAt: now(),
      });

      const { applied, current } = await this.repository.upsertIfNewer(projected);

      if (applied && current.status !== local.status) {
        summary.corrected += 1;
        // Worth alerting on. Steady drift means webhook delivery is broken,
        // and reconciliation is masking it rather than fixing the cause.
        this.onDrift?.({
          subscriptionId: local.id,
          was: local.status,
          now: current.status,
        });
      } else {
        summary.unchanged += 1;
      }
    }

    return summary;
  }
}
