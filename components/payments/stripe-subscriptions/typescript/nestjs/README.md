# stripe-subscriptions

Stripe subscription billing for NestJS + PostgreSQL.

Depends on `webhook-engine`, which was installed alongside this. That component
owns signature verification, deduplication, ordering, retries and
dead-lettering; this one owns what the events *mean*.

This code is yours now. `bkit diff` shows your edits versus upstream.

---

## What this handles that a from-scratch implementation usually doesn't

| Failure mode | Where |
|---|---|
| A retried webhook double-applies a change | `projection.ts` — pure projection, no read-modify-write |
| A late event reverts newer state | `ON CONFLICT ... WHERE applied_at <= EXCLUDED.applied_at` |
| Reconciliation overwrites a fresher webhook | same guard — both ingresses share it |
| One account acquires two Stripe customers | unique constraint + Stripe idempotency key |
| A double-clicked upgrade creates two subscriptions | derived idempotency key on the session |
| Later events can't be linked to an account | `subscription_data.metadata`, not session metadata |
| An abandoned checkout grants free access | `incomplete` is not entitlement |
| Cancelling instantly revokes paid-for time | `cancel_at_period_end` keeps access |
| One failed payment churns a good customer | bounded past-due grace |
| A new Stripe status silently grants or denies | throws instead of guessing |
| Entitlement checks add Stripe latency to every request | pure function over local state |
| Undelivered webhooks leave billing wrong forever | `ReconciliationService` |

Run `bkit inspect stripe-subscriptions` for the full invariant list with
rationales, or `bkit verify` to confirm each is still mapped to a test.

---

## Setup

### 1. Apply the migration

```bash
psql "$DATABASE_URL" -f migrations/0001_create_subscriptions.sql
```

Read it first. The two unique constraints in it are load-bearing.

### 2. Register the module

```ts
// app.module.ts
import { WebhookModule } from './webhooks/webhook.module';
import { BillingModule } from './billing/billing.module';

@Module({ imports: [WebhookModule, BillingModule] })
export class AppModule {}
```

### 3. Wire the handler into webhook-engine — required

This component *supplies* the handler; `webhook-engine` *delivers* to it.
Nothing happens until you connect them.

```ts
// src/webhooks/handlers/registry.ts
import { SubscriptionHandler } from '../../billing/handlers/subscription.handler';
import { PostgresSubscriptionRepository } from '../../billing/postgres-repository';

export const handlers = [
  new SubscriptionHandler(new PostgresSubscriptionRepository(pool)),
];
```

### 4. Configure Stripe

Send `customer.subscription.*` to your webhook endpoint. Copy `.env.example`
entries into your `.env`.

### 5. Schedule reconciliation — do not skip this

```ts
@Cron('0 * * * *')
async reconcile() {
  await this.reconciliation.reconcile({
    staleAfter: new Date(Date.now() - 6 * 60 * 60 * 1000),
    limit: 200,
  });
}
```

Without it, any webhook Stripe fails to deliver leaves billing state wrong
permanently, and nothing in the webhook path can detect that — the symptom is
an event that never arrived.

---

## Using it

```ts
// Start a purchase
const session = await this.checkout.createSession({
  accountId: user.accountId,
  priceId: 'price_pro',
  successUrl: 'https://app.example.com/billing/done',
  cancelUrl: 'https://app.example.com/billing',
});

// Gate a feature — a database read and a pure function, no network call
if (!(await this.entitlement.isEntitled(user.accountId))) {
  throw new ForbiddenException('subscription required');
}

// Show *why*, for a useful billing banner
const { granted, reason, until } = await this.entitlement.check(user.accountId);
// reason: 'past-due-within-grace' -> "Update your card by <until>"
```

---

## Deliberate omissions

**No local proration arithmetic.** Prorations, totals and tax come from Stripe.
Reimplementing that math means agreeing with Stripe to the cent across cycle
changes, trials, tax and currency rounding — the drift surfaces as a customer
disputing their invoice.

**No invoice or payment-intent handling.** This component projects
*subscriptions*. Invoice events are a separate concern and a separate component.

**Statuses are not collapsed to a boolean.** `incomplete` (never paid) and
`past_due` (card just failed) need different treatment, and that distinction
cannot be recovered once discarded.

---

## Running the tests

```bash
npx tsx --test src/billing/__tests__/*.test.ts                      # 47, no database
TEST_DATABASE_URL=postgresql://... \
  npx tsx --test src/billing/__tests__/postgres.integration.test.ts  # 12, real Postgres
```

Two invariants — `stale-update-rejected` and `customer-created-once` — live in
SQL and are only provable by the integration suite. `bkit verify` marks them as
needing a live database rather than implying they were checked.

**Not covered:** no test runs against Stripe's own API. The Stripe client is
faked, so these prove *our* handling, not that Stripe behaves as documented.
Use `stripe trigger` against a test key before trusting it in production.
