// bkit:managed stripe-subscriptions@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { hasEntitlement, isEntitled } from '../entitlement';
import { UnknownSubscriptionStatusError, type Subscription } from '../types';

const NOW = new Date('2026-06-15T12:00:00Z');
const LATER = new Date('2026-07-15T12:00:00Z');

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'sub_1',
    accountId: 'acct_1',
    stripeCustomerId: 'cus_1',
    status: 'active',
    priceId: 'price_pro',
    currentPeriodEnd: LATER,
    cancelAtPeriodEnd: false,
    trialEnd: null,
    appliedAt: NOW,
    ...overrides,
  };
}

describe('entitlement', () => {
  test('an active subscription grants access until the period ends', () => {
    const result = hasEntitlement(subscription(), { now: NOW });

    assert.equal(result.granted, true);
    assert.equal(result.reason, 'active');
    assert.equal(result.until?.toISOString(), LATER.toISOString());
  });

  test('a trialing subscription grants access until the trial ends', () => {
    const trialEnd = new Date('2026-06-20T12:00:00Z');
    const result = hasEntitlement(
      subscription({ status: 'trialing', trialEnd }),
      { now: NOW },
    );

    assert.equal(result.granted, true);
    assert.equal(result.reason, 'trialing');
    assert.equal(result.until?.toISOString(), trialEnd.toISOString());
  });

  test('an expired trial does not keep granting access', () => {
    // Webhook delivery is not instantaneous. If the trial lapsed and no event
    // has arrived yet, deny — a trial that silently keeps working is revenue
    // leaking with no signal that it is happening.
    const result = hasEntitlement(
      subscription({ status: 'trialing', trialEnd: new Date('2026-06-01T00:00:00Z') }),
      { now: NOW },
    );

    assert.equal(result.granted, false);
    assert.equal(result.reason, 'period-expired');
  });

  // invariant: cancellation-at-period-end-retains-access
  test('a subscription cancelled at period end keeps access until then', () => {
    // The customer has paid through currentPeriodEnd. Revoking at the moment
    // they click cancel takes back time they already bought — one of the most
    // common and most complained-about billing bugs.
    const result = hasEntitlement(
      subscription({ status: 'active', cancelAtPeriodEnd: true }),
      { now: NOW },
    );

    assert.equal(result.granted, true);
    assert.equal(result.reason, 'cancelled-but-paid-through');
    assert.equal(result.until?.toISOString(), LATER.toISOString());
  });

  test('access lapses once a cancelled period actually ends', () => {
    const result = hasEntitlement(
      subscription({ status: 'active', cancelAtPeriodEnd: true }),
      { now: new Date('2026-08-01T00:00:00Z') },
    );

    assert.equal(result.granted, false);
    assert.equal(result.reason, 'period-expired');
  });

  // invariant: past-due-has-bounded-grace
  test('past_due keeps access inside the grace window', () => {
    // Stripe retries a failed payment over several days. Cutting access on the
    // first failure churns customers whose card merely expired.
    const periodEnd = new Date('2026-06-14T12:00:00Z'); // ended yesterday
    const result = hasEntitlement(
      subscription({ status: 'past_due', currentPeriodEnd: periodEnd }),
      { now: NOW, policy: { pastDueGraceMs: 3 * 24 * 60 * 60 * 1000 } },
    );

    assert.equal(result.granted, true);
    assert.equal(result.reason, 'past-due-within-grace');
  });

  test('past_due loses access once the grace window closes', () => {
    // Bounded, or it quietly becomes free service.
    const periodEnd = new Date('2026-06-01T12:00:00Z'); // two weeks ago
    const result = hasEntitlement(
      subscription({ status: 'past_due', currentPeriodEnd: periodEnd }),
      { now: NOW, policy: { pastDueGraceMs: 3 * 24 * 60 * 60 * 1000 } },
    );

    assert.equal(result.granted, false);
    assert.equal(result.reason, 'past-due-grace-expired');
  });

  // invariant: incomplete-grants-no-access
  test('an incomplete subscription grants nothing', () => {
    // `incomplete` means the first payment never succeeded. Treating it as
    // active hands out the product for free to anyone who starts a checkout
    // and abandons it at the card step.
    for (const status of ['incomplete', 'incomplete_expired'] as const) {
      const result = hasEntitlement(subscription({ status }), { now: NOW });
      assert.equal(result.granted, false, `${status} must not grant access`);
      assert.equal(result.reason, 'never-activated');
    }
  });

  test('canceled, unpaid and paused all deny access', () => {
    for (const status of ['canceled', 'unpaid', 'paused'] as const) {
      assert.equal(isEntitled(subscription({ status }), { now: NOW }), false, status);
    }
  });

  test('no subscription means no access', () => {
    const result = hasEntitlement(null, { now: NOW });
    assert.equal(result.granted, false);
    assert.equal(result.reason, 'no-subscription');
  });

  // invariant: unknown-status-fails-closed
  test('an unrecognised status throws rather than guessing', () => {
    // Stripe adds statuses over time (`paused` arrived years after the rest).
    // Defaulting unknown to "active" gives away the product; defaulting to
    // "inactive" locks out paying customers. Neither is safe, so refuse.
    assert.throws(
      () =>
        hasEntitlement(
          subscription({ status: 'some_future_status' as never }),
          { now: NOW },
        ),
      UnknownSubscriptionStatusError,
    );
  });

  // invariant: entitlement-check-never-calls-stripe
  test('entitlement is a pure function of local state', () => {
    // Guards the hot path. If this ever needs a Stripe client, every API
    // request in the application inherits Stripe's latency and uptime.
    assert.equal(hasEntitlement.length <= 2, true);

    const sub = subscription();
    const first = hasEntitlement(sub, { now: NOW });
    const second = hasEntitlement(sub, { now: NOW });

    assert.deepEqual(first, second, 'must be deterministic');
  });

  test('the grace policy is configurable per application', () => {
    const periodEnd = new Date('2026-06-14T12:00:00Z');
    const generous = hasEntitlement(
      subscription({ status: 'past_due', currentPeriodEnd: periodEnd }),
      { now: NOW, policy: { pastDueGraceMs: 30 * 24 * 60 * 60 * 1000 } },
    );
    const strict = hasEntitlement(
      subscription({ status: 'past_due', currentPeriodEnd: periodEnd }),
      { now: NOW, policy: { pastDueGraceMs: 0 } },
    );

    assert.equal(generous.granted, true);
    assert.equal(strict.granted, false);
  });
});
