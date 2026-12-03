// bkit:managed stripe-subscriptions@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CheckoutService, type StripeCheckoutClient } from '../checkout.service';
import { FakeSubscriptionRepository } from './fake-repository';

/** Records what was sent to Stripe, and honours idempotency keys like Stripe does. */
function fakeStripe() {
  const customerCalls: Array<{ params: unknown; idempotencyKey?: string }> = [];
  const sessionCalls: Array<{ params: any; idempotencyKey?: string }> = [];
  const customersByKey = new Map<string, { id: string }>();
  const sessionsByKey = new Map<string, { id: string; url: string | null }>();
  let counter = 0;

  const client: StripeCheckoutClient = {
    customers: {
      async create(params, options) {
        customerCalls.push({ params, idempotencyKey: options?.idempotencyKey });
        const key = options?.idempotencyKey;
        // Stripe returns the ORIGINAL object for a repeated idempotency key
        // rather than creating a second one.
        if (key && customersByKey.has(key)) return customersByKey.get(key)!;
        const created = { id: `cus_${++counter}` };
        if (key) customersByKey.set(key, created);
        return created;
      },
    },
    checkout: {
      sessions: {
        async create(params, options) {
          sessionCalls.push({ params, idempotencyKey: options?.idempotencyKey });
          const key = options?.idempotencyKey;
          if (key && sessionsByKey.has(key)) return sessionsByKey.get(key)!;
          const created = { id: `cs_${++counter}`, url: 'https://checkout.stripe.com/x' };
          if (key) sessionsByKey.set(key, created);
          return created;
        },
      },
    },
  };

  return { client, customerCalls, sessionCalls };
}

const request = {
  accountId: 'acct_1',
  priceId: 'price_pro',
  successUrl: 'https://app.example.com/ok',
  cancelUrl: 'https://app.example.com/cancel',
};

describe('checkout', () => {
  test('creates a customer and a session', async () => {
    const { client, sessionCalls } = fakeStripe();
    const repository = new FakeSubscriptionRepository();
    const service = new CheckoutService(client, repository);

    const session = await service.createSession(request);

    assert.ok(session.id.startsWith('cs_'));
    assert.equal(repository.customerCount(), 1);
    assert.equal(sessionCalls[0]?.params.mode, 'subscription');
  });

  test('reuses an existing customer instead of creating another', async () => {
    const { client, customerCalls } = fakeStripe();
    const repository = new FakeSubscriptionRepository();
    const service = new CheckoutService(client, repository);

    await service.ensureCustomer('acct_1');
    await service.ensureCustomer('acct_1');
    await service.ensureCustomer('acct_1');

    assert.equal(customerCalls.length, 1, 'Stripe must be called only once');
    assert.equal(repository.customerCount(), 1);
  });

  // invariant: customer-created-once
  test('concurrent checkouts for one account yield a single customer', async () => {
    // Two Stripe customers for one account splits the billing history in two
    // and makes the second subscription invisible to customer-scoped queries.
    // Recovering from it requires manual merging in the Stripe dashboard.
    const { client, customerCalls } = fakeStripe();
    const repository = new FakeSubscriptionRepository();
    repository.writeDelay = 10; // force the callers to interleave
    const service = new CheckoutService(client, repository);

    const ids = await Promise.all([
      service.ensureCustomer('acct_1'),
      service.ensureCustomer('acct_1'),
      service.ensureCustomer('acct_1'),
      service.ensureCustomer('acct_1'),
    ]);

    assert.equal(new Set(ids).size, 1, 'all callers must converge on one customer');
    assert.equal(repository.customerCount(), 1);
    // Even where the race reached Stripe more than once, the idempotency key
    // means Stripe returned the same customer rather than minting new ones.
    const keys = new Set(customerCalls.map((call) => call.idempotencyKey));
    assert.equal(keys.size, 1);
    assert.equal(keys.has('customer:acct_1'), true);
  });

  // invariant: checkout-session-idempotent
  test('a repeated identical checkout reuses one session', async () => {
    // A double-clicked upgrade button or a refreshed page must not produce two
    // sessions, which can become two subscriptions and two charges.
    const { client } = fakeStripe();
    const service = new CheckoutService(client, new FakeSubscriptionRepository());

    const first = await service.createSession(request);
    const second = await service.createSession(request);

    assert.equal(first.id, second.id);
  });

  test('a different plan still gets its own session', async () => {
    // The key must not be so coarse that a genuine plan change is swallowed.
    const { client } = fakeStripe();
    const service = new CheckoutService(client, new FakeSubscriptionRepository());

    const pro = await service.createSession(request);
    const enterprise = await service.createSession({
      ...request,
      priceId: 'price_enterprise',
    });

    assert.notEqual(pro.id, enterprise.id);
  });

  test('an explicit intent key overrides the derived one', async () => {
    const { client, sessionCalls } = fakeStripe();
    const service = new CheckoutService(client, new FakeSubscriptionRepository());

    await service.createSession({ ...request, intentKey: 'intent_abc' });

    assert.equal(sessionCalls[0]?.idempotencyKey, 'intent_abc');
  });

  // invariant: account-link-survives-checkout
  test('the account id is attached to the subscription, not only the session', async () => {
    // Subscription webhooks carry only Stripe ids. The session's metadata is
    // NOT included in `customer.subscription.*` events, so metadata set only
    // there leaves every later event unattributable.
    const { client, sessionCalls } = fakeStripe();
    const service = new CheckoutService(client, new FakeSubscriptionRepository());

    await service.createSession(request);

    const params = sessionCalls[0]!.params;
    assert.equal(
      params.subscription_data?.metadata?.account_id,
      'acct_1',
      'account_id must be on subscription_data or subscription events cannot be attributed',
    );
  });

  test('the customer carries the account id for dashboard traceability', async () => {
    const { client, customerCalls } = fakeStripe();
    const service = new CheckoutService(client, new FakeSubscriptionRepository());

    await service.ensureCustomer('acct_1', 'user@example.com');

    const params = customerCalls[0]!.params as { metadata?: Record<string, string> };
    assert.equal(params.metadata?.['account_id'], 'acct_1');
  });
});
