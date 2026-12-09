# AWS worker — the deterministic shipment runner on Lambda

Status: in progress. The Lambda/SQS/AgentCore path is proven end to end (session
loaded from S3, admin panel reached, mock outcome written). This feature replaces
the mock with the real deterministic executor and proves it with a dry run.

## Specs

S1. **The executor can drive an injected page.** `RunOptions` accepts an optional
`page: Page`. `withPanel` uses it and neither opens nor closes a session; when
`trace: false` is set it starts no tracing. Absent both, behavior is identical to
today, including opening the prepared session.

S2. **The worker runs the real journey.** It builds the request with
`requestFromForm(form)` (the same function the page uses), computes/verifies
the approval hash with the core approval functions, and calls `runCreate` or
`runDryRun` with the AgentCore page. The result is written to DynamoDB as the
outcome document; the attempt stays the pre-click record.

S3. **A dry-run mode proves it without a shipment.** `MDL_WORKER_MODE=dry-run`
runs `runDryRun`, stops before the create button, writes no `created` outcome,
and logs where it stopped. The default (`create`) is unchanged.

S4. **The click boundary is the SQS boundary.** A failure before the click marks
the attempt `not-created`; a failure after it marks `unknown` and is consumed
(no throw). A login redirect marks `session-expired`. None of the three is
retried by SQS.

S5. **Ingest computes the real approval hash.** It validates the form with
`requestFromForm` and computes `computeAnyApprovalHash(request)`, not a hash of
the raw JSON. An invalid form is a `400` with the field errors.

S6. **No real shipment is created by tests.** Worker tests use an injected fake
page. Any dry-run against the real panel is run by the parent with the operator's
authorization and stops before the click.

S7. **The deployed handler works.** `npm run build` produces `dist/index.cjs`
with `exports.handler`, the SAM template points at `dist/index.handler`, and
`bedrock-agentcore` is a production dependency (not an esbuild external).

S8. **No scratch in the repository.** Test messages stay inside the test files.

## Tasks

| ID | Task | Specs | Route | State |
|---|---|---|---|---|
| W1 | Executor page injection + tests | S1, S6 | worker | done — `8ad1bdb` |
| W2 | Worker real journey + dry-run + outcome mapping | S2, S3, S4, S6, S7, S8 | worker | done — `8ad1bdb` |
| W3 | Ingest form validation and approval hash | S5 | worker | done — `8ad1bdb` |
| W4 | Real dry-run on AgentCore from Lambda, evidence in logs | S2, S3, S6 | inline | done — 30 s, summary reached, no click |
| W5 | Real create with the operator's authorization | S2, S4 | inline | done — #EM1103, verified in the panel and in DynamoDB |

## Log

