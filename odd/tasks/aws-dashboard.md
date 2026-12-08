# Dashboard on AWS — Next.js + shadcn in `web/`

Status: in progress. The worker exists and was proven with a real dry run.
The dashboard starts from zero: it does not port the old UI's look, only its
behavior. The operator's words set the bar: "na todo en el mismo, no es nada wow
ni presentable, es para manejarlo mas que nada".

## Specs

S1. **One repository.** `web/` lives in this repo. Next.js App Router,
TypeScript, Tailwind and shadcn/ui. No separate repository.

S2. **The same logic, not a copy.** Parse, form validation and approval hashes
come from the existing `src/core`, `src/ui/form.ts` and `src/cli/gates.ts`,
imported from the Next server. The browser payload and the executor must agree
byte for byte.

S3. **Three screens, no marketing.** `/` — paste the message, see the parsed
fields, edit them, enqueue; `/runs` — recent runs with state, shipment id,
duration, quote and the human-resolution control; `/session` — storageState
expiry, where the session lives, and a way to replace it. Spanish, plain, and
no decorative copy.

S4. **The API is Hono inside Next.** `web/src/server/api.ts` is a Hono app
mounted at `/api/*` by a catch-all route. It reads and writes the same
DynamoDB table (`mdl-shipment-attempts`) and SQS queue as the worker, using the
AWS SDK. No second source of truth and no polling of SQS messages.

S5. **No shipment without the gate.** Enqueue validates the form, computes the
message hash and approval hash with the existing functions, and refuses an
unresolved or created duplicate exactly like the gate. The queue response is a
`202` with a run id.

S6. **Human resolution is in `/runs`.** A run that is `unknown` or
`attempted-unresolved` can be resolved `not-created` or `created` with a `#EM`,
writing the outcome to the same table. An already-resolved run refuses.

S7. **Session is visible and replaceable.** `/session` shows the `expires` of
the `admn_session` cookie read from S3, and uploads a replacement
`storage-state.json` to the same bucket/key. It never logs or echoes the file
contents.

S8. **Tests run offline.** Unit tests for the API handlers use an injected AWS
client and the real pure logic. No AWS call in the suite, no real shipment.

S9. **Deploy is Amplify.** The app is built for Amplify Hosting. The backend
uses the environment (`AWS_REGION`, table, queue, bucket) and the runtime's AWS
credentials, not keys committed to the repository.

## Tasks

| ID | Task | Specs | Route | State |
|---|---|---|---|---|
| D1 | Scaffold `web/` with Next 16, Tailwind and shadcn; read the bundled Next docs first | S1 | worker | pending |
| D2 | Hono API: enqueue, runs, resolve, session read/upload | S2, S4, S5, S6, S7, S8 | worker | pending |
| D3 | The three screens | S3 | worker | pending |
| D4 | Local run + Amplify deployment | S9 | inline | blocked on D1-D3 and the Amplify app |
| D5 | Real enqueue to SQS, dry-run in Lambda, then a real create with the operator's approval | S5 | inline | blocked on D4 |

## Log

L1 (verbatim): "el dashboard ahce todo de 0 con next, shadcn y hono si necesitas back"

L2 (verbatim): "na todo en el mismo, no es nada wow ni presentable, es para manejarlo mas que nada"

L3 (decision): the dashboard uses the same pure modules as the executor for
parse, form and hashes, and one Hono app for the API. It is deliberately plain:
function over presentation. Auth is Cloudflare Access per ADR 0001 and is wired
at deployment; the app does not invent a second password system.
