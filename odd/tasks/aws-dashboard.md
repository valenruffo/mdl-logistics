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

S10. **One identity provider, no self-registration.** The dashboard uses
Amazon Cognito through Auth.js (next-auth v5). The SAM template owns the user
pool `mdl-logistics-users`, the `mdl-dashboard` app client and the
`mdl-logistics-<account id>` domain. Only an administrator can create users;
the first operator is `ruffovalen@gmail.com`. Adding another user later is a
Cognito operation and does not change the app.

S11. **Every page and API route is authenticated.** Auth.js middleware
(`src/proxy.ts`, Next 16's middleware convention) uses the `authorized`
callback: unauthenticated API calls receive a JSON 401, and pages redirect to
`/signin`. Auth.js's own `/api/auth/*` routes and static assets stay public.
The Hono catch-all checks `auth()` again before `app.fetch`; its guard is
tested with an injected fake auth function.

S12. **No secrets or identities in code.** `COGNITO_CLIENT_ID`,
`COGNITO_CLIENT_SECRET`, `COGNITO_ISSUER`, `AUTH_SECRET` and
`AUTH_TRUST_HOST` come from the environment. Real `.env*` files stay ignored.
The Cognito button says `Entrar con Cognito` and the nav has a `Salir` control.

S13. **Renewal is interactive and human-driven.** `/session` starts one
AgentCore Browser session and embeds its signed live view. The operator logs
in on the store's normal login page using whatever the store offers, including
an access/recovery key; the app does not automate, prescribe or restrict any
step, and completion is recognised only when the admin shell is loaded.

S14. **The renewal API carries no session material.** The one in-flight
renewal is a metadata object (`sessionId`, `browserId`, `startedAt`) under
`MDL_LOGIN_STATE_KEY`; the exported `storageState` is written directly to
`MDL_SESSION_BUCKET`/`MDL_SESSION_KEY` with SSE. Responses carry only live-view
URLs, expiry and status; signed URLs, cookies and storageState stay out of
logs.

## Tasks

| ID | Task | Specs | Route | State |
|---|---|---|---|---|
| D1 | Scaffold `web/` with Next 16, Tailwind and shadcn; read the bundled Next docs first | S1 | worker | pending |
| D2 | Hono API: enqueue, runs, resolve, session read/upload | S2, S4, S5, S6, S7, S8 | worker | pending |
| D3 | The three screens | S3 | worker | pending |
| D4 | Local run + Amplify deployment | S9 | inline | blocked on D1-D3 and the Amplify app |
| D5 | Cognito + Auth.js authentication for pages and API | S10, S11, S12 | worker | done |
| D6 | Real enqueue to SQS, dry-run in Lambda, then a real create with the operator's approval | S5 | inline | blocked on D4 and D5 |
| D7 | Session renewal through an interactive AgentCore Browser live view | S7, S8, S13, S14 | worker | done |

## Log

L1 (verbatim): "el dashboard ahce todo de 0 con next, shadcn y hono si necesitas back"

L2 (verbatim): "na todo en el mismo, no es nada wow ni presentable, es para manejarlo mas que nada"

L3 (decision): the dashboard uses the same pure modules as the executor for
parse, form and hashes, and one Hono app for the API. It is deliberately plain:
function over presentation. Auth is Cloudflare Access per ADR 0001 and is wired
at deployment; the app does not invent a second password system.

L4 (D5, decision + evidence): the operator replaced the Cloudflare Access
plan for this app with Amazon Cognito as the identity provider and Auth.js
(next-auth v5) inside Next. There is one admin-created user and no
self-registration; the same pool can hold more users later. The operator email
is `ruffovalen@gmail.com`; it is used only by the later AWS CLI user-creation
step, not by application code or tests.

D5 added `DashboardUserPool`, `DashboardUserPoolClient` and
`DashboardUserPoolDomain` to `aws/infra/template.yaml`, plus outputs
`UserPoolId`, `UserPoolClientId`, `UserPoolDomain` and `UserPoolIssuer`. It
added `web/src/auth.ts`, `web/src/proxy.ts`, the Auth.js route, a plain
`/signin` page with an `Entrar con Cognito` button, a `Salir` nav control, and
an auth guard in the Hono catch-all route.

Evidence: `npm test` in `web/` passed 10/10, including injected-auth assertions
that `/api/runs` and `/api/shipments` return 401 before `app.fetch` and that
`/api/auth/*` stays public. `npm run build` in `web/` passed (Next 16.5.1;
proxy/middleware registered). A local production smoke with placeholder
Cognito env and `AUTH_SECRET` returned 401 JSON for `/api/runs` and
`/api/shipments`, 200 for `/api/auth/session`, 307 to `/signin` for `/`, and
200 for `/signin`.

Later AWS CLI step (operator authorized, not run here):
`aws cognito-idp admin-create-user --user-pool-id <UserPoolId> --username ruffovalen@gmail.com --user-attributes Name=email,Value=ruffovalen@gmail.com Name=email_verified,Value=true`.
Amplify/local runtime needs `AUTH_SECRET`, `AUTH_TRUST_HOST=true`,
`COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET` and `COGNITO_ISSUER` from the
stack outputs. `web/.gitignore` keeps real `.env*` ignored and allows a
placeholder `.env.example`; the tool's safety policy blocked writing that
example file, so it must be added manually if wanted.

L5 (D4/D5, decision + evidence): the app stays on Next 16.5.1. Amplify
Hosting's managed SSR documentation says Next.js 12–15, but the official
`@aws-amplify/adapter-nextjs` 1.8.1 declares Next 16 compatibility
(`>=13.5.0 <17.0.0`; PR aws-amplify/amplify-js#14639, "feat: add next16
support", merged 2026-01-08). The decision is to keep Next 16 and use the
adapter. It is installed as a dev dependency; the app keeps Next 16's
`web/src/proxy.ts` middleware convention.

Verification caveat: the adapter is the Amplify API/Data server-runtime
adapter (`createServerRunner`, `generateServerClientUsingReqRes`), not a
hosting build adapter. PR #14639 only widened its `next` peer/dev range; the
package has no CLI, no `amplify.yml` requirement and no `.amplify-hosting`
output. No manifest was invented and no `.amplify-hosting` directory was
created.

The deployment output actually verified is the Next build in `web/.next`:
`BUILD_ID` (`Dm50CWJaoX5zsiT9wdTkj`), `build-manifest.json`,
`routes-manifest.json`, `required-server-files.json`,
`prerender-manifest.json`, `app-path-routes-manifest.json`, `server/app/**`,
`server/middleware.js` and `static/**`. `web/amplify.yml` uses Amplify's
documented SSR buildspec (`npm ci`, `npm run build`,
`baseDirectory: web/.next`). Amplify Hosting's manual-deploy documentation
says manual deploys are not supported for SSR, so there is no supported
manual zip/CLI deploy command for this app; deployment is a Git-connected
Amplify app with its SSR service role. Next 16 is outside the managed SSR
documented range, so the adapter peer range alone does not prove managed
hosting support.

L6 (D7, decision + evidence): session renewal no longer depends on exporting
a local profile. `web/src/server/session-login.ts` opens one AgentCore Browser
session (900 s, 1280×800), connects Playwright over CDP only to open the store
admin entry, disconnects, and keeps the session for the embedded live view.
`POST /api/session/login` starts (or re-attaches to) the one renewal and
returns `{ liveViewUrl, expiresIn: 300 }`; `GET` returns `waiting` with a fresh
URL, `done` after writing `storage-state.json` with SSE and stopping/clearing
the session, or `idle`; `DELETE` stops and clears. The existing `GET`/`PUT
/api/session` behavior is unchanged. `/session` has the primary `Renovar
sesión` button, the 1280×800 `BrowserLiveView`, 2 s polling, `Cancelar`, and
the previous file upload relabelled `Reemplazo manual (alternativa)`.

Operator note: the store login does **not** use a classic 2FA code. The
operator clicks a `clave de acceso/recuperación` link and authenticates with
it. The live view therefore starts on the normal login page and leaves the
human completely free to follow that link, type whatever it asks, and
navigate; the implementation automates no credential, code or navigation
step and does not restrict where the browser can go. Completion detection
only recognises the admin shell: the top URL contains
`/admin/apps/envionube` and not `/auth/login`, and an already-mounted Envío
Nube frame must not be on a login URL.

Environment: `AWS_REGION`, `MDL_SESSION_BUCKET`,
`MDL_SESSION_KEY` (default `storage-state.json`), `MDL_LOGIN_STATE_KEY`
(default `login-session.json`), `MDL_BROWSER_ID` (default
`mdl_worker-M6VPsSrYYS`, the worker's browser) and `MDL_STORE_ORIGIN`.
Dependencies installed in `web/`: `bedrock-agentcore@0.6.0` and
`playwright-core@1.65.2` with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`. The
installed export map has `./browser/live-view` (not `./live-view`), so the
client uses `bedrock-agentcore/browser/live-view`. The SDK's typed
`startSession` option is `viewport`; the SDK maps it to the wire field
`viewPort`.

Packaging note: the SDK's `BrowserLiveView` imports bare `dcv`/`dcv-ui`, which
the package does not declare; its copies live under
`dist/src/tools/browser/live-view/nice-dcv-web-client-sdk` and `dcv-ui` also
needs Cloudscape. `web/next.config.ts` aliases those local files,
`web/public/nice-dcv-web-client-sdk` serves the DCV runtime, and
`@cloudscape-design/components`, `@cloudscape-design/global-styles` and
`@cloudscape-design/design-tokens` are installed. The client loads the
component with `next/dynamic` and `ssr: false` because DCV touches browser
globals.

Evidence: `npm test` in `web/` passed 24/24, including the offline
`session-login.test.ts` fakes (start persists state, existing state re-attaches,
waiting returns a fresh URL, the logged-in page writes storageState and clears
the state, cancel clears, no cookie/signed URL is logged, and the three API
routes delegate to the injected service). `npm run build` in `web/` passed
(Next 16.5.1; all routes including `/session` and the `/api/[[...route]]`
catch-all). No AWS call was made and no commit was created.

L7 (D7 follow-up, fix + evidence): two production symptoms remained in the
embedded live view. The remote desktop painted one frame and then froze
(frozen video), and the fixed-size 1280×800 view occupied only about 70% of the
available width instead of using the viewport (70%-width symptom).

`web/src/components/dcv-live-view.tsx` now makes the same best-effort
`requestDisplayLayout([{ name: "Main Display", rect: { x: 0, y: 0, width,
height }, primary: true }])` call as the official wrapper once
`dcv.connect` resolves, with sync/async failures swallowed so they cannot break
the connection; `web/src/types/dcv.d.ts` types that method. The component keeps
a stable target id, measures its container with `ResizeObserver` plus window
resize, and scales the exact 1280×800 target with top-left transform origin
inside a scaled wrapper so it fits centered without clipping or scrollbars.

`web/src/components/session-panel.tsx` now renders the live view in a
full-screen `fixed inset-0 z-50` modal with `role="dialog"`,
`aria-modal="true"`, a header containing the title, connection/error state,
`Cancelar` and (when there is a live-view error) `Reintentar`, and a
`flex-1 min-h-0` body. Body scroll is locked while the modal is open and the
previous inline overflow is restored on close/unmount. The existing 2 s polling
and the `current ?? body.liveViewUrl` stability rule are unchanged.

Verification: `npx eslint` on the three changed source files passed;
`npm test` in `web/` passed 24/24; `npm run build` in `web/` passed (Next
16.5.1, TypeScript and all routes). No AWS call was made and no commit was
created.

L8 (D7 follow-up, fix + evidence): the renewal lifecycle could go stale
without the UI knowing. `login-session.json` in S3 can reference an AgentCore
Browser session that is already TERMINATED/expired; `start()` blindly attached
to it and signed a live-view URL, so DCV failed with `code 10`, and `status()`
then failed to connect CDP and surfaced `the browser session could not be
inspected`. The browser session is remote state and outlives neither its 900 s
timeout nor an explicit stop, while the metadata object has no such expiry.

`web/src/server/session-login.ts` now treats readiness as part of the
persisted state. `BrowserLike` exposes `getSession({ sessionId })`, and the
non-logging `isSessionReady(client, sessionId)` helper is true only for
`status === "READY"`; any lookup error is false. When state exists, `start()`
attaches and checks readiness: READY keeps the existing re-attach path and
mints a fresh live-view URL; not READY does a best-effort `stopSession()`,
deletes the stale metadata (also best effort) and falls through to the
no-state path, creating a fresh session and overwriting the state. `status()`
checks readiness before CDP: a stale session is stopped best-effort, the state
is deleted and the result is `{ status: "idle" }`, so the UI resets instead of
showing an inspection error; READY keeps the existing CDP inspection path
unchanged. `cancel()` still deletes the state and returns `cancelled` even
when the session is already dead.

Tests add configurable `getSession` fakes: stale TERMINATED state is replaced
by a fresh session and new signed URL/state, a throwing `getSession` also
recovers with a fresh session, and stale `status` returns `idle` and deletes
the state without touching CDP. Existing re-attach, waiting, completion,
cancel and no-logging tests pass unchanged.

Verification: `npx eslint src/server/session-login.ts
src/server/session-login.test.ts` passed; `npm test` in `web/` passed 27/27;
`npm run build` in `web/` passed (Next 16.5.1, TypeScript and all routes). No
AWS call was made and no commit was created.

L9 (D7 follow-up, fix + evidence): the live-view login prompt was not evidence
of an expired session. A read-only AgentCore probe confirmed that the S3
`storage-state.json` still loaded the authenticated admin app, but `start()`
opened the remote browser without injecting those cookies and then navigated.
The human therefore saw a fresh login page even though the persisted session
was usable.

`web/src/server/session-login.ts` now reads the same
`MDL_SESSION_BUCKET`/`MDL_SESSION_KEY` object through `GetObject` before
navigation. When it contains a `cookies` array, `start()` calls the optional
`context.addCookies(cookies)` before `page.goto(ADMIN_APP...)`; the S3 object
remains the only source of truth and no second copy is persisted. Missing,
unreadable or malformed storage state, an unavailable `addCookies`, and an
`addCookies` failure all fall back silently to an empty context so the human
can still log in manually in the live view. No error, signed URL or cookie
material is logged.

Expiry caveat: `admn_session` can be expired while `site_session` still
authenticates the admin panel. The old single-cookie expiry label can
therefore say `vencida` even when the panel works; that label is not proof
that the whole browser session is unusable.

Tests prove the stored cookies are added before `goto`, malformed storage
state does not block start, an `addCookies` failure does not block start, and
the no-logging path now reads the S3 storage state too.

Verification: `npx eslint src/server/session-login.ts
src/server/session-login.test.ts` in `web/` passed; `npm test` in `web/`
passed 32/32; `npm run build` in `web/` passed (Next 16.5.1, TypeScript and
all routes). No AWS call was made and no commit was created.

L10 (D3 follow-up, UI + evidence): the authenticated app shell now uses a
left admin sidebar (`MDL · Envíos`, Encolar/Corridas/Sesión and Salir at the
bottom) with a compact horizontal top nav on mobile; unauthenticated pages
keep the centered sign-in layout and the old top navbar is gone. Encolar is a
client page with `lg:grid-cols-[minmax(0,1fr)_360px]`: the long composer stays
left and the sticky `Cola` panel stays right (below the form on mobile), so
the result no longer follows the form.

`queue-types.ts` defines the queue contract and local pending items.
`ShipmentComposer` reports start/success/failure through optional callbacks,
keeps the existing parse/form behavior and per-request pending state, and no
longer renders a success/error card below the long form. The page owns local
submitting/enqueued/error rows with `crypto.randomUUID()` ids, immediate
feedback, dismissal, and replacement by server rows once the run id appears.
`QueuePanel` polls `/api/queue` every 2 s with an in-flight guard, merges local
and server rows newest-first, maps every queue status (including the running
pulse and local Encolando…/Error states), shows run id/time/shipment/short
detail, and scrolls within a bounded height. It uses no localStorage and no
shipment message or recipient field.

No UI test runner or UI test file is configured in the delegated surfaces, so
validation is lint plus the existing offline suite and production build.
Verification: `npx eslint src/app/layout.tsx src/app/page.tsx
src/components/sidebar-nav.tsx src/components/queue-panel.tsx
src/components/queue-types.ts src/components/shipment-composer.tsx` in `web/`
passed; `npm test` passed 38/38. `npm run build` compiled successfully and
then stopped in TypeScript on `web/src/server/api.test.ts:46` (the concurrently
added queue test harness casts an object without `store` to `QueueHarness`);
that server test is outside this task's allowed edit surfaces. No AWS call was
made and no commit was created.

L15 (dashboard queue runtime): the queue table ARN had to be added to the
Amplify compute role's `mdl-dashboard-resources` policy. That role is managed
outside the SAM template, so the grant is not represented in
`aws/infra/template.yaml`. `web/src/server/api.ts` now falls back to the fixed
production table name `mdl-dashboard-queue` when `MDL_QUEUE_TABLE` is absent
or empty; an explicit non-empty env value still wins, an injected `queueStore`
still wins, and an explicitly disabled store stays disabled. The queue is a
**non-authoritative read model**: the run store, open-attempt reservation,
duplicate gate and click boundary remain the only authority for shipment
safety; queue data never drives a retry, a duplicate decision or a create
click.

Evidence: `npm test` in `web/` passed 40/40, including the fallback table
resolution, injected-store precedence and the explicitly disabled store;
`npx tsc --noEmit --incremental false` passed; `npm run build` passed
(Next 16.5.1). No AWS call was made and no commit was created.

L16 (panel field limits): some Envío Nube inputs cap their length, and long
values used to fail late in the worker. The limits were measured read-only on
2026-12-15 with `scripts/probe-field-limits.ts` (production AgentCore Browser,
session read from S3 into memory only, fictional request, 400 characters typed
into every visible input and then cleared; nothing submitted, no shipment
created) and are encoded in `src/core/field-limits.ts`.

| Form field | Panel input | Limit | How measured |
| --- | --- | --- | --- |
| `city` | `address.city` | 30 | `maxlength` attribute; 30 of 400 accepted |
| `address` (Calle) | `address.address` | 100 | `maxlength` attribute; 100 of 400 accepted |
| `number` | `address.number` | 6 | `maxlength` attribute; 6 of 400 accepted |
| `complement` | `address.complement` | 30 | `maxlength` attribute; 30 of 400 accepted |
| `neighborhood` | `address.neighborhood` | 30 | `maxlength` attribute; 30 of 400 accepted |
| `telefono` | `customer.phoneNumber` | 15 digits | digit mask; 15 of 400 accepted. Counted as digits, because the panel drops spaces, `+` and `-` |
| `height`, `width`, `depth` | `box.height/width/depth` | 3 | digit mask; 3 of 400 accepted (both modalities) |
| `weight` | `box.weight` | 5 | digit mask; 5 of 400 accepted |
| `declaredValue` | `declaredValue` | 16 | digit mask; 16 of 400 accepted |

No limit was observed (400 accepted) for `name`, `lastName` and `email`, so none
is enforced. `zipCode` is not in the map: the panel mask held 4 digits, but the
form also accepts 8-character CPA codes that a digit probe cannot test.

Enforcement, one rule everywhere: `requestFromForm` (`src/ui/form.ts`) refuses
an over-limit value with `«Calle»: máximo 100 caracteres (tiene 120)` and never
truncates. It is shared, so the same check runs in (1) the dashboard composer
(`maxLength` attribute, live counter near the limit, inline error for values
set by the parser, and Encolar disabled with an explanation while any field is
over), (2) `POST /api/shipments` (400 `invalid-form` with the field errors,
before the queue entry and SQS), and (3) the worker's `prepareShipment`, which
refuses before a browser opens; the handler now also marks the dashboard queue
entry `refused` with the generic reason only (never the message, values or
recipient; best-effort, like every queue write).

Re-measure when the panel changes: `node --import tsx scripts/probe-field-limits.ts
[bucket]` (needs AWS credentials; `MDL_SESSION_BUCKET` or the bucket argument,
`MDL_STORE_ORIGIN` is read from the worker Lambda when unset). Compare the
printed table with `FIELD_LIMITS`, update it and the date in its comment.
Probe caveat: it types into a screen and clears it before the real fill; a
second run once timed out at the domicilio quotation after the screen-1 scan,
so a screen can be missed on a given run (the first run covered screens 3-4).
