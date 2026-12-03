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

Generating backend code is no longer the hard part. Knowing which nine things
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
| `webhook-engine` component | 2 implementations, 9 invariants, 60 tests |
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
```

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

It does **not** mean your application is secure. `webhook-engine` currently
reports `integrationTests: false` — its suite proves the engine never does a
check-then-insert, but it does not prove PostgreSQL's unique index behaves under
real concurrency. That needs a live database, and it is not written yet.

## License

Apache-2.0
