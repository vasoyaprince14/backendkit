// bkit:managed webhook-engine@0.1.0 (editable — replace this with your own handler)
import { PermanentHandlerError, type WebhookEvent, type WebhookHandler } from '../types';

/**
 * A worked example. Delete it once you have your own handlers.
 *
 * It exists to demonstrate the two things that are easy to get wrong:
 *
 * 1. Handlers must be IDEMPOTENT. The engine guarantees each event reaches a
 *    handler once, but a handler that throws partway through is re-run from
 *    the beginning. Write "set state to X", not "increment by one".
 *
 * 2. Distinguish permanent from transient failures. Throwing a plain Error
 *    schedules a backed-off retry. Throwing PermanentHandlerError dead-letters
 *    immediately — use it when no number of retries could help.
 */
export class ExampleSubscriptionHandler implements WebhookHandler {
  readonly eventTypes = [
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
  ] as const;

  async handle(event: WebhookEvent): Promise<void> {
    const payload = event.payload as { data?: { object?: Record<string, unknown> } };
    const subscription = payload?.data?.object;

    if (!subscription || typeof subscription['id'] !== 'string') {
      // No retry will ever fix a payload that does not contain a subscription.
      throw new PermanentHandlerError(
        `event ${event.eventId} (${event.eventType}) has no subscription object`,
      );
    }

    // Idempotent by construction: this is an absolute assignment derived from
    // the event, not a read-modify-write of existing state.
    //
    //   await this.subscriptions.upsert({
    //     id: subscription.id,
    //     status: subscription.status,
    //     currentPeriodEnd: subscription.current_period_end,
    //   });
    //
    // A transient failure (database unreachable) should propagate as a normal
    // Error so the engine retries it with backoff.
  }
}
