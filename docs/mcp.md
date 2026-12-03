# Using BackendKit from a coding agent

The MCP server lets Claude Code, Cursor, and other MCP clients discover and
install components instead of generating backend infrastructure from scratch.

## Setup

```bash
npm install && npm run build
```

Then point your agent at the server. For Claude Code, in `.mcp.json`:

```json
{
  "mcpServers": {
    "backendkit": {
      "command": "node",
      "args": [
        "/absolute/path/to/backendkit/packages/mcp-server/dist/bin.js",
        "--cwd", "/absolute/path/to/your/project"
      ]
    }
  }
}
```

`--cwd` is the project components get installed into. `--registry <path>` points
at a different component directory — that is how a team uses a private one.

## The tools

| Tool | Writes? | Purpose |
|---|---|---|
| `search_components` | no | Find components by capability |
| `inspect_component` | no | Full contract: invariants + rationale, effects, env |
| `detect_project` | no | Language/framework/ORM, with evidence |
| `check_compatibility` | no | Can this be installed here, and if not, why not |
| `preview_installation` | no | The exact change set |
| `install_component` | **yes** | Writes files, after approval |
| `list_installed` | no | What is already here |
| `check_drift` | no | Your edits vs upstream changes |

There is deliberately **no tool that runs commands**. An agent can plan and
write component files. Running migrations, installing packages and executing
scripts stay with you — those are returned as manual steps for you to perform.

## The approval gate

`install_component` refuses unless:

1. `preview_installation` was called for that component in the same session,
2. the plan has not changed since it was shown, and
3. `userApproved: true` is passed.

Approval is **consumed on use** — a second install needs a fresh preview — and
is scoped to one component, so approving `webhook-engine` does not authorise
`stripe-subscriptions`.

This is enforced in code, not documented as a convention. See
`packages/mcp-server/test/approval.test.ts`.

> The gate stops an agent writing files nobody saw. It does not make an agent's
> judgement trustworthy. Read the plan.

## What a good exchange looks like

> **You:** I need Stripe subscriptions in this NestJS app.

The agent should:

1. `detect_project` → confirm NestJS 11, PostgreSQL, Prisma
2. `search_components` → find `stripe-subscriptions`
3. `inspect_component` → surface the 12 invariants
4. `check_compatibility` → confirm it fits
5. `preview_installation` → **show you** the 37 files, 2 migrations, 2
   dependencies and 4 environment variables, and that `webhook-engine` comes
   along as a dependency
6. wait for you to say yes
7. `install_component` with `userApproved: true`
8. relay the manual steps: apply migrations, register the modules, wire the
   handler, schedule reconciliation

Step 5 is the point. The agent is not deciding what is correct — it is finding
an implementation whose correctness is already enumerated and tested, and
showing you what adopting it costs.

## Why this is worth more than generated code

Ask an agent to build webhook handling and you get something plausible. Ask it
to `inspect_component webhook-engine` and it gets ten named failure modes, each
with *why a reasonable implementation gets it wrong* — raw-body signature
mismatches, check-then-insert races, out-of-order reverts, clock skew between
the app server and the database.

One of those ten was found by running the suite against a real PostgreSQL, not
by reading the code. That is not knowledge a model recovers from a prompt.
