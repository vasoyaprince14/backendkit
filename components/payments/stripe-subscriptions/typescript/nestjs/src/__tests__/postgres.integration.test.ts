// bkit:managed stripe-subscriptions@0.1.0
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { PostgresSubscriptionRepository } from '../postgres-repository';
import { CheckoutService, type StripeCheckoutClient } from '../checkout.service';
import type { Subscription } from '../types';

/**
 * Integration tests against real PostgreSQL.
 *
 * Two guarantees here live entirely in SQL and cannot be proven by a fake:
 * the staleness check on the ON CONFLICT clause, and the unique constraint
 * that stops an account acquiring two Stripe customers.
 */

const DATABASE_URL = process.env['TEST_DATABASE_URL'];

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'sub_1',
    accountId: 'acct_1',
    stripeCustomerId: 'cus_1',
    status: 'active',
    priceId: 'price_pro',
    currentPeriodEnd: new Date('2026-07-15T12:00:00Z'),
    cancelAtPeriodEnd: false,
    trialEnd: null,
    appliedAt: new Date('2026-06-15T12:00:00Z'),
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
  'PostgresSubscriptionRepository (integration)',
  { skip: DATABASE_URL ? false : 'TEST_DATABASE_URL is not set' },
  () => {
    let pool: Pool;
    let repository: PostgresSubscriptionRepository;

    before(async () => {
      // Imported dynamically so this file loads even when `pg` is absent.
      // A suite that cannot run must SKIP, not crash the whole test process
      // and take the passing unit tests down with it.
      const { Pool } = await import('pg');
      pool = new Pool({ connectionString: DATABASE_URL, max: 12 });
      await pool.query(await readMigration('0001_create_subscriptions.sql'));
      repository = new PostgresSubscriptionRepository(pool);
    });

    after(async () => {
      await pool?.end();
    });

    beforeEach(async () => {
      await pool.query('TRUNCATE subscriptions, billing_customers');
    });

    test('writes and reads back a subscription', async () => {
      const { applied, current } = await repository.upsertIfNewer(subscription());

      assert.equal(applied, true);
      assert.equal(current.id, 'sub_1');
      assert.equal(current.status, 'active');
      assert.equal(current.currentPeriodEnd.toISOString(), '2026-07-15T12:00:00.000Z');
    });

    // invariant: stale-update-rejected (the real proof)
    test('the ON CONFLICT guard rejects an older write atomically', async () => {
      await repository.upsertIfNewer(
        subscription({
          priceId: 'price_enterprise',
          appliedAt: new Date('2026-06-15T10:05:00Z'),
        }),
      );

      const stale = await repository.upsertIfNewer(
        subscription({
          priceId: 'price_pro',
          appliedAt: new Date('2026-06-15T10:00:00Z'),
        }),
      );

      assert.equal(stale.applied, false, 'an older write must be refused');
      assert.equal(stale.current.priceId, 'price_enterprise');

      const stored = await repository.findById('sub_1');
      assert.equal(stored?.priceId, 'price_enterprise');
    });

    test('concurrent writes converge on the newest state', async () => {
      // The decisive case: the staleness comparison happens inside the
      // statement, while PostgreSQL holds the row lock. Comparing in
      // application code would let a slower, older write land last.
      const times = [
        '2026-06-15T10:00:00Z',
        '2026-06-15T10:05:00Z',
        '2026-06-15T10:02:00Z',
        '2026-06-15T10:04:00Z',
        '2026-06-15T10:01:00Z',
      ];

      await Promise.all(
        times.map((time, index) =>
          repository.upsertIfNewer(
            subscription({ priceId: `price_${index}`, appliedAt: new Date(time) }),
          ),
        ),
      );

      const stored = await repository.findById('sub_1');
      // Index 1 carries 10:05, the newest, whatever order they landed in.
      assert.equal(stored?.priceId, 'price_1');
      assert.equal(stored?.appliedAt.toISOString(), '2026-06-15T10:05:00.000Z');
    });

    test('a redelivery at the same instant is accepted idempotently', async () => {
      const first = await repository.upsertIfNewer(subscription());
      const second = await repository.upsertIfNewer(subscription());

      assert.equal(first.applied, true);
      assert.equal(second.applied, true, 'equal timestamps must not be refused');
      assert.deepEqual(second.current, first.current);
    });

    // invariant: customer-created-once (the real proof)
    test('the unique constraint admits one customer per account', async () => {
      const ids = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          repository.linkCustomer('acct_race', `cus_${index}`),
        ),
      );

      assert.equal(new Set(ids).size, 1, 'all callers must converge on one customer');

      const { rows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM billing_customers WHERE account_id = 'acct_race'`,
      );
      assert.equal(rows[0]?.count, '1');
    });

    test('concurrent checkout calls create a single Stripe customer', async () => {
      // End to end through CheckoutService against the real constraint.
      let created = 0;
      const stripe: StripeCheckoutClient = {
        customers: {
          async create() {
            created += 1;
            return { id: `cus_live_${created}` };
          },
        },
        checkout: { sessions: { async create() { return { id: 'cs_1', url: null }; } } },
      };

      const service = new CheckoutService(stripe, repository);
      const ids = await Promise.all(
        Array.from({ length: 6 }, () => service.ensureCustomer('acct_concurrent')),
      );

      assert.equal(new Set(ids).size, 1);
      const stored = await repository.findCustomerId('acct_concurrent');
      assert.equal(stored, [...new Set(ids)][0]);
    });

    test('one Stripe customer cannot be shared by two accounts', async () => {
      // Otherwise entitlement leaks across tenants.
      await repository.linkCustomer('acct_a', 'cus_shared');

      await assert.rejects(
        () => repository.linkCustomer('acct_b', 'cus_shared'),
        /duplicate key|unique/i,
      );
    });

    test('a live subscription outranks an older cancelled one', async () => {
      // An account can hold several rows over time. A stale `canceled` row
      // must not shadow the current subscription and deny a paying customer.
      await repository.upsertIfNewer(
        subscription({
          id: 'sub_old',
          status: 'canceled',
          currentPeriodEnd: new Date('2027-01-01T00:00:00Z'),
        }),
      );
      await repository.upsertIfNewer(
        subscription({
          id: 'sub_new',
          status: 'active',
          currentPeriodEnd: new Date('2026-07-15T12:00:00Z'),
        }),
      );

      const active = await repository.findActiveForAccount('acct_1');
      assert.equal(active?.id, 'sub_new', 'the live subscription must win');
    });

    test('findStale skips terminal subscriptions', async () => {
      await repository.upsertIfNewer(subscription({ id: 'sub_live', status: 'active' }));
      await repository.upsertIfNewer(subscription({ id: 'sub_dead', status: 'canceled' }));
      await repository.upsertIfNewer(
        subscription({ id: 'sub_expired', status: 'incomplete_expired' }),
      );

      const stale = await repository.findStale(new Date('2030-01-01T00:00:00Z'), 10);

      assert.deepEqual(
        stale.map((s) => s.id).sort(),
        ['sub_live'],
        'terminal rows cannot change and must not spend Stripe rate limit',
      );
    });

    test('refreshed_at advances even when nothing changed', async () => {
      // Otherwise a stable subscription is re-read on every pass forever.
      await repository.upsertIfNewer(subscription());
      const before = await pool.query<{ refreshed_at: Date }>(
        `SELECT refreshed_at FROM subscriptions WHERE id = 'sub_1'`,
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      await repository.upsertIfNewer(
        subscription({ appliedAt: new Date('2026-06-16T12:00:00Z') }),
      );

      const after = await pool.query<{ refreshed_at: Date }>(
        `SELECT refreshed_at FROM subscriptions WHERE id = 'sub_1'`,
      );
      assert.ok(
        after.rows[0]!.refreshed_at.getTime() > before.rows[0]!.refreshed_at.getTime(),
      );
    });

    test('timestamps round-trip without losing the instant', async () => {
      const periodEnd = new Date('2026-11-03T04:17:09.000Z');
      await repository.upsertIfNewer(subscription({ currentPeriodEnd: periodEnd }));

      const stored = await repository.findById('sub_1');
      assert.equal(stored?.currentPeriodEnd.toISOString(), periodEnd.toISOString());
    });

    test('a null trial_end round-trips as null, not epoch', async () => {
      // A 1970 trial end would read as an expired trial and deny access.
      await repository.upsertIfNewer(subscription({ trialEnd: null }));
      assert.equal((await repository.findById('sub_1'))?.trialEnd, null);
    });
  },
);
