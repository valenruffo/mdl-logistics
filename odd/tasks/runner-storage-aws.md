# Runner storage on AWS — slice 1

Status: in progress. 1a (the storage seam, file backend only) is delegated. 1b (the
DynamoDB adapter and table) is designed here and **does not start without an
explicit authorization to create AWS resources**.

The gate's evidence lives in two JSON files per run under
`artifacts/run-records/` (`src/cli/runRecord.ts`). AWS compute is ephemeral, so
that directory does not exist for a Lambda. This feature moves the evidence
behind a storage seam without changing a single gate rule, then swaps the
backend.

## Specs

S1. **One seam, two documents.** A `RunStore` interface owns `loadAll`,
`writeAttempt`, `writeOutcome` and the human-readable labels of a run's two
records. Both the pre-click record and the outcome move behind it; the gate's
semantics in `src/cli/gates.ts` are untouched.

S2. **The file backend is the default and keeps the files.** `fileRunStore(dir)`
reproduces today's behavior exactly, including the public legacy functions
`loadRunRecords`, `writeAttemptRecord` and `writeOutcomeRecord`, which stay
exported with the same signatures so every existing caller and test keeps
working.

S3. **Conformance before backends.** A store-agnostic test suite pins what any
backend must do: a missing store means no attempts; a malformed record refuses
(fail-closed); an unreadable outcome is treated as unresolved; an attempt and
its outcome join; a pre-click record without an outcome blocks; labels point at
the record and its outcome. Any future adapter (DynamoDB) must pass the same
suite unchanged.

Two deliberate differences from the file layout are part of the contract, not
bugs: a reused `runId` refuses instead of being overwritten (the never-rewrite
rule, made real), and an outcome for a run that has no attempt refuses instead
of becoming an orphan file. The file layout cannot represent an orphan either:
`loadRunRecords` ignores an `.outcome.json` with no attempt next to it.

S4. **No cloud, no SDK, no network in this slice.** 1a creates no AWS resource,
adds no dependency and makes no network call. The tests run offline in the
ordinary suite.

S5. **The DynamoDB design is written down, not implemented.** A separate section
below names the item shape, the key, the attributes, the access patterns and the
handoff for 1b, including the guard that a naive `attribute_not_exists(messageHash)`
put would reintroduce the forever-block v0.6.0 removed.

S6. **One truth in production.** When `MDL_RUN_STORE=dynamodb`, the gate, the
console's run list and every write use the same store; no surface keeps reading
the files. The console therefore reads raw documents from the store
(`listDocuments`), and the file backend's own console behavior is preserved.

S7. **A human can always resolve.** Whatever the store, a run left `unknown` or
`attempted-unresolved` can be resolved as `not-created` or `created` from the
console through an authenticated route that writes the outcome to the store in
force (`recordedBy: 'human'`). An already-resolved run refuses a second
resolution, and `created` requires a shipment id.

## Tasks

| ID | Task | Specs | Route | Commit |
|---|---|---|---|---|
| T1 | `src/cli/runStore.ts` + file backend; `runRecord.ts` delegates to it as documented wrappers | S1, S2, S4 | worker | done — `ce002b6` |
| T2 | Conformance suite in `tests/unit/run-store.test.ts`, wired into `npm test` | S3 | worker | done — `ce002b6` |
| T3 | DynamoDB adapter + table + conform test runner | S3, S5 | worker | done — `82b3ea3` (table authorized 2026-12-05) |
| T4 | Import today's records, compare, then decide whether production reads the table | S3, S5 | inline | imported and compared; **discarded by the operator: no migration** |
| T5 | Raw documents for the console (`listDocuments`) on both stores | S6 | worker | in progress |
| T6 | Human resolution route/UI over the active store + `MDL_RUN_STORE` selection | S7 | worker | in progress |
| T7 | Fresh start: delete the 17 imported items, deploy `file`, flip to `dynamodb`, verify with a new run | S6, S7 | inline | blocked on T5, T6 and the operator's authorization to delete the imported copy |

## DynamoDB design (for 1b, not built in this slice)

- **Table** `mdl-shipment-attempts`, on-demand, point-in-time recovery on.
- **Key**: partition `messageHash`, sort `runId`. One item per attempt. This is the
  access pattern the gate actually has (`records for this message`), and it turns
  the current full-directory scan into a `Query`.
- **Attributes**: `recordedAt`, `approvalHash`, `payload`, `confirmation?`,
  `status: 'attempted-unresolved'`, `note`, plus an `outcome` map written only
  once an outcome is known (`status`, `finishedAt`, `shipmentId`, `costShown`,
  `buyButtonVisible`, `buyCardText`, `reconciliation`, `reportPath`, `recordedBy`,
  `reason?`, `durationMs?`). Both documents of S2 travel in the same item, because
  the gate reads them together and a two-item join would make a half-written pair
  representable.
