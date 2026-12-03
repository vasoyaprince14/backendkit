// bkit:managed webhook-engine@0.1.0
import type { WebhookRepository } from '../repository';
import type {
  IncomingEvent,
  WebhookEvent,
  WebhookEventStatus,
} from '../types';

/**
 * In-memory repository for the unit tests.
 *
 * It models the one property the real store provides that the engine depends
 * on: `insertIfAbsent` is ATOMIC. The uniqueness decision happens in a single
 * synchronous step after the await point, exactly as `INSERT ... ON CONFLICT
 * DO NOTHING` behaves.
 *
 * Scope note: this proves the *engine* never performs its own check-then-insert.
 * It cannot prove PostgreSQL's unique index works — that needs an integration
 * test against a real database, which this component does not yet ship. The
 * manifest reports `integrationTests: false` accordingly.
 */
export class FakeWebhookRepository implements WebhookRepository {
  private readonly events = new Map<string, WebhookEvent>();
  private sequence = 0;

  /** Set by tests to interleave concurrent callers at the await point. */
  insertDelay = 0;

  /**
   * The store's own clock. The real repository evaluates due-ness and computes
   * retry deadlines using the DATABASE clock, never the caller's — so the fake
   * owns a clock too, rather than accepting timestamps from the dispatcher.
   */
  now: () => number = () => Date.now();

  private key(source: string, eventId: string): string {
    return `${source}:${eventId}`;
  }

  async insertIfAbsent(event: IncomingEvent): Promise<WebhookEvent | null> {
    // The await point. A caller doing check-then-insert around this would be
    // exposed by two concurrent calls; an atomic implementation is unaffected.
    if (this.insertDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.insertDelay));
    }

    const key = this.key(event.source, event.eventId);
    // Everything below is synchronous: no interleaving is possible between the
    // existence check and the write, which is what the unique index guarantees.
    if (this.events.has(key)) return null;

    const stored: WebhookEvent = {
      id: `row_${++this.sequence}`,
      source: event.source,
      eventId: event.eventId,
      eventType: event.eventType,
      resourceId: event.resourceId,
      occurredAt: event.occurredAt,
      payload: event.payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(0),
      lastError: null,
      receivedAt: new Date(),
      processedAt: null,
    };
    this.events.set(key, stored);
    return stored;
  }

  async claimDueEvents(limit: number): Promise<WebhookEvent[]> {
    const now = this.now();
    const due = [...this.events.values()]
      .filter(
        (event) =>
          (event.status === 'pending' || event.status === 'failed') &&
          (event.nextAttemptAt === null || event.nextAttemptAt.getTime() <= now),
      )
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
      .slice(0, limit);

    for (const event of due) event.status = 'processing';
    return due;
  }

  async latestProcessedOccurredAt(
    source: string,
    resourceId: string,
  ): Promise<Date | null> {
    const processed = [...this.events.values()].filter(
      (event) =>
        event.source === source &&
        event.resourceId === resourceId &&
        event.status === 'processed',
    );
    if (processed.length === 0) return null;
    return processed.reduce(
      (latest, event) => (event.occurredAt > latest ? event.occurredAt : latest),
      processed[0]!.occurredAt,
    );
  }

  async markProcessed(id: string, processedAt: Date): Promise<void> {
    const event = this.byId(id);
    if (!event) return;
    event.status = 'processed';
    event.processedAt = processedAt;
    event.nextAttemptAt = null;
  }

  async markFailed(
    id: string,
    error: string,
    attempts: number,
    retryDelayMs: number,
  ): Promise<void> {
    const event = this.byId(id);
    if (!event) return;
    event.status = 'failed';
    event.lastError = error;
    event.attempts = attempts;
    // Deadline derived from the store's clock, mirroring `now() + interval`.
    event.nextAttemptAt = new Date(this.now() + retryDelayMs);
  }

  async markDeadLettered(id: string, error: string, attempts: number): Promise<void> {
    const event = this.byId(id);
    if (!event) return;
    event.status = 'dead_lettered';
    event.lastError = error;
    event.attempts = attempts;
    event.nextAttemptAt = null;
  }

  async markSuperseded(id: string, reason: string): Promise<void> {
    const event = this.byId(id);
    if (!event) return;
    event.status = 'superseded';
    event.lastError = reason;
    event.nextAttemptAt = null;
  }

  async findByEventId(source: string, eventId: string): Promise<WebhookEvent | null> {
    return this.events.get(this.key(source, eventId)) ?? null;
  }

  async resetForReplay(id: string): Promise<WebhookEvent | null> {
    const event = this.byId(id);
    if (!event) return null;
    event.status = 'pending';
    event.attempts = 0;
    event.nextAttemptAt = new Date(0);
    event.lastError = null;
    return event;
  }

  async countByStatus(): Promise<Record<WebhookEventStatus, number>> {
    const counts: Record<WebhookEventStatus, number> = {
      pending: 0,
      processing: 0,
      processed: 0,
      failed: 0,
      dead_lettered: 0,
      superseded: 0,
    };
    for (const event of this.events.values()) counts[event.status] += 1;
    return counts;
  }

  // --- test helpers -------------------------------------------------------

  private byId(id: string): WebhookEvent | undefined {
    return [...this.events.values()].find((event) => event.id === id);
  }

  all(): WebhookEvent[] {
    return [...this.events.values()];
  }

  seed(event: Partial<WebhookEvent> & { eventId: string }): WebhookEvent {
    const stored: WebhookEvent = {
      id: `row_${++this.sequence}`,
      source: 'stripe',
      eventType: 'customer.subscription.updated',
      resourceId: null,
      occurredAt: new Date('2026-01-01T00:00:00Z'),
      payload: {},
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(0),
      lastError: null,
      receivedAt: new Date(),
      processedAt: null,
      ...event,
    };
    this.events.set(this.key(stored.source, stored.eventId), stored);
    return stored;
  }
}
