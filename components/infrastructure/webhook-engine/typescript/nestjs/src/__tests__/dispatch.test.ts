// bkit:managed webhook-engine@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WebhookDispatcher } from '../dispatch';
import { nextRetryDelayMs, shouldDeadLetter } from '../backoff';
import { PermanentHandlerError, type WebhookEvent, type WebhookHandler } from '../types';
import { FakeWebhookRepository } from './fake-repository';

const NOW = new Date('2026-01-01T00:00:00Z').getTime();
const now = () => NOW;

function handler(
  eventTypes: string[],
  implementation: (event: WebhookEvent) => Promise<void>,
): WebhookHandler {
  return { eventTypes, handle: implementation };
}

describe('webhook dispatch', () => {
  test('runs the registered handler and marks the event processed', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    repository.seed({ eventId: 'evt_1', resourceId: 'sub_1' });

    const seen: string[] = [];
    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [
        handler(['customer.subscription.updated'], async (event) => {
          seen.push(event.eventId);
        }),
      ],
      now,
    });

    const summary = await dispatcher.processBatch();

    assert.equal(summary.processed, 1);
    assert.deepEqual(seen, ['evt_1']);
    assert.equal(repository.all()[0]?.status, 'processed');
  });

  // invariant: out-of-order-event-ignored
  test('ignores an event older than the last processed one', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;

    // 10:05 already applied: the subscription was upgraded.
    repository.seed({
      eventId: 'evt_newer',
      resourceId: 'sub_1',
      occurredAt: new Date('2026-01-01T10:05:00Z'),
      status: 'processed',
    });

    // 10:00 arrives late: a downgrade that would silently revert the upgrade.
    repository.seed({
      eventId: 'evt_older',
      resourceId: 'sub_1',
      occurredAt: new Date('2026-01-01T10:00:00Z'),
      status: 'pending',
    });

    let handlerRuns = 0;
    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [
        handler(['customer.subscription.updated'], async () => {
          handlerRuns += 1;
        }),
      ],
      now,
    });

    const summary = await dispatcher.processBatch();

    assert.equal(summary.superseded, 1);
    assert.equal(handlerRuns, 0, 'a stale event must not reach the handler');

    const stale = await repository.findByEventId('stripe', 'evt_older');
    assert.equal(stale?.status, 'superseded');
  });

  test('does not let one resource block another', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    repository.seed({
      eventId: 'evt_sub1_new',
      resourceId: 'sub_1',
      occurredAt: new Date('2026-01-01T10:05:00Z'),
      status: 'processed',
    });
    repository.seed({
      eventId: 'evt_sub1_old',
      resourceId: 'sub_1',
      occurredAt: new Date('2026-01-01T10:00:00Z'),
    });
    // An unrelated resource at the same old timestamp must still be processed:
    // ordering is scoped per resource, not globally.
    repository.seed({
      eventId: 'evt_sub2',
      resourceId: 'sub_2',
      occurredAt: new Date('2026-01-01T10:00:00Z'),
    });

    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [handler(['customer.subscription.updated'], async () => {})],
      now,
    });

    const summary = await dispatcher.processBatch();

    assert.equal(summary.superseded, 1);
    assert.equal(summary.processed, 1);
    assert.equal((await repository.findByEventId('stripe', 'evt_sub2'))?.status, 'processed');
  });

  // invariant: transient-failure-retried
  test('schedules a backed-off retry after a handler failure', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    repository.seed({ eventId: 'evt_flaky', resourceId: 'sub_1' });

    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [
        handler(['customer.subscription.updated'], async () => {
          throw new Error('database unreachable');
        }),
      ],
      maxAttempts: 8,
      // Deterministic jitter so the assertion is exact rather than a range.
      backoff: { baseDelayMs: 1_000, factor: 2, random: () => 1 },
      now,
    });

    const summary = await dispatcher.processBatch();

    assert.equal(summary.retried, 1);
    assert.equal(summary.deadLettered, 0);

    const event = await repository.findByEventId('stripe', 'evt_flaky');
    assert.equal(event?.status, 'failed');
    assert.equal(event?.attempts, 1);
    assert.equal(event?.lastError, 'database unreachable');
    // The deadline is derived from the STORE's clock, not the dispatcher's.
    assert.ok(
      event!.nextAttemptAt!.getTime() > NOW,
      'the retry must be scheduled in the future, not immediately',
    );
  });

  test('backoff grows exponentially and stays capped', () => {
    // random() => 1 selects the top of the full-jitter range, which is the
    // exponential value itself.
    const options = { baseDelayMs: 1_000, factor: 2, maxDelayMs: 60_000, random: () => 1 };

    assert.equal(nextRetryDelayMs(0, options), 1_000);
    assert.equal(nextRetryDelayMs(1, options), 2_000);
    assert.equal(nextRetryDelayMs(2, options), 4_000);
    assert.equal(nextRetryDelayMs(3, options), 8_000);
    assert.equal(nextRetryDelayMs(20, options), 60_000, 'must be capped');
  });

  test('backoff is jittered rather than fixed', () => {
    // Without jitter every worker that failed in the same incident retries at
    // the same instant. Distinct randoms must produce distinct delays.
    const base = { baseDelayMs: 1_000, factor: 2, maxDelayMs: 60_000 };

    const low = nextRetryDelayMs(3, { ...base, random: () => 0.1 });
    const high = nextRetryDelayMs(3, { ...base, random: () => 0.9 });

    assert.notEqual(low, high);
    assert.ok(low < high);
  });

  // invariant: poison-event-dead-lettered
  test('dead-letters an event after the attempt limit', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    // Already failed twice; the third failure hits a limit of 3.
    repository.seed({ eventId: 'evt_poison', resourceId: 'sub_1', attempts: 2, status: 'failed' });

    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [
        handler(['customer.subscription.updated'], async () => {
          throw new Error('still broken');
        }),
      ],
      maxAttempts: 3,
      now,
    });

    const summary = await dispatcher.processBatch();

    assert.equal(summary.deadLettered, 1);
    assert.equal(summary.retried, 0);

    const event = await repository.findByEventId('stripe', 'evt_poison');
    assert.equal(event?.status, 'dead_lettered');
    assert.equal(
      event?.nextAttemptAt,
      null,
      'a dead-lettered event must not be picked up again',
    );
  });

  test('dead-letters a permanent failure immediately', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    repository.seed({ eventId: 'evt_malformed', resourceId: 'sub_1' });

    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [
        handler(['customer.subscription.updated'], async () => {
          throw new PermanentHandlerError('payload has no subscription object');
        }),
      ],
      maxAttempts: 8,
      now,
    });

    const summary = await dispatcher.processBatch();

    assert.equal(summary.deadLettered, 1);
    const event = await repository.findByEventId('stripe', 'evt_malformed');
    assert.equal(event?.attempts, 1, 'must not burn the full attempt budget');
  });

  test('shouldDeadLetter is an inclusive bound', () => {
    assert.equal(shouldDeadLetter(2, 3), false);
    assert.equal(shouldDeadLetter(3, 3), true);
    assert.equal(shouldDeadLetter(4, 3), true);
  });

  test('marks an unhandled event type processed rather than retrying it', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    repository.seed({ eventId: 'evt_unknown', eventType: 'invoice.voided', resourceId: 'in_1' });

    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [handler(['customer.subscription.updated'], async () => {})],
      now,
    });

    const summary = await dispatcher.processBatch();

    // Providers send many event types you never subscribed to. Retrying them
    // forever would fill the dead-letter queue with normal traffic.
    assert.equal(summary.processed, 1);
    assert.equal((await repository.findByEventId('stripe', 'evt_unknown'))?.status, 'processed');
  });

  test('replay resets a dead-lettered event', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    repository.seed({
      eventId: 'evt_fixed',
      resourceId: 'sub_1',
      status: 'dead_lettered',
      attempts: 8,
    });

    const dispatcher = new WebhookDispatcher({
      repository,
      handlers: [handler(['customer.subscription.updated'], async () => {})],
      now,
    });

    assert.equal(await dispatcher.replay('stripe', 'evt_fixed'), 'replayed');

    const summary = await dispatcher.processBatch();
    assert.equal(summary.processed, 1);
    assert.equal((await repository.findByEventId('stripe', 'evt_fixed'))?.status, 'processed');
  });

  test('replay reports a missing event rather than throwing', async () => {
    const repository = new FakeWebhookRepository();
    repository.now = now;
    const dispatcher = new WebhookDispatcher({ repository, handlers: [], now });

    assert.equal(await dispatcher.replay('stripe', 'evt_nonexistent'), 'not-found');
  });
});
