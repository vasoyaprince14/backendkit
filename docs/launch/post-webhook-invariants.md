# The ten things that break webhook processing in production

*Draft. Target: personal blog / Dev.to, then Hacker News. ~8 min read.*

---

Ask any coding agent to "handle Stripe webhooks" and you get working code in
about thirty seconds. Signature check, a handler, a database write. It looks
right. It passes review. It ships.

Then, somewhere between week two and month six, one of these happens.

I went looking for the complete list. Here it is, along with what each one
actually costs you.

---

## 1. The signature check that fails for every legitimate request

Your framework parses the JSON body. You verify the signature against
`JSON.stringify(req.body)`. It never matches.

It never matches because `JSON.stringify` does not reproduce the bytes the
sender signed. Key order changes. Whitespace normalises. `{"b":1,  "a":2}`
becomes `{"b":1,"a":2}` — a different string, a different HMAC.

Express's `json()` middleware discards the raw body by default. So does most
everything else. You have to capture the raw bytes *before* parsing, which
means this is a framework-wiring problem, not a handler problem — and that is
exactly why it survives code review. The handler looks fine.

```ts
const app = await NestFactory.create(AppModule, { rawBody: true });
```

**Cost:** every webhook rejected. Usually caught in staging. Occasionally not.

---

## 2. The digest comparison that leaks the signature

```ts
if (computed === received) { /* ... */ }
```

String comparison short-circuits on the first differing byte. The timing
difference is small, but it is measurable across enough requests, and it lets
an attacker recover a valid signature one byte at a time.

Use `crypto.timingSafeEqual`. And compare lengths first — `timingSafeEqual`
throws on a length mismatch, which is itself a timing signal.

**Cost:** forged webhooks. Low likelihood, total compromise.

---

## 3. The valid signature that never expires

A signature proves the payload came from the sender. It does not prove *when*.

Capture one valid request and you can replay it forever — refund processed,
subscription re-activated, credits granted, as many times as you like.

That is why providers put a timestamp in the signature header and sign
`timestamp.payload` rather than just `payload`. You have to actually check it:

```ts
if (Math.abs(now() / 1000 - timestamp) > toleranceSeconds) reject();
```

Check it in *both* directions. A far-future timestamp stays valid for as long
as it is ahead.

**Cost:** replayable state changes, indefinitely.

---

## 4. Duplicate delivery, which is not an error

Every major provider guarantees *at-least-once* delivery. Duplicates are normal
operation, not an exception path. If your handler grants credits, a duplicate
grants them twice.

Deduplicate on the sender's event id. Which leads directly to:

---

## 5. The check-then-insert race

```ts
const existing = await db.findEvent(event.id);
if (existing) return;
await db.insertEvent(event);   // ← two concurrent deliveries both get here
```

Two deliveries of the same event arrive at two instances. Both query. Both see
nothing. Both insert. Your handler runs twice, and your "idempotent" system
was idempotent only under sequential load.

The uniqueness decision has to happen somewhere atomic — the database:

```sql
INSERT INTO webhook_events (source, event_id, ...)
VALUES ($1, $2, ...)
ON CONFLICT (source, event_id) DO NOTHING
RETURNING *;
```

Zero rows back means someone else won. One atomic statement, no race.

The subtle part: **a unit test will not catch this.** A test with a fake
repository models the insert as atomic and passes. You need concurrent
connections against a real database, which is why this one survives so long.

**Cost:** double charges, double credits, double emails.

---

## 6. The event from five minutes ago that arrives now

Retries and parallel delivery mean ordering is not guaranteed. A
`subscription.updated` from 10:00 can arrive after the one from 10:05.

Apply it and you silently revert state. The customer upgraded to Enterprise at
10:05; the late 10:00 event downgrades them back to Pro. They are charged for
Enterprise and served Pro. Nothing errors. Nobody notices until they complain.

Track when each event *occurred at the sender* — not when you received it,
since receive order is exactly what you cannot trust — and refuse anything
older than what you have already applied for that resource.

Scope it **per resource**. Global ordering means one stuck subscription blocks
every other customer's events.

**Cost:** silent state corruption. The worst kind, because there is no error to
alert on.

---

## 7. Retries that synchronise into a stampede

Your dependency has a bad thirty seconds. Two hundred events fail. All two
hundred retry sixty seconds later, simultaneously, into a dependency that was
just getting back on its feet.

Exponential backoff alone does not fix this — it just means they all wait the
same longer interval. You need **jitter**:

```ts
delay = random(0, min(cap, base * 2 ** attempt))
```

