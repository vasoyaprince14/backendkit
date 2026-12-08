# BackendKit

> **Name is a placeholder.** No trademark, domain or npm-scope check has been
> done. Everything user-visible lives in `packages/brand/src/index.ts`; renaming
> is a one-file diff.

**[vasoyaprince14.github.io/backendkit](https://vasoyaprince14.github.io/backendkit/)** ·
[registry index](https://vasoyaprince14.github.io/backendkit/index.json)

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
| CLI (`search/inspect/add/update/list/diff/verify/validate/doctor`) | Working |
| `bkit update` — drift-aware, refuses to clobber your edits | Working |
| MCP server (8 tools, enforced approval gate) | Working — see [docs/mcp.md](docs/mcp.md) |
| Static registry index | **Live** — [index.json](https://vasoyaprince14.github.io/backendkit/index.json), rebuilt on every push |
| Site | **Live** — generated from the manifests, so it cannot drift |
| `webhook-engine` component | 2 implementations, 10 invariants, 89 tests |
| `stripe-subscriptions` component | 1 implementation, 12 invariants, 59 tests, `dependsOn: webhook-engine` |
| Path-containment + output-forgery guards | Working — 18 tests |
| CI (build, both languages, parity, install fixtures) | Working |
| Hosted **installation** | Not built — the index is live, but components install from a clone |
| Website / marketplace | Not built |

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

# Later, pull upstream changes without losing your edits
node packages/cli/dist/bin.js update --dry-run --cwd /path/to/nest-app
```

### From a coding agent

```bash
node packages/mcp-server/dist/bin.js --cwd /path/to/your/project
```

8 MCP tools, with an approval gate enforced in code: an agent cannot write
files until a plan has been previewed and you have approved it. Setup in
[docs/mcp.md](docs/mcp.md).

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
- `bkit update` refuses outright when a file changed on both sides. `--partial`
  updates the rest; `--force` overwrites. A partially-updated component keeps
  its old version number rather than claiming to be current.
- A file the author marked editable is never auto-updated once you have
  changed it.
- An agent cannot install anything through MCP without a previewed, approved
  plan, and approval is consumed on use.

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

## Security

The installer is a supply-chain tool, so it is built to assume components are
hostile.

- A component may only write **inside the project it is installed into**.
  Enforced twice: the schema rejects `..`, absolute paths, `.git` and
  `node_modules`; the installer re-resolves the fully-expanded path and proves
  containment immediately before each write. The second check is the one that
  matters — `to` may contain `{{srcDir}}`, and substitution happens after
  validation.
- The copy **source** is contained too, so a manifest cannot pull host files
  into your project.
- Component-supplied text is stripped of terminal control characters at parse
  time, so a manifest cannot emit ANSI escapes to forge its own
  "all checks passed".
- No install scripts, no migrations, no package-manager invocations. Ever.
- Through MCP, an agent cannot write anything without a previewed, approved
  plan; approval is consumed on use and scoped to one component.

An audit before publication found a **critical path-traversal vulnerability**
in this installer: a component could set `to: "../../../anywhere"` and write to
`~/.ssh` or `.git/hooks/pre-commit`. It is fixed, with 18 tests covering the
bypass variants. It is mentioned here rather than quietly patched because a
registry asking for your trust should show its scars.

This is not a claim of completeness. No external audit has been done. If you
find something, open an issue.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version: **the code is not
the product, the enumerated failure list is.** A PR adding one invariant and
its test to an existing component is a significant contribution.

## License

Apache-2.0