- **Never a `Put` guarded only by `attribute_not_exists(messageHash)`.** That is
  the forever-block of v0.5.0 in another syntax. Idempotency comes from the
  attempt item's own conditional write (`attribute_not_exists(runId)`), and the
  duplicate decision stays the code in `src/cli/gates.ts` over the attempts that
  the query returned.
- **Lease** (1b or later, once the browser is remote): same table, a separate
  partition `lease` with `holder` and `expiresAt`, conditional update. It is not
  part of 1a.
- **Import (T4)**: the current files are the source of truth; the import is
  additive and repeatable, and the gate runs against both backends during a
  read-only comparison before the file backend is retired.

## Log

L1 (verbatim, the user's choice of where to start): "Slice 1: DynamoDB + gate".

L2 (verbatim, the ADR accepted earlier): "Persistimos en DynamoDB tanto el
registro `pre-click` como el `outcome`, preservando la lógica exacta de
`src/cli/gates.ts` (ventana `0/24/48h` solo para `CREATED`, bloqueo *fail-closed*
permanente para `UNKNOWN` / `attempted-unresolved`, y resolución automática de
abortos pre-click)."

L3 (decision): the slice splits into 1a (seam + file backend, no cloud) and 1b
(DynamoDB adapter + table). 1a is authorized and reversible; 1b needs an
explicit authorization to create AWS resources and is not started.

L4 (state): no AWS resource has been created. The account is `945211380396`,
region `us-east-2`, `dev-cli` with PowerUser + IAMFull; AgentCore responds in
`us-east-2` and is denied by the organization's SCP in `us-east-1`
(`docs/adr/0001-runner-hosting.md`, section 6b).

L5 (verification, T1-T2, `ce002b6`): 402/402 tests, typecheck clean,
`src/cli/gates.ts` and `tests/unit/run-record.test.ts` byte-identical, all legacy
`runRecord` exports preserved by name and behaviour. The writer's own report
flags that `run-record.test.ts` leaves `mdl-run-records-*` temp directories
behind; pre-existing, not introduced here.

L6 (verification, T3, `82b3ea3`): table `mdl-shipment-attempts` created in
`us-east-2`, on-demand, PITR ENABLED. `npm test` 426/426 (offline) and the
integration conformance 16/16 against the real table, with the table counted at
0 items before and after: the suite cleans up exactly what it writes. The
integration test refuses to run without `MDL_RUN_STORE_TABLE=mdl-shipment-attempts`
and never prints other items. No real record has been imported, and production
still reads and writes the files.

L8 (decision, authorized): the cutover is complete, not a flag flip. The
console reads raw records and the operator resolves an unknown by writing an
outcome file; both are part of the switch or the system has two truths and an
unresolvable gate. The operator picked "Construir el cutover completo" over
leaving the table as a copy or dual-writing without moving the gate.

L10 (independent verifier, second pass): the attempt and the `__open__`
sentinel are one transaction, but a terminal outcome's update and the sentinel
delete were not. They must be one transaction too, so a failure leaves the
attempt open instead of half-released. The real-table conformance suite shares
message hashes across subtests and leaves sentinels behind, so it proves
nothing; it is split into raw-document conformance with the guard disabled and
dedicated guard tests with unique hashes and explicit cleanup. The worker also
needs the gate at execution time for the configured window: the open sentinel
is a concurrency mutex, not a substitute for the duplicate rule that lets a
repeat through when the operator disabled the window.

L9 (verbatim, the operator drops the history): "peor que es el cutover no
entiedo apra que es? osea toda LA DATA QUE HAY AHORA ME CHUPA UN HUEVO, no me
interesa migrar nada, empezamos de 0". There is no migration. The 17 imported
items are a test copy, not history to preserve; T7 deletes them (with the
operator's explicit confirmation, because it is a delete) and the system starts
empty. The files under `artifacts/run-records` stay as an untouched backup on
the VPS and are no longer read.

The two units already in flight are unaffected: T5 (the console reads raw
documents from the active store) and T6 (human resolution plus
`MDL_RUN_STORE=file|dynamodb`) are needed whether the table is empty or full.

L7 (import and comparison, authorized by the operator): the 17 attempts and
17 outcomes were copied from the container to a temporary directory (the VPS
copy and the local export were deleted afterwards) and imported once. Evidence:
the gate projection `loadAll()` from DynamoDB is deep-equal to the files' for
all 17, and all 17 raw items were read back and compared field by field against
their source documents, including the payload and the outcome map (17/17 exact).
The table holds exactly 17 items. Production still reads and writes the files:
the switch is an explicit decision, not a side effect of the import.
