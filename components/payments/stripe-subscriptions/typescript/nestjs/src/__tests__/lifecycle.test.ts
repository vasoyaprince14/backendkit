// bkit:managed stripe-subscriptions@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionHandler, PermanentSubscriptionError } from '../handlers/subscription.handler';
import { ReconciliationService, type StripeSubscriptionClient } from '../reconciliation.service';
import { hasEntitlement } from '../entitlement';
import { FakeSubscriptionRepository } from './fake-repository';
import type { StripeSubscriptionObject } from '../types';

const seconds = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

function stripeObject(
  overrides: Partial<StripeSubscriptionObject> = {},
): StripeSubscriptionObject {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    current_period_end: seconds('2026-07-15T12:00:00Z'),
    cancel_at_period_end: false,
    trial_end: null,
    items: { data: [{ price: { id: 'price_pro' } }] },
    metadata: { account_id: 'acct_1' },
    ...overrides,
  };
}

function event(object: StripeSubscriptionObject, occurredAt: string, type?: string) {
  return {
    eventId: `evt_${occurredAt}`,
    eventType: type ?? 'customer.subscription.updated',
    occurredAt: new Date(occurredAt),
    payload: { data: { object } },
  };
}

describe('subscription lifecycle', () => {
  test('a created event produces an entitled subscription', async () => {
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await handler.handle(
      event(stripeObject(), '2026-06-15T12:00:00Z', 'customer.subscription.created'),
    );

    const stored = await repository.findActiveForAccount('acct_1');
    assert.equal(stored?.status, 'active');
    assert.equal(
      hasEntitlement(stored, { now: new Date('2026-06-20T00:00:00Z') }).granted,
      true,
    );
  });

  test('an upgrade replaces the price without touching anything else', async () => {
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await handler.handle(event(stripeObject(), '2026-06-15T12:00:00Z'));
    await handler.handle(
      event(stripeObject({ items: { data: [{ price: { id: 'price_enterprise' } }] } }),
        '2026-06-16T12:00:00Z'),
    );

    const stored = await repository.findById('sub_1');
    assert.equal(stored?.priceId, 'price_enterprise');
    // invariant: amounts-are-never-computed-locally — there is no local
    // proration arithmetic anywhere. Stripe computed it; we store the result.
    assert.equal(repository.all().length, 1, 'an upgrade must not create a second row');
  });

  // invariant: subscription-state-is-derived-not-accumulated
  test('replaying the same event repeatedly leaves identical state', async () => {
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);
    const e = event(stripeObject(), '2026-06-15T12:00:00Z');

    await handler.handle(e);
    const afterOnce = { ...(await repository.findById('sub_1'))! };
    await handler.handle(e);
    await handler.handle(e);
    const afterThrice = await repository.findById('sub_1');

    assert.deepEqual(afterThrice, afterOnce);
    assert.equal(repository.all().length, 1);
  });

  // invariant: stale-update-rejected
  test('a late-arriving older event does not revert newer state', async () => {
    // The classic billing corruption: an upgrade at 10:05 is applied, then a
    // redelivered downgrade from 10:00 arrives and silently reverts it. The
    // customer is charged for Enterprise while being served the Pro plan.
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await handler.handle(
      event(stripeObject({ items: { data: [{ price: { id: 'price_enterprise' } }] } }),
        '2026-06-15T10:05:00Z'),
    );
    await handler.handle(
      event(stripeObject({ items: { data: [{ price: { id: 'price_pro' } }] } }),
        '2026-06-15T10:00:00Z'),
    );

    const stored = await repository.findById('sub_1');
    assert.equal(stored?.priceId, 'price_enterprise', 'newer state must survive');
  });

  test('cancellation scheduled at period end keeps access until then', async () => {
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await handler.handle(event(stripeObject(), '2026-06-15T12:00:00Z'));
    await handler.handle(
      event(stripeObject({ cancel_at_period_end: true }), '2026-06-16T12:00:00Z'),
    );

    const stored = await repository.findById('sub_1');
    const entitlement = hasEntitlement(stored, { now: new Date('2026-06-20T00:00:00Z') });

    assert.equal(entitlement.granted, true);
    assert.equal(entitlement.reason, 'cancelled-but-paid-through');
  });

  test('a deleted event ends entitlement', async () => {
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await handler.handle(event(stripeObject(), '2026-06-15T12:00:00Z'));
    await handler.handle(
      event(stripeObject({ status: 'canceled' }), '2026-07-15T12:00:01Z',
        'customer.subscription.deleted'),
    );

    const stored = await repository.findById('sub_1');
    assert.equal(hasEntitlement(stored, { now: new Date('2026-07-16T00:00:00Z') }).granted, false);
  });

  test('trial_will_end is a notification and changes nothing', async () => {
    // Stripe sends it three days ahead with the subscription still trialing.
    // Projecting it would advance appliedAt without any real change, which
    // would then suppress a genuine older-but-unapplied event.
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await handler.handle(
      event(stripeObject({ status: 'trialing' }), '2026-06-15T12:00:00Z'),
    );
    const before = { ...(await repository.findById('sub_1'))! };

    await handler.handle(
      event(stripeObject({ status: 'trialing' }), '2026-06-16T12:00:00Z',
        'customer.subscription.trial_will_end'),
    );

    assert.deepEqual(await repository.findById('sub_1'), before);
  });

  test('a payload with no account link is dead-lettered, not retried', async () => {
    const repository = new FakeSubscriptionRepository();
    const handler = new SubscriptionHandler(repository);

    await assert.rejects(
      () => handler.handle(event(stripeObject({ metadata: {} }), '2026-06-15T12:00:00Z')),
      PermanentSubscriptionError,
    );
    assert.equal(repository.all().length, 0);
  });

  test('a database failure propagates so the engine retries it', async () => {
    // Must NOT be a permanent error: the engine distinguishes the two, and
    // dead-lettering a transient outage loses the event.
    const repository = new FakeSubscriptionRepository();
    repository.upsertIfNewer = async () => {
      throw new Error('connection terminated unexpectedly');
    };
    const handler = new SubscriptionHandler(repository);

    await assert.rejects(
      () => handler.handle(event(stripeObject(), '2026-06-15T12:00:00Z')),
      (error: Error) => {
        assert.equal(error instanceof PermanentSubscriptionError, false);
        return true;
      },
    );
  });
});

