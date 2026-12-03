// bkit:managed stripe-subscriptions@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  projectSubscription,
  shouldApply,
  MalformedSubscriptionError,
} from '../projection';
import type { StripeSubscriptionObject, Subscription } from '../types';

const OCCURRED_AT = new Date('2026-06-15T12:00:00Z');
const PERIOD_END_SECONDS = Math.floor(new Date('2026-07-15T12:00:00Z').getTime() / 1000);

function stripeObject(
  overrides: Partial<StripeSubscriptionObject> = {},
): StripeSubscriptionObject {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    current_period_end: PERIOD_END_SECONDS,
    cancel_at_period_end: false,
    trial_end: null,
    items: { data: [{ price: { id: 'price_pro' } }] },
    metadata: { account_id: 'acct_1' },
    ...overrides,
  };
}

describe('projection', () => {
  test('maps a Stripe subscription onto local state', () => {
    const result = projectSubscription(stripeObject(), { occurredAt: OCCURRED_AT });

    assert.equal(result.id, 'sub_1');
    assert.equal(result.accountId, 'acct_1');
    assert.equal(result.stripeCustomerId, 'cus_1');
    assert.equal(result.status, 'active');
    assert.equal(result.priceId, 'price_pro');
    assert.equal(result.currentPeriodEnd.toISOString(), '2026-07-15T12:00:00.000Z');
    assert.equal(result.appliedAt.toISOString(), OCCURRED_AT.toISOString());
  });

  // invariant: subscription-state-is-derived-not-accumulated
  test('projection depends only on the payload, never on prior state', () => {
    // The webhook engine guarantees at-least-once delivery to a handler, so
    // any read-modify-write here corrupts state on the first retry. Projecting
    // the same event repeatedly must be indistinguishable from doing it once.
    const object = stripeObject();

    const once = projectSubscription(object, { occurredAt: OCCURRED_AT });
    const twice = projectSubscription(object, { occurredAt: OCCURRED_AT });
    const thrice = projectSubscription(object, { occurredAt: OCCURRED_AT });

    assert.deepEqual(once, twice);
    assert.deepEqual(twice, thrice);
  });

  test('converts Stripe seconds to milliseconds', () => {
    // Off-by-1000 here silently places every period end in 1970, so every
    // customer loses access at once.
    const result = projectSubscription(stripeObject(), { occurredAt: OCCURRED_AT });
    assert.equal(result.currentPeriodEnd.getUTCFullYear(), 2026);
  });

  test('accepts an expanded customer object as well as an id', () => {
    // Stripe returns one or the other depending on request expansion. Relying
    // on only one breaks the day someone changes an expand parameter.
    const result = projectSubscription(
      stripeObject({ customer: { id: 'cus_expanded' } }),
      { occurredAt: OCCURRED_AT },
    );
    assert.equal(result.stripeCustomerId, 'cus_expanded');
  });

  test('carries cancel_at_period_end through rather than inferring it', () => {
    const result = projectSubscription(
      stripeObject({ cancel_at_period_end: true }),
      { occurredAt: OCCURRED_AT },
    );
    assert.equal(result.cancelAtPeriodEnd, true);
    // Status stays active: Stripe does not change it until the period ends.
    assert.equal(result.status, 'active');
  });

  // invariant: account-link-survives-checkout
  test('a payload with no account link is rejected loudly', () => {
    // Without the link the subscription belongs to nobody. An orphan row that
    // grants no access is far harder to notice, and to reconcile, than a
    // dead-lettered event.
    assert.throws(
      () => projectSubscription(stripeObject({ metadata: {} }), { occurredAt: OCCURRED_AT }),
      MalformedSubscriptionError,
    );
  });

  test('an explicit accountId overrides missing metadata', () => {
    // Reconciliation reads from the API, where metadata may predate the
    // convention, and already knows the account from the local row.
    const result = projectSubscription(stripeObject({ metadata: {} }), {
      accountId: 'acct_from_local',
      occurredAt: OCCURRED_AT,
    });
    assert.equal(result.accountId, 'acct_from_local');
  });

  test('a payload with no price is rejected', () => {
    assert.throws(
      () => projectSubscription(stripeObject({ items: { data: [] } }), { occurredAt: OCCURRED_AT }),
      MalformedSubscriptionError,
    );
  });

  test('a payload with no period end is rejected', () => {
    assert.throws(
      () =>
        projectSubscription(
          stripeObject({ current_period_end: undefined as never }),
          { occurredAt: OCCURRED_AT },
        ),
      MalformedSubscriptionError,
    );
  });
});

describe('staleness', () => {
  function local(appliedAt: string): Subscription {
    return {
      id: 'sub_1',
      accountId: 'acct_1',
      stripeCustomerId: 'cus_1',
      status: 'active',
      priceId: 'price_pro',
      currentPeriodEnd: new Date('2026-07-15T12:00:00Z'),
      cancelAtPeriodEnd: false,
      trialEnd: null,
      appliedAt: new Date(appliedAt),
    };
  }

  test('applies when nothing is stored yet', () => {
    assert.equal(shouldApply(local('2026-06-15T12:00:00Z'), null).apply, true);
  });

  test('applies newer state over older', () => {
    const decision = shouldApply(
      local('2026-06-15T12:05:00Z'),
      local('2026-06-15T12:00:00Z'),
    );
    assert.equal(decision.apply, true);
  });

  // invariant: stale-update-rejected
  test('refuses to write state older than what is stored', () => {
    // This is the second ingress the webhook engine cannot see: a
    // reconciliation pull that started before a webhook arrived can finish
    // after it. Without this, it silently reverts the newer state.
    const decision = shouldApply(
      local('2026-06-15T12:00:00Z'),
      local('2026-06-15T12:05:00Z'),
    );

    assert.equal(decision.apply, false);
    assert.match(decision.reason, /already applied/);
  });

  test('a redelivery at the same instant is allowed and idempotent', () => {
    // The projection is absolute, so rewriting identical state changes
    // nothing. Rejecting it would fail a legitimate retry for no benefit.
    const decision = shouldApply(
      local('2026-06-15T12:00:00Z'),
      local('2026-06-15T12:00:00Z'),
    );
    assert.equal(decision.apply, true);
  });
});
