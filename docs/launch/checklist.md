# Pre-launch checklist

What is done, what needs your hands, and what should block a public launch.

---

## Done

- [x] 190 tests green (148 component + 42 package), CI passing on 8 jobs
- [x] Security audit; critical path-traversal found and fixed, 18 tests added
- [x] No secrets, `.env` files, or personal paths in tracked files
- [x] README claims reconciled against actual counts (it said 101 tests for
      webhook-engine; the real number is 89 — corrected)
- [x] Apache-2.0 LICENSE
- [x] CONTRIBUTING.md with the component-authoring bar
- [x] MCP docs
- [x] Launch post drafted
- [x] Channel plan

---

## Needs you — blocking

### 1. Repo visibility

Currently **private**. Going public is the "live" step, and it is close to
irreversible: GitHub is crawled and mirrored within hours.

Nothing technical is blocking it. The question is whether you want the name
`BackendKit` on it permanently.

### 2. The name

Still unverified. Before public, spend thirty minutes:

```bash
npm view backendkit          # is the npm name taken?
npm view @bkit/cli
```

- Domain availability for `backendkit.dev` / `.com`
- A trademark search in your jurisdiction (and USPTO/EUIPO if you want global)

The brand is isolated to `packages/brand/src/index.ts`, and GitHub auto-
redirects after a repo rename, so changing it now costs an afternoon. Changing
it after people link to it costs much more.

### 3. Hosting — still unanswered

You selected all four options last time, including both "Nothing yet" and
"Domain + npm org registered". I cannot act on that. Pick one:

| If you have | I can set up |
|---|---|
| Nothing | GitHub Pages serving `registry/index.json` — free, no accounts beyond GitHub, works today |
| A domain | The above plus a custom domain and the landing page |
| npm org | Publish `@bkit/cli` so `npx bkit` works for everyone |
| AWS | Terraform for a real registry API — premature, I would not do this yet |

**My recommendation: GitHub Pages.** Your `gh` CLI is already authenticated,
it costs nothing, and a static `index.json` on a CDN is genuinely all a
registry needs at this stage. The hosted API from the strategy doc is a
solution to a scale problem you do not have.

*(Note: GitHub Pages on a private repo requires a paid plan. Public repo makes
this free — so decisions 1 and 3 are linked.)*

### 4. Posting

The drafts are written. They go out under your name, in your voice. I am not
going to post as you, and you should not want me to — astroturfed developer
launches get detected, and the backlash costs more than the silence.

---

## Should block launch — my honest view

**Nothing technical.** But two judgement calls:

**Ship component #3 first?** Two components with one dependency edge is a thin
ecosystem. `idempotency-store` is small and is a dependency several others will
want. It would make the registry look less like a demo. *Counter-argument:*
you learn more from the first ten real users than from guessing at component
three. I lean toward launching.

**The Stripe gap.** No test touches Stripe's real API. The client is faked, so
the suite proves *our* handling of Stripe's semantics, not that Stripe behaves
as documented. The README says so. Before anyone runs this against live
billing, run `stripe trigger` against a test key.

This matters more than it sounds: `stripe-subscriptions` is marked `verified`,
and a reader will reasonably assume that covers Stripe integration. It covers
our projection logic. Consider downgrading it to `maintainer-reviewed` until
the Stripe-side tests exist — it costs nothing and the tier is supposed to mean
something.

---

## Recommended order

1. Name check (30 min, yours)
2. Rename if needed (one file + `gh repo rename`)
3. Decide on the `verified` → `maintainer-reviewed` downgrade for Stripe
4. Repo public
5. GitHub Pages registry (I can do this once 4 is done)
6. Blog post live
7. HN Tuesday–Thursday morning ET
8. Reddit + Dev.to the following day

Steps 4 and 6–8 are yours. 5 I can do immediately after 4.
