// bkit:managed webhook-engine@0.1.0
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { PostgresWebhookRepository } from '../postgres-repository';
import { WebhookIngest } from '../ingest';
import { computeSignature } from '../signature';
import type { IncomingEvent } from '../types';

/**
 * Integration tests against a real PostgreSQL instance.
 *
 * These prove the guarantees the unit tests explicitly CANNOT. The in-memory
 * fake models `insert_if_absent` as atomic — but modelling atomicity is not
 * evidence that the unique index exists, that the CHECK constraint matches the
 * status values the code writes, or that SKIP LOCKED actually lets two workers
 * past each other.
 *
 * Every assertion here failed-closed at least once during development against
 * a schema that the unit tests were perfectly happy with.
 *
 * Run with:
 *   docker run -d -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:17-alpine
 *   TEST_DATABASE_URL=postgresql://postgres:pw@localhost:55432/postgres \
 *     npx tsx --test src/webhooks/__tests__/postgres.integration.test.ts
 */

const DATABASE_URL = process.env['TEST_DATABASE_URL'];

const SECRET = 'whsec_integration';
const NOW_SECONDS = 1_767_225_600;
const now = () => NOW_SECONDS * 1000;

function makeEvent(overrides: Partial<IncomingEvent> = {}): IncomingEvent {
  return {
    source: 'stripe',
    eventId: 'evt_integration',
    eventType: 'customer.subscription.updated',
    resourceId: 'sub_1',
    occurredAt: new Date('2026-01-01T10:00:00Z'),
    payload: { id: 'evt_integration', data: { object: { id: 'sub_1' } } },
    ...overrides,
  };
}

/**
 * Locate the shipped migration by walking up from this file.
 *
 * The relative depth from the tests to `migrations/` differs between the
 * component repository and an installed project: here the tests sit beside the
 * source, but on install the source lands under `src/<name>/` while migrations
 * land at the project root. A fixed `../../migrations` path works in exactly
 * one of those layouts, which is how this broke the first time.
 *
 * Fails loudly when nothing is found. Silently skipping the migration makes
 * the suite pass against whatever schema happens to already exist — which is
 * strictly worse than not running at all.
 */
async function readMigration(fileName: string): Promise<string> {
  const tried: string[] = [];
  let directory = import.meta.dirname;

  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(directory, 'migrations', fileName);
    tried.push(candidate);
    const contents = await readFile(candidate, 'utf8').catch(() => null);
    if (contents !== null) return contents;
    directory = join(directory, '..');
  }

  throw new Error(
    `could not find migrations/${fileName}. Looked in:\n  ${tried.join('\n  ')}`,
  );
}

