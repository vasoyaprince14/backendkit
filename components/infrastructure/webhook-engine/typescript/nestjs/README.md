# webhook-engine

Inbound webhook processing for NestJS + PostgreSQL.

This code is **yours now**. Edit it. `bkit diff` will show you what you changed
versus what upstream changed, and `bkit update` will refuse to clobber your edits.

---

## What this handles that a from-scratch implementation usually doesn't

| Failure mode | Where it's handled |
|---|---|
| Signature checked against a re-serialised body, so every request fails | `signature.ts` + raw-body setup below |
| Timing attack on digest comparison | `signature.ts` — `timingSafeEqual` |
| A captured valid request replayed forever | `signature.ts` — tolerance window |
| Duplicate delivery running your handler twice | unique index on `(source, event_id)` |
| Two concurrent deliveries racing a check-then-insert | `INSERT ... ON CONFLICT DO NOTHING` |
| A late event reverting newer state | `dispatch.ts` — per-resource ordering |
| Retry storms hitting an already-struggling dependency | `backoff.ts` — full jitter |
| One poison event stalling the whole queue | attempt bound → `dead_lettered` |
| Provider timing out and redelivering because you processed inline | 202 before dispatch |

Each row maps to a named test. Run `bkit inspect webhook-engine` to see the
invariant list, or `bkit verify` to check they are still wired up.

---

## Setup

### 1. Apply the migration

```bash
psql "$DATABASE_URL" -f migrations/0001_create_webhook_events.sql
```

Read it first. It is commented, and the unique index in it *is* the
deduplication guarantee — the application code depends on it.

### 2. Enable raw body capture — required

**Signature verification cannot work without this step.** Nest's JSON parser
consumes the request body and discards the original bytes; verifying against
`JSON.stringify(req.body)` compares different bytes than the sender signed, so
every webhook would be rejected.

In `main.ts`:

```ts
const app = await NestFactory.create(AppModule, { rawBody: true });
```

Nest v10+ exposes `request.rawBody` with that flag. If you build the Express
adapter yourself instead:

```ts
app.use(
  '/webhooks',
  express.raw({ type: 'application/json' }),
);
```

The controller throws a loud error if `rawBody` is missing, rather than
failing verification silently.

### 3. Register the module

```ts
// app.module.ts
import { WebhookModule } from './webhooks/webhook.module';

@Module({ imports: [WebhookModule] })
export class AppModule {}
```

### 4. Set environment variables

Copy `.env.example` entries into your `.env`.

### 5. Write your handlers

Edit `handlers/registry.ts` and replace `ExampleSubscriptionHandler`.

```ts
export class SubscriptionHandler implements WebhookHandler {
  readonly eventTypes = ['customer.subscription.updated'] as const;

  async handle(event: WebhookEvent) {
    // Must be idempotent — see below.
  }
}
```

---

## The two rules for handlers

**1. Be idempotent.** The engine delivers each event to your handler once, but a
handler that throws partway through is re-run from the beginning. Write absolute
assignments (`status = 'active'`), not read-modify-write (`credits += 10`).

**2. Distinguish permanent from transient failures.**

```ts
throw new Error('database unreachable');          // retried with backoff
throw new PermanentHandlerError('no such user');  // dead-lettered immediately
```

Retrying a malformed payload eight times helps nobody and delays the events
behind it.

---

## Running the tests

```bash
npx tsx --test test/webhooks/*.test.ts
```

29 tests, no database required. They cover the invariants listed above.

**What they do not cover:** these are unit tests against an in-memory store.
They prove the *engine* never does a check-then-insert, but they cannot prove
PostgreSQL's unique index behaves correctly under real concurrency. That needs
an integration test against a live database, which this component does not ship
yet — the manifest reports `integrationTests: false` for that reason.

---

## Operating it

Find what is stuck:

```sql
SELECT event_id, event_type, attempts, last_error, received_at
  FROM webhook_events
 WHERE status = 'dead_lettered'
 ORDER BY received_at DESC;
```

Replay one after fixing the cause:

```ts
await dispatcher.replay('stripe', 'evt_123');
```

Find events superseded by out-of-order protection (if this is non-zero and
growing, your `resourceId` mapping is probably wrong):

```sql
SELECT count(*) FROM webhook_events WHERE status = 'superseded';
```

### Recovering crashed workers

A worker that dies mid-batch leaves rows in `processing`. The shipped poller
does not sweep these. Add this if you run multiple workers:

```sql
UPDATE webhook_events
   SET status = 'pending', next_attempt_at = now()
 WHERE status = 'processing'
   AND received_at < now() - interval '15 minutes';
```

---

## Swapping the storage layer

`repository.ts` is an interface. To use Prisma or Drizzle instead of raw `pg`,
implement it and change the `WEBHOOK_REPOSITORY` provider in `webhook.module.ts`.
The invariants live in the engine, not the driver — but keep `insertIfAbsent`
atomic, or `concurrent-duplicate-safe` breaks without any test failing.