describe('reconciliation', () => {
  function fakeStripe(objects: Record<string, StripeSubscriptionObject>) {
    const client: StripeSubscriptionClient = {
      subscriptions: {
        async retrieve(id) {
          const object = objects[id];
          if (!object) throw new Error(`No such subscription: ${id}`);
          return object;
        },
      },
    };
    return client;
  }

  const localRow = {
    id: 'sub_1',
    accountId: 'acct_1',
    stripeCustomerId: 'cus_1',
    status: 'active' as const,
    priceId: 'price_pro',
    currentPeriodEnd: new Date('2026-07-15T12:00:00Z'),
    cancelAtPeriodEnd: false,
    trialEnd: null,
    appliedAt: new Date('2026-06-15T12:00:00Z'),
  };

  // invariant: reconciliation-closes-webhook-gaps
  test('a missed cancellation is corrected by reconciliation', async () => {
    // The endpoint was down past Stripe's retry window, so the cancellation
    // webhook never landed. Nothing in the webhook path can detect this —
    // the symptom is an event that never arrived. Only a pull finds it.
    const repository = new FakeSubscriptionRepository();
    repository.seed(localRow, new Date('2026-06-15T12:00:00Z'));

    const drifts: Array<{ was: string; now: string }> = [];
    const service = new ReconciliationService(
      fakeStripe({ sub_1: stripeObject({ status: 'canceled' }) }),
      repository,
      (drift) => drifts.push(drift),
    );

    const summary = await service.reconcile({
      staleAfter: new Date('2026-06-20T00:00:00Z'),
      now: () => new Date('2026-06-21T00:00:00Z'),
    });

    assert.equal(summary.checked, 1);
    assert.equal(summary.corrected, 1);
    assert.equal((await repository.findById('sub_1'))?.status, 'canceled');
    // Worth alerting on: steady drift means webhook delivery is broken and
    // reconciliation is masking the cause rather than fixing it.
    assert.deepEqual(drifts, [{ subscriptionId: 'sub_1', was: 'active', now: 'canceled' }]);
  });

  test('state that already agrees is left alone', async () => {
    const repository = new FakeSubscriptionRepository();
    repository.seed(localRow, new Date('2026-06-15T12:00:00Z'));

    const service = new ReconciliationService(
      fakeStripe({ sub_1: stripeObject({ status: 'active' }) }),
      repository,
    );

    const summary = await service.reconcile({
      staleAfter: new Date('2026-06-20T00:00:00Z'),
      now: () => new Date('2026-06-21T00:00:00Z'),
    });

    assert.equal(summary.corrected, 0);
    assert.equal(summary.unchanged, 1);
  });

  test('one unreachable subscription does not abort the pass', async () => {
    // A safety net that stops at the first snag is not a safety net.
    const repository = new FakeSubscriptionRepository();
    repository.seed({ ...localRow, id: 'sub_missing' }, new Date(0));
    repository.seed({ ...localRow, id: 'sub_ok' }, new Date(0));

    const service = new ReconciliationService(
      fakeStripe({ sub_ok: stripeObject({ id: 'sub_ok', status: 'past_due' }) }),
      repository,
    );

    const summary = await service.reconcile({
      staleAfter: new Date('2026-06-20T00:00:00Z'),
      now: () => new Date('2026-06-21T00:00:00Z'),
    });

    assert.equal(summary.failed, 1);
    assert.equal(summary.checked, 2);
    assert.equal((await repository.findById('sub_ok'))?.status, 'past_due');
  });

  test('terminal subscriptions are not re-read from Stripe', async () => {
    // Re-reading rows that can never change again just spends rate limit.
    const repository = new FakeSubscriptionRepository();
    repository.seed({ ...localRow, status: 'canceled' }, new Date(0));

    const service = new ReconciliationService(fakeStripe({}), repository);
    const summary = await service.reconcile({
      staleAfter: new Date('2026-06-20T00:00:00Z'),
    });

    assert.equal(summary.checked, 0);
  });
});
