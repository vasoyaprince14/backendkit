// bkit:managed webhook-engine@0.1.0

export type WebhookEventStatus =
  | 'pending'
  | 'processing'
  | 'processed'
  | 'failed'
  | 'dead_lettered'
  /** Recorded for audit, deliberately not applied. See `out-of-order-event-ignored`. */
  | 'superseded';

export interface WebhookEvent {
  id: string;
  source: string;
  /** The sender's event id. Unique per source — this is the dedupe key. */
  eventId: string;
  eventType: string;
  /**
   * The resource this event is about (subscription id, order id, ...).
   * Ordering is enforced per resource, not globally: two unrelated
   * subscriptions must never block each other.
   */
  resourceId: string | null;
  /** When the event happened at the sender. NOT when we received it. */
  occurredAt: Date;
  payload: unknown;
  status: WebhookEventStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  receivedAt: Date;
  processedAt: Date | null;
}

/** The normalised shape the HTTP layer produces from a provider's payload. */
export interface IncomingEvent {
  source: string;
  eventId: string;
  eventType: string;
  resourceId: string | null;
  occurredAt: Date;
  payload: unknown;
}

export type IngestOutcome =
  | { status: 'accepted'; eventId: string }
  | { status: 'duplicate'; eventId: string }
  | { status: 'rejected'; reason: string };

export interface WebhookHandler {
  /** Event types this handler claims, e.g. `customer.subscription.updated`. */
  readonly eventTypes: readonly string[];
  handle(event: WebhookEvent): Promise<void>;
}

/**
 * Thrown by a handler to signal a failure that will never succeed on retry
 * (malformed payload, deleted resource). Dead-letters immediately instead of
 * burning the full attempt budget on something that cannot recover.
 */
export class PermanentHandlerError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = 'PermanentHandlerError';
  }
}
