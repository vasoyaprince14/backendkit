// bkit:managed webhook-engine@0.1.0
import type { Pool } from 'pg';
import type { WebhookRepository } from './repository';
import type { IncomingEvent, WebhookEvent, WebhookEventStatus } from './types';

/**
 * PostgreSQL event store.
 *
 * Uses raw `pg` rather than an ORM so the component drops into a Prisma,
 * TypeORM, Drizzle or no-ORM project unchanged. The two correctness-critical
 * statements are `insertIfAbsent` and `claimDueEvents` — read their comments
 * before editing them.
 */

interface Row {
  id: string;
  source: string;
  event_id: string;
  event_type: string;
  resource_id: string | null;
  occurred_at: Date;
  payload: unknown;
  status: WebhookEventStatus;
  attempts: number;
  next_attempt_at: Date | null;
  last_error: string | null;
  received_at: Date;
  processed_at: Date | null;
}

function toEvent(row: Row): WebhookEvent {
  return {
    id: row.id,
    source: row.source,
    eventId: row.event_id,
    eventType: row.event_type,
    resourceId: row.resource_id,
    occurredAt: row.occurred_at,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    receivedAt: row.received_at,
    processedAt: row.processed_at,
  };
}

const COLUMNS = `
  id, source, event_id, event_type, resource_id, occurred_at, payload,
  status, attempts, next_attempt_at, last_error, received_at, processed_at
`;

export class PostgresWebhookRepository implements WebhookRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * Invariant `concurrent-duplicate-safe`.
   *
   * ON CONFLICT DO NOTHING against the unique index on (source, event_id) makes
   * this a single atomic statement. Two concurrent deliveries of the same event
   * both run this; exactly one gets a row back, the other gets zero rows. A
   * SELECT-then-INSERT would let both through.
   */
  async insertIfAbsent(event: IncomingEvent): Promise<WebhookEvent | null> {
    const result = await this.pool.query<Row>(
      `INSERT INTO webhook_events
         (source, event_id, event_type, resource_id, occurred_at, payload, status, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', now())
       ON CONFLICT (source, event_id) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        event.source,
        event.eventId,
        event.eventType,
        event.resourceId,
        event.occurredAt,
        JSON.stringify(event.payload),
      ],
    );

    return result.rows[0] ? toEvent(result.rows[0]) : null;
  }

  /**
   * Claim work for this worker.
   *
   * FOR UPDATE SKIP LOCKED is what makes multiple workers safe: a worker steps
   * over rows another worker has claimed instead of blocking behind them.
   * Without SKIP LOCKED, every worker serialises on the oldest pending row.
   *
   * The status flips to 'processing' inside the same transaction as the lock,
   * so a crashed worker's rows are recoverable by a sweeper that resets
   * 'processing' rows older than a threshold.
   */
  async claimDueEvents(limit: number): Promise<WebhookEvent[]> {
    const result = await this.pool.query<Row>(
      `UPDATE webhook_events
          SET status = 'processing'
        WHERE id IN (
          SELECT id FROM webhook_events
           WHERE status IN ('pending', 'failed')
             -- now(), not a client-supplied timestamp. Every deadline in this
             -- table was written by this database, so this database decides
             -- what is due. See markFailed.
             AND (next_attempt_at IS NULL OR next_attempt_at <= now())
           ORDER BY occurred_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING ${COLUMNS}`,
      [limit],
    );

    return result.rows.map(toEvent);
  }

  async latestProcessedOccurredAt(
    source: string,
    resourceId: string,
  ): Promise<Date | null> {
    const result = await this.pool.query<{ occurred_at: Date | null }>(
      `SELECT max(occurred_at) AS occurred_at
         FROM webhook_events
        WHERE source = $1 AND resource_id = $2 AND status = 'processed'`,
      [source, resourceId],
    );
    return result.rows[0]?.occurred_at ?? null;
  }

  async markProcessed(id: string, processedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_events
          SET status = 'processed', processed_at = $2, next_attempt_at = NULL, last_error = NULL
        WHERE id = $1`,
      [id, processedAt],
    );
  }

  async markFailed(
    id: string,
    error: string,
    attempts: number,
    retryDelayMs: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_events
          SET status = 'failed',
              attempts = $2,
              last_error = $3,
              -- The deadline is computed HERE, from a delay, so application
              -- clock drift cannot shift it. See the WebhookRepository docs.
              next_attempt_at = now() + make_interval(secs => $4)
        WHERE id = $1`,
      [id, attempts, error.slice(0, 2000), retryDelayMs / 1000],
    );
  }

  async markDeadLettered(id: string, error: string, attempts: number): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_events
          SET status = 'dead_lettered', attempts = $2, last_error = $3, next_attempt_at = NULL
        WHERE id = $1`,
      [id, attempts, error.slice(0, 2000)],
    );
  }

  async markSuperseded(id: string, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE webhook_events
          SET status = 'superseded', last_error = $2, next_attempt_at = NULL
        WHERE id = $1`,
      [id, reason.slice(0, 2000)],
    );
  }

  async findByEventId(source: string, eventId: string): Promise<WebhookEvent | null> {
    const result = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM webhook_events WHERE source = $1 AND event_id = $2`,
      [source, eventId],
    );
    return result.rows[0] ? toEvent(result.rows[0]) : null;
  }

  async resetForReplay(id: string): Promise<WebhookEvent | null> {
    const result = await this.pool.query<Row>(
      `UPDATE webhook_events
          SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id],
    );
    return result.rows[0] ? toEvent(result.rows[0]) : null;
  }

  async countByStatus(): Promise<Record<WebhookEventStatus, number>> {
    const result = await this.pool.query<{ status: WebhookEventStatus; count: string }>(
      `SELECT status, count(*)::text AS count FROM webhook_events GROUP BY status`,
    );

    const counts: Record<WebhookEventStatus, number> = {
      pending: 0,
      processing: 0,
      processed: 0,
      failed: 0,
      dead_lettered: 0,
      superseded: 0,
    };
    for (const row of result.rows) {
      counts[row.status] = Number.parseInt(row.count, 10);
    }
    return counts;
  }
}