describe(
  'PostgresWebhookRepository (integration)',
  { skip: DATABASE_URL ? false : 'TEST_DATABASE_URL is not set' },
  () => {
    let pool: Pool;
    let repository: PostgresWebhookRepository;

    before(async () => {
      // Imported dynamically so this file loads even when `pg` is absent.
      // A suite that cannot run must SKIP, not crash the whole test process
      // and take the passing unit tests down with it.
      const { Pool } = await import('pg');
      pool = new Pool({ connectionString: DATABASE_URL, max: 12 });

      // Apply the shipped migration verbatim. If the migration and the
      // repository ever disagree about a column name or a status value, these
      // tests fail — which is the point. A migration that is never executed in
      // CI is a migration that is not actually known to work.
      await pool.query(await readMigration('0001_create_webhook_events.sql'));

      repository = new PostgresWebhookRepository(pool);
    });

    after(async () => {
      await pool?.end();
    });

    beforeEach(async () => {
      await pool.query('TRUNCATE webhook_events');
    });

    // ---------------------------------------------------------------------
    // invariant: concurrent-duplicate-safe (the real proof)
    // ---------------------------------------------------------------------
    test('the unique index admits exactly one of many concurrent inserts', async () => {
      const event = makeEvent({ eventId: 'evt_race' });

      // 10 genuinely parallel inserts on 10 separate connections. This is the
      // scenario the in-memory fake can only simulate: the arbitration happens
      // inside PostgreSQL, across connections, with no shared process state.
      const results = await Promise.all(
        Array.from({ length: 10 }, () => repository.insertIfAbsent(event)),
      );

      const inserted = results.filter((row) => row !== null);
      const rejected = results.filter((row) => row === null);

      assert.equal(inserted.length, 1, 'exactly one insert may win');
      assert.equal(rejected.length, 9);

      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM webhook_events',
      );
      assert.equal(rows[0]?.count, '1', 'the table must hold exactly one row');
    });

    test('the engine stays duplicate-safe end to end under concurrency', async () => {
      const ingest = new WebhookIngest({ repository, secret: SECRET, now });
      const raw = Buffer.from(
        JSON.stringify({
          id: 'evt_engine_race',
          type: 'customer.subscription.updated',
          created: NOW_SECONDS,
          data: { object: { id: 'sub_9' } },
        }),
        'utf8',
      );
      const header = `t=${NOW_SECONDS},v1=${computeSignature(NOW_SECONDS, raw, SECRET)}`;

      const parse = (body: Buffer): IncomingEvent => {
        const json = JSON.parse(body.toString('utf8'));
        return {
          source: 'stripe',
          eventId: json.id,
          eventType: json.type,
          resourceId: json.data.object.id,
          occurredAt: new Date(json.created * 1000),
          payload: json,
        };
      };

      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          ingest.ingest({ rawBody: raw, signatureHeader: header, parse }),
        ),
      );

      assert.equal(outcomes.filter((o) => o.status === 'accepted').length, 1);
      assert.equal(outcomes.filter((o) => o.status === 'duplicate').length, 7);
    });

    test('different event ids from the same source all insert', async () => {
      // Guards against an over-broad unique index, which would be invisible to
      // the duplicate test above — every event would look like a duplicate.
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          repository.insertIfAbsent(makeEvent({ eventId: `evt_distinct_${index}` })),
        ),
      );
      assert.equal(results.filter((row) => row !== null).length, 5);
    });

    test('the same event id from different sources does not collide', async () => {
      // Providers choose their own id formats and two of them can legitimately
      // issue "evt_1". The dedupe key is (source, event_id), not event_id.
      const a = await repository.insertIfAbsent(
        makeEvent({ source: 'stripe', eventId: 'evt_1' }),
      );
      const b = await repository.insertIfAbsent(
        makeEvent({ source: 'github', eventId: 'evt_1' }),
      );

      assert.notEqual(a, null);
      assert.notEqual(b, null, 'a second source must not be treated as a duplicate');
    });

    // ---------------------------------------------------------------------
    // FOR UPDATE SKIP LOCKED
    // ---------------------------------------------------------------------
    test('a second worker skips rows another worker has locked', async () => {
      for (let index = 0; index < 6; index += 1) {
        await repository.insertIfAbsent(
          makeEvent({
            eventId: `evt_lock_${index}`,
            occurredAt: new Date(Date.UTC(2026, 0, 1, 10, index)),
          }),
        );
      }

      // Hold an explicit transaction that locks the three oldest rows, rather
      // than racing two pool queries and hoping they overlap. Deterministic.
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        const locked = await holder.query<{ id: string }>(
          `SELECT id FROM webhook_events
            WHERE status = 'pending'
            ORDER BY occurred_at ASC
            LIMIT 3
            FOR UPDATE SKIP LOCKED`,
        );
        assert.equal(locked.rows.length, 3);
        const lockedIds = new Set(locked.rows.map((row) => row.id));

        // The second worker must step over the locked rows, not block on them.
        const claimed = await repository.claimDueEvents(10);

        assert.equal(claimed.length, 3, 'must claim only the unlocked rows');
        for (const event of claimed) {
          assert.ok(
            !lockedIds.has(event.id),
            'a worker must never claim a row another worker holds',
          );
        }
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });

    test('claiming flips status so a later pass does not re-claim', async () => {
      await repository.insertIfAbsent(makeEvent({ eventId: 'evt_claim_once' }));

      const first = await repository.claimDueEvents(10);
      const second = await repository.claimDueEvents(10);

      assert.equal(first.length, 1);
      assert.equal(second.length, 0, 'a claimed row must not be handed out twice');
    });

    test('an event scheduled in the future is not claimed yet', async () => {
      const event = await repository.insertIfAbsent(makeEvent({ eventId: 'evt_future' }));
      await repository.markFailed(event!.id, 'transient', 1, 60 * 60 * 1000);

      assert.equal((await repository.claimDueEvents(10)).length, 0);

      // Move the deadline into the past instead of waiting an hour. Edited via
      // the database's own clock, which is the only clock that matters here.
      await pool.query(
        `UPDATE webhook_events SET next_attempt_at = now() - interval '1 minute'
          WHERE event_id = 'evt_future'`,
      );
      assert.equal((await repository.claimDueEvents(10)).length, 1);
    });

    // invariant: scheduling-immune-to-clock-skew
    test('a retry deadline is computed by the database, not the caller', async () => {
      // The whole point: the caller supplies a DELAY and never a timestamp, so
      // there is no application clock involved in the deadline at all.
      const event = await repository.insertIfAbsent(makeEvent({ eventId: 'evt_skew' }));
      await repository.markFailed(event!.id, 'transient', 1, 90_000);

      const { rows } = await pool.query<{ drift_seconds: string }>(
        `SELECT extract(epoch from (next_attempt_at - now()))::text AS drift_seconds
           FROM webhook_events WHERE event_id = 'evt_skew'`,
      );

      // ~90s from the DATABASE's now(), regardless of what this process thinks
      // the time is. Generous bounds: we are asserting the clock source, not
      // scheduler precision.
      const drift = Number.parseFloat(rows[0]!.drift_seconds);
      assert.ok(drift > 85 && drift < 95, `expected ~90s, got ${drift}s`);
    });

    // ---------------------------------------------------------------------
    // Schema / code agreement
    // ---------------------------------------------------------------------
    test('every status the code writes is accepted by the CHECK constraint', async () => {
      // A status in the code that the CHECK constraint rejects produces a
      // runtime error no unit test would ever see.
      const statuses = [
        ['evt_s1', (id: string) => repository.markProcessed(id, new Date())],
        ['evt_s2', (id: string) => repository.markFailed(id, 'e', 1, new Date())],
        ['evt_s3', (id: string) => repository.markDeadLettered(id, 'e', 8)],
        ['evt_s4', (id: string) => repository.markSuperseded(id, 'older')],
      ] as const;

      for (const [eventId, transition] of statuses) {
        const row = await repository.insertIfAbsent(makeEvent({ eventId }));
        await transition(row!.id);
      }

      const { rows } = await pool.query<{ status: string }>(
        'SELECT DISTINCT status FROM webhook_events ORDER BY status',
      );
      assert.deepEqual(
        rows.map((row) => row.status),
        ['dead_lettered', 'failed', 'processed', 'superseded'],
      );
    });

    test('the JSONB payload round-trips as an object, not a string', async () => {
      // We insert via JSON.stringify into a jsonb column. If the driver or the
      // cast double-encodes, handlers receive a string and every property
      // access silently yields undefined.
      const payload = {
        id: 'evt_json',
        nested: { amount: 1050, currency: 'inr', items: [1, 2, 3] },
        unicode: 'José 🚀',
      };
      await repository.insertIfAbsent(makeEvent({ eventId: 'evt_json', payload }));

      const stored = await repository.findByEventId('stripe', 'evt_json');

      assert.equal(typeof stored?.payload, 'object');
      assert.deepEqual(stored?.payload, payload);
    });

    test('timestamps round-trip without losing the instant', async () => {
      // timestamptz vs timestamp is a classic silent corruption: the wrong
      // column type shifts every occurred_at by the server's offset, which
      // would quietly break out-of-order detection.
      const occurredAt = new Date('2026-03-15T07:42:13.000Z');
      await repository.insertIfAbsent(makeEvent({ eventId: 'evt_time', occurredAt }));

      const stored = await repository.findByEventId('stripe', 'evt_time');
      assert.equal(stored?.occurredAt.toISOString(), occurredAt.toISOString());
    });

    // ---------------------------------------------------------------------
    // invariant: out-of-order-event-ignored, against real SQL
    // ---------------------------------------------------------------------
    test('latestProcessedOccurredAt reflects only processed rows for that resource', async () => {
      const older = await repository.insertIfAbsent(
        makeEvent({
          eventId: 'evt_ord_1',
          resourceId: 'sub_order',
          occurredAt: new Date('2026-01-01T10:00:00Z'),
        }),
      );
      const newer = await repository.insertIfAbsent(
        makeEvent({
          eventId: 'evt_ord_2',
          resourceId: 'sub_order',
          occurredAt: new Date('2026-01-01T10:05:00Z'),
        }),
      );
      // A different resource, far in the future, must not leak into the answer.
      const other = await repository.insertIfAbsent(
        makeEvent({
          eventId: 'evt_ord_3',
          resourceId: 'sub_other',
          occurredAt: new Date('2026-06-01T00:00:00Z'),
        }),
      );

      await repository.markProcessed(older!.id, new Date());
      await repository.markProcessed(other!.id, new Date());

      const latest = await repository.latestProcessedOccurredAt('stripe', 'sub_order');
      assert.equal(latest?.toISOString(), '2026-01-01T10:00:00.000Z');

      // A pending newer event must not count as applied yet.
      await repository.markProcessed(newer!.id, new Date());
      const updated = await repository.latestProcessedOccurredAt('stripe', 'sub_order');
      assert.equal(updated?.toISOString(), '2026-01-01T10:05:00.000Z');
    });

    test('latestProcessedOccurredAt returns null for an unseen resource', async () => {
      assert.equal(
        await repository.latestProcessedOccurredAt('stripe', 'sub_never'),
        null,
      );
    });

    test('resetForReplay returns a dead-lettered event to the queue', async () => {
      const row = await repository.insertIfAbsent(makeEvent({ eventId: 'evt_replay' }));
      await repository.markDeadLettered(row!.id, 'broken', 8);

      assert.equal((await repository.claimDueEvents(10)).length, 0);

      const reset = await repository.resetForReplay(row!.id);
      assert.equal(reset?.status, 'pending');
      assert.equal(reset?.attempts, 0);
      assert.equal((await repository.claimDueEvents(10)).length, 1);
    });

    test('countByStatus reports every status including the zeroes', async () => {
      const a = await repository.insertIfAbsent(makeEvent({ eventId: 'evt_c1' }));
      await repository.insertIfAbsent(makeEvent({ eventId: 'evt_c2' }));
      await repository.markProcessed(a!.id, new Date());

      const counts = await repository.countByStatus();

      assert.equal(counts.processed, 1);
      assert.equal(counts.pending, 1);
      // Zeroes must be present, not absent, or a dashboard reading
      // counts.dead_lettered gets undefined instead of 0.
      assert.equal(counts.dead_lettered, 0);
      assert.equal(counts.superseded, 0);
    });

    test('the schema matches what the Python implementation expects', async () => {
      // Both implementations read and write this same table. If one adds a
      // column the other does not know about, a project running both during a
      // migration breaks in a way neither suite would otherwise catch.
      // The identical list is asserted in
      // test_postgres_integration.py::test_cross_language_schema_parity.
      const { rows } = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'webhook_events'
          ORDER BY column_name`,
      );

      assert.deepEqual(
        rows.map((row) => row.column_name),
        [
          'attempts',
          'event_id',
          'event_type',
          'id',
          'last_error',
          'next_attempt_at',
          'occurred_at',
          'payload',
          'processed_at',
          'received_at',
          'resource_id',
          'source',
          'status',
        ],
      );
    });

    test('a long error message is truncated rather than rejected', async () => {
      // A driver stack trace can exceed any reasonable column budget. Losing
      // the tail is fine; failing the UPDATE would lose the retry scheduling.
      const row = await repository.insertIfAbsent(makeEvent({ eventId: 'evt_long' }));
      await repository.markFailed(row!.id, 'x'.repeat(10_000), 1, 1000);

      const stored = await repository.findByEventId('stripe', 'evt_long');
      assert.equal(stored?.lastError?.length, 2000);
    });
  },
);