L1 (verbatim, the operator's decision): "el dashboard ahce todo de 0 con next,
shadcn y hono si necesitas back, empeza con la opcion B igual, worker directo"

L2 (evidence): the spike proved the whole path. Lambda started an AgentCore
browser session, loaded 68 cookies from S3, reached the Tiendanube admin panel
(no login redirect, no headless challenge), and wrote a mock outcome in
11.5 s (`docs/spikes/agentcore-browser.md`).

L3 (decision): the placeholder is replaced by `src/executor`'s real journey via
an injected page, not by a Lambda copy of the executor. Two copies of the
form-filling logic would drift, and the drift would show up as a wrong shipment.

L4 (evidence, W4): `dryrun-004` ran on Lambda in `dry-run` mode with
`MDL_WORKER_MODE=dry-run`: session loaded from S3 (68 cookies), AgentCore
session started, admin panel loaded, and `runDryRun` stopped at the summary
with the create button present. Total 30,053 ms, init 685 ms, no click. The
table held 0 items before and after. The first attempt to test was rejected
before the browser opened because the AWS CLI on Windows double-encoded the
province's UTF-8 in the test file; real browser POSTs do not go through that
path. Recorded so the next tester uses an ASCII payload.

L5 (finding, fixed): a session expiry was first written as a fourth outcome
status, which `loadRunRecords` would have refused forever. It now persists as
`not-created` (the gate's vocabulary) with a top-level `sessionExpired: true`
attribute, and the ingest retries it instead of blocking.

L11 (real-table conformance, 25/25): the shared raw-document suite and the
dedicated guard tests pass against `mdl-shipment-attempts` in `us-east-2`, with
the table counted at 0 items before and after. The guard tests prove the
attempt+sentinel transaction, terminal release in the same transaction, and
`unknown` retention. A separate integration-harness fix was needed to represent
an orphan outcome without an attempt, which the one-item-per-attempt table
models as an outcome-only item; the harness now preserves an existing attempt
on write and creates the orphan otherwise. The independent verifier's third
pass found the three implementation gaps addressed and the post-click `unknown`
fix intact.

L12 (W5, authorized single create): the operator authorized one test shipment
with `MDL_DUPLICATE_WINDOW_HOURS=0`. Lambda created #EM1103 in 26.3 s end to end
(33 s including init). DynamoDB holds exactly one item: outcome `created`,
`shipmentId: #EM1103`, and the `__open__` sentinel released. The panel's Envío
Nube frame contains `EM1103` and the test recipient. No second message was sent.
The worker is left in `create` mode with window 0, as the operator chose. The
native review remains blocked by the provider's 120 s first-output timeout; the
independent verifier's verdict is the outside view used here.

L6 (independent verifier, blocking): the `sessionExpired()` check ran before
`UnknownOutcomeError`, so a post-click failure followed by a login URL became
`not-created` and invite a second create. Also, the ingest read-then-send and
the worker's per-`runId` condition allowed two concurrent submissions of one
message to reach the click. Fixes required before W5: `UnknownOutcomeError` is
classified before any session check, the worker requires an approval hash, and
an open-attempt sentinel per message is acquired in the same transaction as the
attempt, released only by a terminal outcome (created/not-created) and kept on
unknown, which is the atomic form of the gate's duplicate rule.

L7 (decision): the sentinel lives in the same table as a `__open__` sort key
under the message hash. `writeAttempt` becomes a transaction (attempt +
sentinel, both conditional). `writeOutcome` deletes the sentinel for
`created`/`not-created` and keeps it for `unknown`, which is what the gate
already says in words. The console's human resolution goes through the same
adapter, so resolving an unknown also releases the sentinel. The ingest's
read-then-send stays as fast feedback only; the worker's transaction is the
authority, because a read is not a reservation.

L10 (finding, fixed): live DOM inspection of the Envío Nube summary showed
`containerText()` returning `"Datos para envío\nEditar"`,
`"Modalidad de envío\nEditar"` (without carrier or price), and
`"Datos del destinatario\nEditar"`. The observed DOM is `H5.title` → header DIV
(`title + Editar`) → `DIV.nimbus-card_padding_none__...` →
`DIV.nimbus-card_container__tid0fo0 ...` (full card content) → outer grid; the
nearest generic ancestor was only the header wrapper. `containerText()` now
prefers the nearest ancestor whose class contains `nimbus-card_container`, then
falls back to the previous nearest `div`/`section`/`article`/`li`, then the
label. Whitespace normalization, the 2,000-char cap, and `null` on empty are
unchanged. The shared helper fixes both the `readSummary()` cards and the
`readDetail()` `Datos del envío` card; no click, gate, or journey behavior
changed.

L13 (IaC durability): the operator authorized `create`. No test shipment was
enqueued. `MDL_WORKER_MODE=create` is now explicit on `ShipmentWorker` in
`aws/infra/template.yaml`, merged with the Globals environment, so future SAM
deploys do not reset the live worker mode.

L14 (dashboard queue status): the dashboard gets a separate best-effort read
model. `POST /api/shipments` writes an `enqueued` item (keyed by `runId`, TTL
seven days) before `SendMessage`; the worker updates `running` and then the
closed outcome vocabulary (`created`, `unknown`, `not-created`,
`session-expired`, `dry-run`, `refused`, or `error`). `GET /api/queue` scans
a bounded multi-page prefix of up to 1,000 evaluated items, skips malformed rows,
sorts by `createdAt` newest-first, and returns at most 50.
The queue table is retained and PAY_PER_REQUEST, with its name supplied through
`MDL_QUEUE_TABLE`. Every queue write is best-effort and logs only runId plus a
safe error name, never the message or recipient. This status is
**non-authoritative for shipment safety**: the run store's attempt/outcome
records, open-attempt reservation, duplicate gate, and click boundary remain
the sole authority; queue data must never drive retries, duplicate decisions,
or a create click.
