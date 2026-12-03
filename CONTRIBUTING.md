# Contributing

## The one thing to understand first

**The code is not the product. The enumerated failure list is.**

Anyone — including an AI agent — can generate a webhook handler in thirty
seconds. What they cannot reliably produce is the list of ten specific things
that break it in production, each with a test proving it is handled. That list
is what a component here is for.

So a pull request adding a component with working code and no invariants is not
a small contribution needing polish. It is the wrong shape, and it will be sent
back. A pull request adding **one invariant and its test** to an existing
component is a significant contribution, even though it is twenty lines.

## Setup

```bash
git clone <repo> && cd backendkit
npm install
npm run build
npm test                       # package-level tests
```

Component suites run from their own directories — see each component's README.
Integration suites need PostgreSQL:

```bash
docker run -d --name bkit-pg \
  -e POSTGRES_PASSWORD=bkit -e POSTGRES_DB=bkit_test \
  -p 55432:5432 postgres:17-alpine

export TEST_DATABASE_URL=postgresql://postgres:bkit@localhost:55432/bkit_test
```

## Repository layout

| Path | What it is |
|---|---|
| `packages/spec` | The component manifest + lockfile schemas |
| `packages/detect` | What language/framework/ORM is this project? |
| `packages/registry` | Lookup, compatibility, dependency resolution |
| `packages/installer` | Plan → apply, hashing, drift, update |
| `packages/cli` | The commands |
| `packages/mcp-server` | Agent-facing tools |
| `components/` | The components themselves |

### The rule that keeps the ecosystem multi-language

`spec`, `detect`, `registry` and `installer` contain **zero** references to
NestJS, FastAPI, or any other framework. If you find yourself adding a
framework name to any of those packages, the design is wrong — push the
knowledge into the component's manifest or implementation instead.

Adding Go or Java support means adding a detector and an implementation
directory. It must not require a schema change.

---

## Writing a component

### Step 1: write the invariants before the code

Open `component.yaml` and fill in `contract.invariants` first. For each one:

```yaml
- id: duplicate-delivery-ignored
  description: Receiving the same event id twice runs the handler exactly once.
  rationale: >-
    Every major webhook provider guarantees at-least-once delivery, so
    duplicates are normal operation, not an error case.
```

`rationale` is not optional padding. It answers **"why does a reasonable
implementation get this wrong?"** If you cannot answer that, the invariant is
probably not worth stating — it is something any implementation would do
correctly by accident.

Good rationales come from having been paged. Draw on real incidents.

### Step 2: implement

Keep the core logic framework-free and put the framework binding in a thin
adapter. Look at `webhook-engine`: `signature.ts`, `backoff.ts`, `ingest.ts`
and `dispatch.ts` know nothing about NestJS; `webhook.module.ts` and
`webhook.controller.ts` are the only Nest-aware files.

This is not architectural purity. It is what makes a second language
implementation possible at all, and it is what makes the logic testable
without standing up an application.

### Step 3: prove every invariant

Each invariant needs a named test, mapped in the manifest:

```yaml
invariantTests:
  duplicate-delivery-ignored: ingest.test.ts > records a duplicate event id only once
```

**The schema enforces this.** An implementation claiming `verified` or
`maintainer-reviewed` that does not map every invariant to a test will fail
`bkit validate`, and CI will reject it.

Name tests after the behaviour, not the function: `records a duplicate event
id only once`, not `test insertIfAbsent`.

### Step 4: be honest about what the tests prove

If a guarantee depends on real infrastructure, say so:

```yaml
integrationTests: true
integrationCommand: TEST_DATABASE_URL=postgresql://... npx tsx --test ...
integrationBackedInvariants:
  - concurrent-duplicate-safe
```

A fake can model `INSERT ... ON CONFLICT` as atomic. It cannot prove the unique
index exists. `bkit verify` tells users which guarantees rest on tests they
have not run — do not let it tell them something untrue.

### Step 5: test from the consumer's layout, not yours

This is where components break most often, and it has caught us three times:

- Relative imports resolve at a different depth once installed
- Migration paths point at the component repo's structure
- A module-scope dependency import crashes a project that has not installed it

```bash
bash scripts/scaffold-fixture.sh nestjs /tmp/fixture
node packages/cli/dist/bin.js add your-component --cwd /tmp/fixture --yes
bash scripts/run-fixture-tests.sh nestjs /tmp/fixture
```

If the suite passes in `components/` but not in `/tmp/fixture`, the component
is broken for every user and fine for you.

### Step 6: declare effects truthfully

```yaml
effects:
  writesFiles: true
  addsDependencies: true
  createsMigrations: true
  requiresMigrationRun: true     # we will NOT run it; this is for planning
  createsCloudResources: false
  requiresApproval: false
```

The installer refuses anything not declared here.

---

## Rules the installer enforces, and why

These are not configurable, and PRs relaxing them will not be merged.

| Rule | Reason |
|---|---|
| No arbitrary install scripts | A registry that runs author-supplied code on install is a supply-chain attack surface |
| Migrations are never executed | The blast radius belongs to the person who owns the database |
| Package managers are never invoked | Same |
| Existing files are a conflict, not an overwrite | Silent overwrites destroy work irrecoverably |
| `--force` is always explicit | It must never be implied by another flag |
| Editable files are never auto-updated | Overwriting a handler someone wrote is unrecoverable for them |

The MCP layer adds one more: an agent cannot install without a plan having been
previewed and explicitly approved, and approval is consumed on use.

---

## Verification tiers

| Tier | Means |
|---|---|
| `community` | Published. Nothing is asserted. Requires `--allow-unverified`. |
| `maintainer-reviewed` | A maintainer read it. Every invariant is mapped to a test. |
| `verified` | The above, plus the suite runs in CI against real infrastructure. |

Only the pipeline may award anything above `community`. Do not set it yourself
in a PR — propose it, and say what evidence supports it.

**"Verified" never means a user's application is secure.** It means this
component handles the failure modes it claims to. Keep that distinction in
every README you write.

---

## Pull requests

- One component, or one invariant, per PR.
- CI must pass: build, manifest validation, both languages, cross-language
  parity, and the install fixtures.
- If you fixed a bug in an existing component, **add the invariant that would
  have caught it.** That is how the failure list grows, and it is the most
  valuable contribution available.

Commit messages: explain the failure mode, not the diff. `Add outbox: deadlock
under concurrent flush` beats `update outbox.ts`.

## Licence

Apache-2.0. By contributing you agree your work ships under it.
