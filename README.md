# BackendKit

> **Name is a placeholder.** No trademark, domain or npm-scope check has been
> done. Everything user-visible lives in `packages/brand/src/index.ts`; renaming
> is a one-file diff.

Verified backend components, installed into your project as source you own.

```bash
bkit add webhook-engine
```

---

## The idea in one paragraph

Generating backend code is no longer the hard part. Knowing which ten things
break it in production is. A component here is not a snippet — it is a
**language-neutral contract** that enumerates the failure modes it handles, plus
**per-language implementations** that each prove every one of them with a named
test. The CLI refuses to install an implementation that does not match your
project, and refuses to overwrite code you have edited.

## What exists today

| | Status |
|---|---|
| Component spec (`@bkit/spec`) | Working — versioned, Zod-validated |
| Project detector (`@bkit/detect`) | Working — TypeScript, Python, Go |
| Compatibility engine | Working — fails closed, explains why |
| Installer + lockfile + drift diff | Working |
| CLI (`search/inspect/add/list/diff/verify/validate/doctor`) | Working |
| `webhook-engine` component | 2 implementations, 10 invariants, 101 tests |
| `stripe-subscriptions` component | 1 implementation, 12 invariants, 59 tests, `dependsOn: webhook-engine` |
| CI (build, both languages, parity, install fixtures) | Working |
| Registry **service** | Not built — CLI reads a local directory |
| Website / MCP server / marketplace | Not built |

Nothing is deployed. There is no hosted registry yet.

## Try it

```bash
npm install && npm run build

# Inspect the component — note the invariant list, that is the product
node packages/cli/dist/bin.js inspect webhook-engine

# Install into a TypeScript/NestJS project
node packages/cli/dist/bin.js add webhook-engine --cwd /path/to/nest-app --dry-run

# ...or the same component into a Python/FastAPI project
node packages/cli/dist/bin.js add webhook-engine --cwd /path/to/fastapi-app
```

## Architecture

```
packages/
  brand/       every user-visible name, so a rename is one file
  spec/        the component manifest + lockfile schemas
  detect/      what language/framework/ORM is this project?
  registry/    component lookup, compatibility, dependency resolution
  installer/   plan -> apply, hashing, drift classification
  cli/         the commands

components/
  infrastructure/webhook-engine/
    component.yaml          <- language-neutral contract
    typescript/nestjs/      <- implementation 1
    python/fastapi/         <- implementation 2
  payments/stripe-subscriptions/
    component.yaml          <- dependsOn: webhook-engine
    typescript/nestjs/
```

Installing `stripe-subscriptions` resolves and installs `webhook-engine` first,
records it in the lockfile as a transitive dependency, and leaves the two to
compose: one owns delivery, the other owns meaning.

### The rule that keeps it multi-language

**The registry understands components, never languages.** `spec`, `detect`,
`registry` and `installer` contain zero references to NestJS or FastAPI. Adding
Go or Java means adding a detector and an implementation directory — no schema
change, no installer change.

`webhook-engine` ships two implementations from day one specifically to keep
that honest. Their signature functions are asserted to produce **byte-identical
digests** from a pinned test vector in both suites, so a project migrating
between them cannot silently start rejecting every webhook.

### Safety rules, enforced in code

- The installer **never** runs a package manager, a migration, or any script a
  component author supplied. Those are printed as manual steps.
- An unverified signature never reaches the event store.
- Files that already exist are a **conflict**, not an overwrite. `--force` is
  explicit and never implied.
- Every install is recorded in `bkit.lock.json` with per-file hashes, so
  `bkit diff` can tell your edits apart from upstream changes.

## What "verified" means here

An implementation above `community` tier must map **every** invariant in the
contract to a named test, or the manifest fails schema validation. `bkit verify`
re-checks that mapping against what is actually installed.

Invariants that can only be proven against real infrastructure are declared as
`integrationBackedInvariants`, and `bkit verify` marks them as needing a live
database rather than implying they were checked locally.

It does **not** mean your application is secure, and it does not cover
everything. `stripe-subscriptions` fakes the Stripe client, so its tests prove
*our* handling of Stripe's semantics, not that Stripe behaves as documented.

### Why integration tests are not optional here

The webhook unit suite passed against a schema it had never executed. The first
run against a real PostgreSQL found a genuine production bug: retry deadlines
were written using the application's clock and compared against the database's,
so 30ms of ordinary skew made freshly-recorded events briefly unclaimable. In
production the symptom would have been "webhooks are randomly delayed" with
nothing logged anywhere.

That is now the tenth invariant, `scheduling-immune-to-clock-skew`. It was found
by running the code, not by reviewing it.

## License

Apache-2.0
