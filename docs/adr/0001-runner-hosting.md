# ADR 0001 — Where the shipment runner lives

- **Status:** Accepted, execution gated
- **Date:** 2026-12-05
- **Deciders:** the operator (owner), el Gentleman (architecture)
- **Executes after:** the session renewal works end to end from the page (`Actualizar token`,
  v0.8.0). If the store's login challenges a headless browser, this ADR is re-opened before any
  AWS work starts.
- **Related:** `docs/stack.md` (the governing constraint), `docs/ops/deploy.md` (today's runbook),
  `odd/tasks/duplicate-window.md` (the gate and renewal this ADR must preserve).

## 1. Context

The load profile decides this document. `docs/stack.md` states it without decoration:

> The workload is: **one operator, one store, 11–40 shipments per week, one browser session at a
> time.** A run takes ~16 seconds.

Production says the same: measured runs land between 18 and 35 seconds, and there are days with
zero shipments. Two properties come out of that profile and none of them is a scaling problem:

1. **The browser is the system.** The value is a deterministic, 40-step Playwright flow
   (`src/executor/envioNube.ts`) that fills the store's panel, reads every field back, and only then
   clicks once. `src/core` — eight pure files: parse, config, provinces, normalize, labels,
   postal-code, carrier, types — carries every decision, and it has no I/O at all.
2. **The session is a human's.** The store's login demands a 2FA recovery code, so the
   `storageState` is seeded by a person, expires, and must be renewed by a person. The renewal is an
   interactive minute-long flow with a live screen (`src/ui/session-login.ts`), not a background job.

What we want from a move: stop maintaining a Chromium (ARM64 image, `/dev/shm`, 2 GB, browser
version drift, headless challenges), stop paying for a machine that idles, and run a real
Infrastructure-as-Code deployment on AWS with the credits the operator has. What we must not lose:
the single-browser invariant, the fail-closed duplicate gate, and the human renewal.

## 2. Options

| | **A — Oracle VPS (today)** | **B — ECS Fargate, min = max = 1** | **C — serverless + ephemeral AgentCore Browser (v3)** |
|---|---|---|---|
| Browser | Chromium in the image, maintained by us | Same, in a container | Managed by AgentCore, destroyed after each run |
| Cost at rest | The VPS bill, 24/7 | One task, 24/7 | ~$0 for compute; sessions billed while open |
| Dashboard | The Node server in the same container | Same | Static page on S3 + CloudFront, behind Cloudflare Access |
| Invariants | In-process `browserLock` | Same, one task | Distributed lease in DynamoDB |
| Failure surface | One machine, one log | One machine, one log | Queue, DLQ, conditional writes, remote browser |
| Ops burden | Dockerfile, session file by hand | Dockerfile, task definition | IaC, IAM, AgentCore sessions, Cognito/Cloudflare |
| Latency per run | Local to the store | Local to the store | WAN (us-east-2 → store), to be measured |

Option A keeps working and is not being depreciated by this ADR; it is what runs today. Option B
buys "no Chromium to maintain" at the price of an always-on task, which contradicts the reason for
moving. Option C is the only one whose idle cost is zero and whose browser is somebody else's
problem — at the price of the invariants becoming distributed state.

## 3. Decision

**Adopt option C.** The runner becomes an event-driven pipeline: API Gateway → ingest Lambda →
SQS → worker Lambda, with the browser supplied by **Amazon Bedrock AgentCore Browser** through
`chromium.connectOverCDP()` and destroyed after every run. The dashboard is a static page on S3 +
CloudFront protected by Cloudflare Access, calling API Gateway. `src/core` is reused inside the
Lambdas with no changes.

The seven decisions below are settled. They exist because each one is a guarantee the current
system already earned and a naive serverless rewrite would quietly drop.

### D1 — The core is untouched

`src/core` (the eight pure files) moves into the Lambdas as-is. No parser rewrite, no second
source of truth for labels, provinces or postal codes. If a Lambda ever needs something from
`src/core` that is not pure, that is the signal the boundary is wrong, not that the core should
gain I/O.

### D2 — The gate and its evidence move together

DynamoDB stores **both** documents the gate reads today (`src/cli/runRecord.ts`): the pre-click
record and the outcome. The logic in `src/cli/gates.ts` is preserved exactly:

- the window (`0`, `24` or `48` hours) bounds **only** the `CREATED` duplicate;
- a `created` record inside the window blocks; outside it, the repeat is another purchase;
- a `created` record whose creation stamp cannot be read blocks (**fail-closed**);
- `UNKNOWN` and `attempted-unresolved` block **whatever the window says**, until a human
  reconciles them;
- a pre-click abort resolves itself as `not-created`, automatically, as today.

The DynamoDB key is therefore **not** the bare message hash. A conditional put on
`attribute_not_exists(messageHash)` would re-introduce the forever-block the operator spent v0.6.0
removing. The item keeps each attempt with its timestamps, and the decision is made in code, not by
the key.

### D3 — The click divides failures, and SQS must not cross it

**A failure after the confirmation click must be consumed successfully.** The worker catches the
exception, persists `UNKNOWN`, and returns success to SQS. It never throws. Throwing would let SQS
redeliver and create the second shipment that the entire gate exists to prevent. A failure
*before* the click is the opposite case: it is safe to retry, and the message may be redelivered.

This is the sharpest edge in the whole migration, because it inverts the normal instinct — after a
certain point, failing loudly is the bug.

### D4 — One lease, three holders

`ReservedConcurrentExecutions: 1` protects the worker only, and there are three things that touch
the browser: a run, a session check, and a renewal. The renewal cannot be a Lambda at all. So the
lock becomes a conditional item in DynamoDB — `holder` in `['run', 'session-check',
'session-login']` plus `expiresAt` — taken before any session is touched and released on every exit
path, exactly as `src/ui/lock.ts` does in-process today.

### D5 — One owner for the session

The single source of truth is the operator's own `storageState.json`, encrypted at rest in S3
(SSE). AgentCore is instantiated **ephemeral, per run**, seeded from that file, and destroyed
afterwards. `expires` is read from that JSON to raise the daily WhatsApp alert at ≤ 5 days left.
There is no second, persistent browser profile: two owners would eventually disagree, and the
disagreement would show up as "the run says the session is fine and the panel says log in".

### D6 — The dashboard, and the way back from `SESSION_EXPIRED`

The page becomes static (S3 + CloudFront) behind **Cloudflare Access (Zero Trust)** and consumes
API Gateway + Lambdas for `/api/queue`, `session-check` and `session-login`. That is what makes the
idle cost genuinely zero: today the Node server is the component that forces a machine to exist.

When `session-login` completes, the records parked as `SESSION_EXPIRED` can be explicitly
re-enqueued. Explicit, not automatic: a shipment is never created by a session refresh plus a timer.

### D7 — Timeouts sized for the real flow

The worker runs with a **300 s** timeout: remote session start, the full 40-step flow over WAN, and
the artifact upload all fit, with margin. A 120 s budget would convert ordinary slow days into
`UNKNOWN` records that a human has to reconcile by hand.

## 4. Constraints carried from the audit

These are not opinions; they are the six ways the first draft would have broken the system.

| # | Risk it carried | How this ADR handles it |
|---|---|---|
| 1 | Conditional put re-introduced a permanent duplicate block | D2: attempts with timestamps, windowed rule in code |
| 2 | A post-click exception let SQS redeliver and duplicate | D3: post-click failures are consumed with `UNKNOWN` |
| 3 | Concurrency = 1 covered the worker, not the other two browser users | D4: distributed lease with three holders |
| 4 | Only "jobs" migrated, losing the pre-click record the gate needs | D2: both documents move, with their semantics |
| 5 | The dashboard had no home, so idle cost was not actually zero | D6: static page + Cloudflare Access |
| 6 | `SESSION_EXPIRED` had no way back into the queue | D6: explicit re-enqueue after a renewal |

## 5. Not yet verified — the spike that precedes slice 1

The decision does not depend on these being true, but the **implementation date** does. Each is a
read-only probe, and any failure re-opens this ADR rather than being worked around:

1. **AgentCore exposes a CDP endpoint that Playwright can attach to**, and a context can be created
   with **cookies injected** from the operator's `storageState`. Without this, D5 collapses.
2. **Measured latency** of the real 40-step flow from `us-east-2` to the store. If a run goes from
   ~16–35 s to beyond ~90 s, the operator experience changes and the decision is revisited.
3. **Traces and screenshots remain downloadable** while the browser is remote. Debugging a selector
   without them is guesswork, and selectors do change.
4. **AgentCore billing shape**: whether a "persistent" browser session bills while idle, or only the
   profile data is stored. This decides whether D5's ephemerality is cheaper than it looks.
5. **Cloudflare Access in front of API Gateway**: the exact header/signature the Lambdas must
   validate, and how it composes with today's single-operator cookie (`src/ui/auth.ts`).
6. **The headless login challenge**: the spike the operator runs first, from the page, with their
   real 2FA.

## 6. Consequences

**Positive.** No Chromium to build, patch or trip the store's anti-bot heuristics. Zero idle cost
once the dashboard is static. Infrastructure as code, with the credits paying for it. The
deterministic core and the gate's semantics survive unchanged, which is the part that took the
longest to get right.

**Negative.** The invariants become distributed state, and distributed state fails in ways a single
process cannot: a lease whose holder died, a message delivered twice, a conditional write that
loses a race. Each of those is a place where a duplicate shipment can be born. The migration is
therefore **not** a port — it is a re-earning of three guarantees, and it deserves to be sliced and
reviewed that way. Debugging also moves: no `docker compose exec`, no local trace file, one more
vendor between the operator and their store's admin panel.

## 6b. Region evidence (checked on the account)

The region named by this ADR changed from `us-east-1` to **`us-east-2`** after a read-only check
on account `945211380396` on 2026-12-05:

- `aws bedrock-agentcore-control list-browser-profiles --region us-east-2` answered `200` with
  `profileSummaries: []` — the caller may list and there are no profiles yet.
- The same call in `us-east-1` was refused with an **explicit deny in a service control policy**
  (`arn:aws:organizations::165692247597:policy/o-yo6pat0uwa/service_control_policy/p-azf0h6h8`).
  That is an organization-level policy, not an IAM grant, so no amount of user permissions fixes
  it from inside this account.

So every AWS resource this ADR describes lives in **`us-east-2`**, the CLI's configured region.
A future move back to `us-east-1` is not an infrastructure change: it is an SCP change outside
this account, and it would re-open the decision.

The word "AgentCore" here names **Bedrock AgentCore Browser**, the managed browser the worker
attaches to with `connectOverCDP`. It does **not** name AgentCore Runtime, Strands, or any
orchestrating agent: nothing chooses a click, a tool or a next step. That part was rejected by
R12 and by the deterministic tests long before this ADR existed.

## 7. What would reverse this decision

- AgentCore cannot inject the operator's cookies, or cannot be driven by a scripted Playwright flow
  (as opposed to an agent choosing clicks — an LLM in the create path is refused by R12 and by the
  determinism the tests pin).
- WAN latency makes a run slower than ~90 s in the operator's hands.
- The store's login cannot complete headless, and no managed browser offers a live view usable for
  the 2FA step.

In any of those cases, option B (Fargate, one task) is the fallback: same code, same browser, same
in-process lock, and the price is an always-on task instead of a redesign.

## 8. Migration slices, in this order

1. **Gate and evidence to DynamoDB**, still running on the VPS. This is the safety mechanism; move
   it where it can be tested against today's runner before any browser is remote.
2. **Lease in DynamoDB**, replacing `src/ui/lock.ts` in-process, still on the VPS.
3. **The core in a Lambda** (parse, validate, hash) behind an endpoint, still creating shipments on
   the VPS.
4. **The runner over AgentCore**, one run, one lease, traces verified.
5. **Queue and DLQ in AWS**, with D3's pre-click/post-click split pinned by tests.
6. **The dashboard** static behind Cloudflare Access, and the VPS retired.

Each slice ships and runs in production on its own. Nothing waits for the whole to be finished, and
the system keeps creating shipments at every step.
