// bkit:managed stripe-subscriptions@0.1.0
import type {
  Subscription,
  SubscriptionStatus,
  StripeSubscriptionObject,
} from './types';

/**
 * Turn a Stripe subscription object into local state.
 *
 * Invariant `subscription-state-is-derived-not-accumulated`: every field is
 * read from the payload, never computed from the previous local row. This is
 * what makes the handler safely re-runnable — the webhook engine guarantees
 * at-least-once delivery to a handler, so any read-modify-write here
 * ("increment seats", "add a month") corrupts state on the first retry.
 *
 * Writing this as a pure function is deliberate: it makes the rule mechanical
 * rather than a convention someone has to remember.
 */

export class MalformedSubscriptionError extends Error {
  constructor(message: string) {
    super(`Stripe subscription payload is unusable: ${message}`);
    this.name = 'MalformedSubscriptionError';
  }
}

function customerId(customer: StripeSubscriptionObject['customer']): string {
  // Stripe returns either an id string or an expanded object depending on the
  // request. Handle both rather than depending on expansion settings that a
  // future caller may change.
  const id = typeof customer === 'string' ? customer : customer?.id;
  if (!id) throw new MalformedSubscriptionError('no customer id');
  return id;
}

function priceId(object: StripeSubscriptionObject): string {
  const id = object.items?.data?.[0]?.price?.id;
  if (!id) {
    throw new MalformedSubscriptionError(
      `subscription ${object.id} has no price on its first line item`,
    );
  }
  return id;
}

/** Stripe sends seconds; JavaScript wants milliseconds. */
function toDate(seconds: number | null | undefined): Date | null {
  if (seconds === null || seconds === undefined) return null;
  return new Date(seconds * 1000);
}

export interface ProjectOptions {
  /**
   * Your account id. Read from subscription metadata when absent — which is
   * why checkout must set it. See `CheckoutService`.
   */
  accountId?: string;
  /** When the originating Stripe event occurred. Used for staleness checks. */
  occurredAt: Date;
}

export function projectSubscription(
  object: StripeSubscriptionObject,
  options: ProjectOptions,
): Subscription {
  if (!object?.id) throw new MalformedSubscriptionError('no subscription id');

  const accountId = options.accountId ?? object.metadata?.['account_id'];
  if (!accountId) {
    // Without this link the subscription cannot be attached to anyone. Failing
    // loudly here is far better than writing an orphaned row that silently
    // grants nobody access and is painful to reconcile later.
    throw new MalformedSubscriptionError(
      `subscription ${object.id} has no account_id in metadata and none was supplied. ` +
        `Set metadata.account_id when creating the checkout session.`,
    );
  }

  const currentPeriodEnd = toDate(object.current_period_end);
  if (!currentPeriodEnd) {
    throw new MalformedSubscriptionError(
      `subscription ${object.id} has no current_period_end`,
    );
  }

  return {
    id: object.id,
    accountId,
    stripeCustomerId: customerId(object.customer),
    // Cast, not validate: `hasEntitlement` is the single place that decides
    // what a status means, and it throws on anything it does not recognise.
    // Validating here too would mean two places to update when Stripe adds one.
    status: object.status as SubscriptionStatus,
    priceId: priceId(object),
    currentPeriodEnd,
    cancelAtPeriodEnd: object.cancel_at_period_end ?? false,
    trialEnd: toDate(object.trial_end),
    appliedAt: options.occurredAt,
  };
}

/**
 * Should this projection be written over what is already stored?
 *
 * Invariant `stale-update-rejected`. The webhook engine orders events per
 * resource, but this component has a second ingress the engine never sees:
 * reconciliation reads straight from the Stripe API. Without this check, a
 * reconciliation pass that started before a webhook arrived can finish after
 * it and write older state over newer.
 */
export function shouldApply(
  incoming: Subscription,
  existing: Subscription | null,
): { apply: boolean; reason: string } {
  if (!existing) return { apply: true, reason: 'no existing row' };

  if (incoming.appliedAt.getTime() > existing.appliedAt.getTime()) {
    return { apply: true, reason: 'newer than stored state' };
  }

  if (incoming.appliedAt.getTime() === existing.appliedAt.getTime()) {
    // Same instant: a redelivery of an event already applied. Writing again is
    // harmless because the projection is absolute, so allow it and stay
    // idempotent rather than failing a legitimate retry.
    return { apply: true, reason: 'same instant; projection is idempotent' };
  }

  return {
    apply: false,
    reason:
      `incoming state occurred at ${incoming.appliedAt.toISOString()} but ` +
      `${existing.appliedAt.toISOString()} is already applied`,
  };
}
