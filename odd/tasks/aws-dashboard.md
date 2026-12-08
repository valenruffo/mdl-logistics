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

## Tasks

| ID | Task | Specs | Route | State |
|---|---|---|---|---|
| D1 | Scaffold `web/` with Next 16, Tailwind and shadcn; read the bundled Next docs first | S1 | worker | pending |
| D2 | Hono API: enqueue, runs, resolve, session read/upload | S2, S4, S5, S6, S7, S8 | worker | pending |
| D3 | The three screens | S3 | worker | pending |
| D4 | Local run + Amplify deployment | S9 | inline | blocked on D1-D3 and the Amplify app |
| D5 | Cognito + Auth.js authentication for pages and API | S10, S11, S12 | worker | done |
| D6 | Real enqueue to SQS, dry-run in Lambda, then a real create with the operator's approval | S5 | inline | blocked on D4 and D5 |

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
