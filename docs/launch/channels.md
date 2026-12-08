# Where to market this, and what will actually work

Honest assessment, ordered by expected return for *this* product at *this*
stage. Two components and no hosted registry is early — the strategy below
reflects that rather than pretending otherwise.

---

## The core insight

**You cannot market the registry yet.** Two components is not an ecosystem, and
developers can tell. Anyone who arrives expecting a registry will bounce, and
you will have spent your one launch on an impression you cannot retract.

**You can market the knowledge.** The ten-invariant list is genuinely useful
standalone, costs nothing to consume, and is true whether or not anyone ever
runs `bkit add`. Lead with that, mention the tool at the end.

This also solves the chicken-and-egg problem: the post attracts exactly the
people who have *been bitten* by these bugs, and those are the people who
contribute component #3.

> Market the failure list. The registry is the footnote until it isn't.

---

## Tier 1 — do these

### 1. Hacker News (Show HN is the wrong call)

Post the **blog post**, not the repo. `Show HN: my component registry` with two
components gets "this is just shadcn for backend" and dies at 4 points.
*"The ten things that break webhook processing in production"* is a different
conversation entirely.

- **When:** Tuesday–Thursday, 08:00–10:00 ET. Avoid Fri/weekends.
- **Title:** no "I built", no "Show HN", no exclamation. Flat and specific wins.
- **First comment:** post it yourself, immediately. Say plainly what the tool
  is, that it is early, and that you found a critical vuln in your own
  installer. HN rewards that disclosure far more than it punishes it.
- **Then stay in the thread for four hours.** Reply to every technical
  comment. Engagement in the first hour decides everything.

Realistic: 60% chance of nothing, 30% front page, 10% big. Even nothing gets
you a handful of the right readers.

**The #10 clock-skew bug and the path-traversal postscript are your strongest
material.** Specific, verifiable, slightly embarrassing. That combination
performs.

### 2. r/node, r/webdev, r/ExperiencedDevs

Same post, adapted per sub. `r/ExperiencedDevs` is the best fit — the audience
has been paged for exactly these bugs.

**Read each sub's self-promotion rules first.** Several ban repo links outright.
Post the content with the link at the bottom, or in a comment, and be
transparent that it is yours. Getting banned from r/node is not recoverable.

### 3. Dev.to + Hashnode (cross-post)

Low effort, lasting SEO. Canonical-link them back to your own blog so you keep
the ranking. These rank for long-tail queries indefinitely:

- "stripe webhook signature invalid"
- "webhook delivered twice"
- "webhook out of order"

That is high-intent, high-frustration traffic arriving for years.

### 4. Your own site, eventually

Every invariant rationale is already a post. Ten webhook invariants plus twelve
subscription ones is twenty-two pieces of content you have **already written**,
sitting in the component manifests.

That is the actual content engine from your strategy doc — and it needs no
separate pipeline, because the SEO asset and the product are the same artifact.

---

## Tier 2 — after the first post lands

**LinkedIn.** Works well in Indian dev/startup circles; probably your highest
signal-per-effort channel locally. Post the clock-skew bug as a standalone
story with a diagram. No link in the post body — LinkedIn suppresses those;
put it in the first comment.

**X/Twitter.** A thread per invariant. Low reach from a cold account, but the
backend/infra community is there and it compounds slowly.

**Lobsters.** Smaller than HN, better technical signal. Needs an invite.

**Targeted communities.** NestJS Discord, FastAPI discussions, r/stripe. Answer
real questions where this is genuinely the answer. Slow, but the highest
conversion to actual contributors.

---

## Tier 3 — not yet

- **Product Hunt.** Wrong audience for developer infrastructure, and you only
  get one launch. Save it.
- **Paid ads.** You have no conversion funnel to pay into.
- **"Awesome" list PRs.** Spammy at two components; it will read as padding.
- **Newsletters.** Pitch after you have traction, not before.

---

## Launch week, concretely

| Day | Action |
|---|---|
| Mon | Repo public. README tight. CI badge green. |
| Tue | Blog post live on your own domain. |
| Wed | HN, 08:30 ET. Own first comment. Stay in-thread 4h. |
| Thu | Reddit (sub-specific framing). Cross-post Dev.to + Hashnode. |
| Fri | LinkedIn with the clock-skew story. |
| Next | Reply to everything. Ship component #3 from whatever people ask for. |

---

## The measurement that matters

Not stars. Not traffic.

**Did anyone install a component and come back for a second one?**

Everything else is vanity. A thousand stars with zero repeat installs means
you have written a popular blog post, not built an ecosystem — which is fine,
but you should know which one happened.

Secondary, and nearly as important: **did anyone propose an invariant you did
not have?** That is the moment the ecosystem bet starts paying, because it is
knowledge arriving from outside your own experience.

---

## Two things I am not going to do for you

**Posting.** I am not going to post to HN, Reddit or LinkedIn on your behalf,
and you should not want me to. Those platforms are relationship-based and
account-based; astroturfed launches get detected and the backlash is worse than
the silence. The drafts are written — they should go out under your name, in
your voice, edited to sound like you.

**Overclaiming.** The drafts deliberately say "two components", "no hosted
registry", "it is early". Resist the urge to inflate that before posting. The
HN audience in particular will find the gap between claim and reality, and that
is the one failure mode you cannot recover from on a launch.
