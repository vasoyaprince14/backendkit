// bkit:managed stripe-subscriptions@0.1.0

/**
 * Stripe's subscription statuses, verbatim.
 *
 * Deliberately NOT collapsed into a local enum like 'active' | 'inactive'.
 * Collapsing loses the distinction between `incomplete` (first payment never
 * succeeded — grant nothing) and `past_due` (was paying, card just failed —
 * usually worth a grace period). Teams that collapse early invariably
 * rediscover the difference through a support ticket.
 */
export type SubscriptionStatus =
  | 'incomplete'
  | 'incomplete_expired'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'paused';

/** Local projection of a Stripe subscription. */
export interface Subscription {
  /** Stripe's subscription id (sub_...). The primary key — we do not mint our own. */
  id: string;
  /** Your user/tenant id. */
  accountId: string;
  stripeCustomerId: string;
  status: SubscriptionStatus;
  priceId: string;
  /** Access runs until here even after cancellation is scheduled. */
  currentPeriodEnd: Date;
  /**
   * True when the customer cancelled but has paid through the period.
   * Status stays `active` — revoking access now would be stealing time
   * they already paid for.
   */
  cancelAtPeriodEnd: boolean;
  trialEnd: Date | null;
  /**
   * When the Stripe event that produced this row occurred. Guards against a
   * stale write overwriting newer state, including from reconciliation.
   */
  appliedAt: Date;
}

/** The subset of Stripe's subscription object this component reads. */
export interface StripeSubscriptionObject {
  id: string;
  customer: string | { id: string };
  status: string;
  current_period_end: number;
  cancel_at_period_end?: boolean;
  trial_end?: number | null;
  items?: { data?: Array<{ price?: { id?: string } }> };
  metadata?: Record<string, string>;
}

export interface EntitlementPolicy {
  /**
   * How long access survives `past_due`. Stripe retries a failed payment for
   * days; cutting access on the first failure churns customers whose card
   * simply expired.
   */
  pastDueGraceMs: number;
}

export const DEFAULT_ENTITLEMENT_POLICY: EntitlementPolicy = {
  pastDueGraceMs: 3 * 24 * 60 * 60 * 1000, // 3 days
};

export class UnknownSubscriptionStatusError extends Error {
  constructor(readonly status: string) {
    super(
      `Stripe reported subscription status "${status}", which this component ` +
        `does not know. Refusing to guess whether it grants access.`,
    );
    this.name = 'UnknownSubscriptionStatusError';
  }
}
