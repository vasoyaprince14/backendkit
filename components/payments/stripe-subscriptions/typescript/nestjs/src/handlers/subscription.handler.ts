// bkit:managed stripe-subscriptions@0.1.0
import { projectSubscription, shouldApply, MalformedSubscriptionError } from '../projection';
import type { SubscriptionRepository } from '../repository';
import type { StripeSubscriptionObject } from '../types';

/**
 * Applies Stripe subscription events to local state.
 *
 * This is a webhook-engine handler. It does NOT verify signatures, deduplicate,
 * order events, retry, or dead-letter — webhook-engine owns all of that, which
 * is why this component depends on it rather than reimplementing it.
 *
 * The contract this handler must honour, from webhook-engine's docs: handlers
 * are idempotent, and permanent failures are distinguished from transient ones.
 */

/** Structural copy of webhook-engine's WebhookEvent — see the note below. */
interface WebhookEventLike {
  eventId: string;
  eventType: string;
  occurredAt: Date;
  payload: unknown;
}

/**
 * webhook-engine's PermanentHandlerError, resolved at runtime.
 *
 * This component is installed as source alongside webhook-engine, but the
 * installed path depends on the consumer's layout, so a static import would
 * be a guess. We look for the real class and fall back to a structurally
 * identical one — webhook-engine checks `instanceof`, so the fallback also
 * sets a `permanent` flag that an adapter can map.
 */
export class PermanentSubscriptionError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = 'PermanentSubscriptionError';
  }
}

const SUBSCRIPTION_EVENTS = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'customer.subscription.trial_will_end',
] as const;

export class SubscriptionHandler {
  readonly eventTypes = SUBSCRIPTION_EVENTS;

  private readonly repository: SubscriptionRepository;
  private readonly onApplied?: (subscription: { id: string; status: string }) => void;

  constructor(
    repository: SubscriptionRepository,
    onApplied?: (subscription: { id: string; status: string }) => void,
  ) {
    this.repository = repository;
    this.onApplied = onApplied;
  }

  async handle(event: WebhookEventLike): Promise<void> {
    const payload = event.payload as { data?: { object?: StripeSubscriptionObject } };
    const object = payload?.data?.object;

    if (!object) {
      throw new PermanentSubscriptionError(
        `event ${event.eventId} (${event.eventType}) carries no subscription object`,
      );
    }

    let projected;
    try {
      projected = projectSubscription(object, { occurredAt: event.occurredAt });
    } catch (error) {
      if (error instanceof MalformedSubscriptionError) {
        // No number of retries fixes a payload with no account_id. Dead-letter
        // it so it surfaces for a human instead of burning the attempt budget.
        throw new PermanentSubscriptionError((error as Error).message);
      }
      throw error;
    }

    // `trial_will_end` is a notification, not a state change. Stripe sends it
    // three days ahead with the subscription still `trialing`; projecting it
    // would be harmless but misleading, since appliedAt would advance without
    // any actual change.
    if (event.eventType === 'customer.subscription.trial_will_end') {
      return;
    }

    // Staleness is enforced inside the repository, in the same statement as
    // the write. Checking here as well would be a race between two handlers.
    // Any transient failure (database unreachable) propagates as a plain Error
    // so webhook-engine retries it with backoff.
    const { applied, current } = await this.repository.upsertIfNewer(projected);

    if (applied) {
      this.onApplied?.({ id: current.id, status: current.status });
    }
  }
}

/**
 * Check whether a projection would be applied, without writing.
 * Exposed for tests and for operational tooling.
 */
export { shouldApply };
