// bkit:managed stripe-subscriptions@0.1.0
import {
  DEFAULT_ENTITLEMENT_POLICY,
  UnknownSubscriptionStatusError,
  type EntitlementPolicy,
  type Subscription,
  type SubscriptionStatus,
} from './types';

/**
 * "Does this account have access right now?"
 *
 * A pure function over local state. Invariant
 * `entitlement-check-never-calls-stripe`: this must never make a network call.
 * Entitlement is checked on hot paths — every API request, every page load — so
 * a Stripe call here couples your availability to theirs and adds their latency
 * to every request you serve. Webhooks keep the local projection fresh; this
 * reads it.
 */

export type EntitlementReason =
  | 'active'
  | 'trialing'
  | 'past-due-within-grace'
  | 'cancelled-but-paid-through'
  | 'past-due-grace-expired'
  | 'period-expired'
  | 'never-activated'
  | 'cancelled'
  | 'paused'
  | 'no-subscription';

export interface Entitlement {
  granted: boolean;
  reason: EntitlementReason;
  /** When access lapses, if it is currently granted and time-bounded. */
  until: Date | null;
}

/** Statuses where the customer has never successfully paid. */
const NEVER_ACTIVATED: ReadonlySet<SubscriptionStatus> = new Set([
  'incomplete',
  'incomplete_expired',
]);

const KNOWN_STATUSES: ReadonlySet<string> = new Set<SubscriptionStatus>([
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
]);

export function hasEntitlement(
  subscription: Subscription | null,
  options: { now?: Date; policy?: EntitlementPolicy } = {},
): Entitlement {
  const now = options.now ?? new Date();
  const policy = options.policy ?? DEFAULT_ENTITLEMENT_POLICY;

  if (!subscription) {
    return { granted: false, reason: 'no-subscription', until: null };
  }

  // Fail closed on an unrecognised status. Stripe adds statuses over time
  // (`paused` arrived years after the others); silently treating an unknown
  // one as "active" would hand out free access, and as "inactive" would lock
  // out paying customers. Neither default is safe, so refuse to guess.
  if (!KNOWN_STATUSES.has(subscription.status)) {
    throw new UnknownSubscriptionStatusError(subscription.status);
  }

  if (NEVER_ACTIVATED.has(subscription.status)) {
    return { granted: false, reason: 'never-activated', until: null };
  }

  if (subscription.status === 'canceled' || subscription.status === 'unpaid') {
    return { granted: false, reason: 'cancelled', until: null };
  }

  if (subscription.status === 'paused') {
    return { granted: false, reason: 'paused', until: null };
  }

  if (subscription.status === 'trialing') {
    const trialEnd = subscription.trialEnd ?? subscription.currentPeriodEnd;
    if (trialEnd.getTime() <= now.getTime()) {
      // The trial lapsed and no webhook has moved us on yet. Deny rather than
      // extend: webhook delivery is not instantaneous, and a trial that
      // silently keeps working is a revenue leak.
      return { granted: false, reason: 'period-expired', until: null };
    }
    return { granted: true, reason: 'trialing', until: trialEnd };
  }

  if (subscription.status === 'past_due') {
    // Invariant `past-due-has-bounded-grace`. Stripe retries a failed payment
    // over several days; cutting access instantly churns customers whose card
    // merely expired. The grace is bounded so it cannot become free service.
    const graceEnds = new Date(
      subscription.currentPeriodEnd.getTime() + policy.pastDueGraceMs,
    );
    if (now.getTime() < graceEnds.getTime()) {
      return { granted: true, reason: 'past-due-within-grace', until: graceEnds };
    }
    return { granted: false, reason: 'past-due-grace-expired', until: null };
  }

  // status === 'active'
  if (subscription.currentPeriodEnd.getTime() <= now.getTime()) {
    return { granted: false, reason: 'period-expired', until: null };
  }

  // Invariant `cancellation-at-period-end-retains-access`. The customer has
  // paid through currentPeriodEnd. Revoking now would take back time they
  // already bought — and Stripe will send `customer.subscription.deleted`
  // when the period actually ends.
  if (subscription.cancelAtPeriodEnd) {
    return {
      granted: true,
      reason: 'cancelled-but-paid-through',
      until: subscription.currentPeriodEnd,
    };
  }

  return { granted: true, reason: 'active', until: subscription.currentPeriodEnd };
}

/** Convenience wrapper for call sites that only need the boolean. */
export function isEntitled(
  subscription: Subscription | null,
  options: { now?: Date; policy?: EntitlementPolicy } = {},
): boolean {
  return hasEntitlement(subscription, options).granted;
}