Full jitter, not equal jitter. You are optimising against synchronisation, not
latency.

**Cost:** you turn a thirty-second blip into a ten-minute outage, yourself.

---

## 8. The one event that eats the queue

One malformed payload fails. Retries. Fails. Retries. Forever. It occupies a
worker permanently and every healthy event queues behind it.

Bound the attempts and move it to a dead-letter state. And distinguish
transient from permanent: retrying a payload with a missing field eight times
helps nobody and delays everything.

```ts
throw new Error('database unreachable');          // retry with backoff
throw new PermanentHandlerError('no such user');  // dead-letter now
```

Then actually look at the dead-letter queue. A DLQ nobody reads is a deletion
with extra steps.

**Cost:** total processing stall, from one bad event.

---

## 9. Processing inline, then being redelivered for it

Providers time out in seconds and treat a slow response as a failed delivery.
So if you process inline and your handler takes eight seconds, the provider
gives up and redelivers — while your first attempt is still running.

Under load this compounds exactly when you can least afford it: slow
processing causes redelivery, redelivery increases load, load slows processing.

Record the event durably, return `202`, process asynchronously.

```
receive → verify → store → 202 → (separately) dispatch
```

**Cost:** redelivery storms, triggered by your own latency.

---

## 10. The one I did not know about

I had the nine above. I had unit tests for all of them, passing.

Then I ran the suite against a real PostgreSQL for the first time, and three
tests failed immediately.

The cause: `INSERT` set `next_attempt_at = now()` — evaluated by the
**database**. The dispatcher then asked "what is due?" using `new Date()` —
evaluated by the **application**. The database was 30 milliseconds ahead.

Thirty milliseconds was enough. Every freshly-recorded event was briefly
unclaimable, because its deadline was in the app's future.

In production the skew is larger and less stable. The symptom would have been
*"webhooks are sometimes a bit late"* with nothing in the logs, no error, no
failed health check. I am not confident I would ever have diagnosed it.

The fix is to never mix clocks. The application sends a **delay**; the store
computes the deadline with its own clock:

```sql
next_attempt_at = now() + make_interval(secs => $1)
```

and asks `WHERE next_attempt_at <= now()`. One clock decides.

I deleted the helper function that returned a `Date`, so the mistake cannot be
reintroduced.

**Cost:** unexplained latency, indefinitely, with no signal.

---

## What I actually take from this

Nine of these are knowable. You can read about them, and now you have.

The tenth was not. It did not come from thinking harder — it came from running
the code against real infrastructure. Unit tests with a fake repository were
perfectly happy with a schema they had never executed.

That is the uncomfortable part. **Generating this code is easy. Knowing this
list is not, and the list is never finished.**

An AI agent will write you a webhook handler in thirty seconds. It will handle
maybe three of these, because three of them are what appears in the tutorials
it learned from. The remaining seven are what you discover at 3am, and the
tenth is what you discover only by running it.

---

## What I built

I got tired of rediscovering this list, so I made it the artifact.

I have been building a component registry where a component is not a code
snippet — it is a **language-neutral contract** that enumerates the failure
modes it handles, plus implementations that each prove every one with a named
test. The schema refuses to validate a component claiming "verified" that
hasn't mapped every invariant to a test.

The webhook component above ships for TypeScript/NestJS and Python/FastAPI from
one manifest, with their signature functions pinned to a shared test vector so
the two cannot silently diverge.

I will be honest about the state: two components, a working CLI, an MCP server
so coding agents can use it, no hosted registry yet. It is early.

But the list above is the real output, and it exists whether or not you ever
run the tool.

---

## Postscript: I audited it before publishing, and found a critical hole

Before pushing the repo public I spent an afternoon attacking my own installer.

A component manifest could specify `to: "../../../anywhere"`. The installer
wrote there. No check at all.

Which meant a malicious component could write to `~/.ssh/authorized_keys`, or
to `.git/hooks/pre-commit` — code execution on the victim's next commit.

The irony is specific: my headline safety claim was **"never runs arbitrary
install scripts."** Technically true. Completely useless, because you do not
need an install script if you can write a git hook.

Fixed in two layers, with eighteen tests covering the bypasses I could think
of — mid-path escapes, prefix collisions like `/tmp/project-evil` against
`/tmp/project`, and injection through template variables that expand *after*
validation.

I mention it because "I audited my own supply-chain tool and found a critical
vulnerability" is a more useful data point than any security claim I could
make instead.

---

*Code: [github.com/…]. Apache-2.0.*
*If your webhook implementation handles an eleventh thing, I would genuinely
like to hear about it — that is the one I do not have.*
