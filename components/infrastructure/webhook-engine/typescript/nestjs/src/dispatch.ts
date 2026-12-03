// bkit:managed webhook-engine@0.1.0
import { nextRetryDelayMs, shouldDeadLetter, type BackoffOptions } from './backoff';
import type { WebhookRepository } from './repository';
import { PermanentHandlerError, type WebhookEvent, type WebhookHandler } from './types';

/**
 * The processing path: claim due events, enforce ordering, run handlers,
 * retry or dead-letter.
 *
 * Runs independently of the HTTP request that delivered the event, which is
 * what allows the ingest path to acknowledge immediately.
 */

export interface DispatcherOptions {
  repository: WebhookRepository;
  handlers: readonly WebhookHandler[];
  maxAttempts?: number;
  batchSize?: number;
  backoff?: BackoffOptions;
  now?: () => number;
  onEvent?: (event: {
    level: 'info' | 'warn' | 'error';
    message: string;
    data: unknown;
  }) => void;
}

export interface DispatchSummary {
  claimed: number;
  processed: number;
  retried: number;
  deadLettered: number;
  superseded: number;
}

export class WebhookDispatcher {
  private readonly handlersByType = new Map<string, WebhookHandler[]>();
  // See the note in ingest.ts: explicit assignment keeps this file runnable
  // under Node's native type stripping.
  private readonly options: DispatcherOptions;

  constructor(options: DispatcherOptions) {
    this.options = options;
    for (const handler of options.handlers) {
      for (const eventType of handler.eventTypes) {
        const existing = this.handlersByType.get(eventType) ?? [];
        existing.push(handler);
        this.handlersByType.set(eventType, existing);
      }
    }
  }

  /** Process one batch. Call on an interval, or from a queue worker. */
  async processBatch(): Promise<DispatchSummary> {
    const { repository, batchSize = 20, now = () => Date.now() } = this.options;
    const summary: DispatchSummary = {
      claimed: 0,
      processed: 0,
      retried: 0,
      deadLettered: 0,
      superseded: 0,
    };

    // No timestamp is passed: the store decides what is due using its own
    // clock, so app-server drift cannot stall or prematurely release events.
    const events = await repository.claimDueEvents(batchSize);
    summary.claimed = events.length;

    for (const event of events) {
      const outcome = await this.processOne(event);
      summary[outcome] += 1;
    }

    return summary;
  }

  private async processOne(
    event: WebhookEvent,
  ): Promise<'processed' | 'retried' | 'deadLettered' | 'superseded'> {
    const { repository, maxAttempts = 8, backoff, now = () => Date.now(), onEvent } =
      this.options;

    // Invariant `out-of-order-event-ignored`.
    //
    // Retries and parallel delivery mean an older event can arrive after a
    // newer one. Applying it would silently revert state — a subscription
    // downgrade from 10:00 overwriting the upgrade from 10:05. Ordering is
    // checked per resource so unrelated resources never block each other.
    if (event.resourceId) {
      const latest = await repository.latestProcessedOccurredAt(
        event.source,
        event.resourceId,
      );
      if (latest && event.occurredAt.getTime() < latest.getTime()) {
        const reason =
          `occurred at ${event.occurredAt.toISOString()}, but ` +
          `${latest.toISOString()} has already been applied to ${event.resourceId}`;
        await repository.markSuperseded(event.id, reason);
        onEvent?.({
          level: 'warn',
          message: 'out-of-order webhook superseded',
          data: { eventId: event.eventId, resourceId: event.resourceId },
        });
        return 'superseded';
      }
    }

    const handlers = this.handlersByType.get(event.eventType) ?? [];
    if (handlers.length === 0) {
      // An unhandled event type is not a failure — providers send many types
      // you never subscribed to. Mark it done rather than retrying forever.
      await repository.markProcessed(event.id, new Date(now()));
      onEvent?.({
        level: 'info',
        message: 'no handler registered; marking processed',
        data: { eventType: event.eventType },
      });
      return 'processed';
    }

    const attempts = event.attempts + 1;

    try {
      for (const handler of handlers) {
        await handler.handle(event);
      }
      await repository.markProcessed(event.id, new Date(now()));
      onEvent?.({
        level: 'info',
        message: 'webhook processed',
        data: { eventId: event.eventId, attempts },
      });
      return 'processed';
    } catch (error) {
      const message = (error as Error).message;
      const permanent = error instanceof PermanentHandlerError;

      // Invariant `poison-event-dead-lettered`. A permanent error skips the
      // remaining budget: retrying a malformed payload eight times helps nobody.
      if (permanent || shouldDeadLetter(attempts, maxAttempts)) {
        await repository.markDeadLettered(event.id, message, attempts);
        onEvent?.({
          level: 'error',
          message: permanent
            ? 'webhook dead-lettered (permanent failure)'
            : 'webhook dead-lettered (attempts exhausted)',
          data: { eventId: event.eventId, attempts, error: message },
        });
        return 'deadLettered';
      }

      // Invariant `transient-failure-retried`. A delay, not a deadline — the
      // store converts it against its own clock.
      const retryDelayMs = nextRetryDelayMs(attempts, backoff);
      await repository.markFailed(event.id, message, attempts, retryDelayMs);
      onEvent?.({
        level: 'warn',
        message: 'webhook failed; retry scheduled',
        data: { eventId: event.eventId, attempts, retryDelayMs, error: message },
      });
      return 'retried';
    }
  }

  /** Re-run a dead-lettered event after the underlying bug is fixed. */
  async replay(source: string, eventId: string): Promise<'replayed' | 'not-found'> {
    const { repository } = this.options;
    const existing = await repository.findByEventId(source, eventId);
    if (!existing) return 'not-found';

    await repository.resetForReplay(existing.id);
    return 'replayed';
  }
}
