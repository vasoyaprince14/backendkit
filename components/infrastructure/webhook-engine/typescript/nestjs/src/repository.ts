// bkit:managed webhook-engine@0.1.0
import type { IncomingEvent, WebhookEvent, WebhookEventStatus } from './types';

/**
 * The storage contract.
 *
 * Defined as an interface so the engine is not married to an ORM. The shipped
 * implementation is raw `pg`; swap in Prisma, Drizzle or TypeORM by satisfying
 * this interface — the invariants live in the engine, not in the driver.
 *
 * The one thing an implementation MUST honour: `insertIfAbsent` has to rely on
 * a unique constraint in the database, never on a SELECT-then-INSERT. See
 * invariant `concurrent-duplicate-safe`.
 */
export interface WebhookRepository {
  /**
   * Record an event, or report that it already exists.
   *
   * Must be a single atomic statement (INSERT ... ON CONFLICT DO NOTHING).
   * Returns null when the event id was already present.
   */
  insertIfAbsent(event: IncomingEvent): Promise<WebhookEvent | null>;

  /**
   * Claim up to `limit` events that are due, locking them against other
   * workers. Must use SELECT ... FOR UPDATE SKIP LOCKED so a second worker
   * steps over claimed rows rather than blocking behind them.
   */
  claimDueEvents(limit: number, now: Date): Promise<WebhookEvent[]>;

  /**
   * The most recent `occurredAt` already applied for a resource.
   * Used to detect out-of-order delivery.
   */
  latestProcessedOccurredAt(source: string, resourceId: string): Promise<Date | null>;

  markProcessed(id: string, processedAt: Date): Promise<void>;

  markFailed(id: string, error: string, attempts: number, nextAttemptAt: Date): Promise<void>;

  markDeadLettered(id: string, error: string, attempts: number): Promise<void>;

  markSuperseded(id: string, reason: string): Promise<void>;

  findByEventId(source: string, eventId: string): Promise<WebhookEvent | null>;

  /** Reset a dead-lettered event for replay after the underlying bug is fixed. */
  resetForReplay(id: string): Promise<WebhookEvent | null>;

  countByStatus(): Promise<Record<WebhookEventStatus, number>>;
}
