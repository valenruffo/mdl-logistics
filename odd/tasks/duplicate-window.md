# Duplicate window and the agent's settings

Status: in progress. Slice 1 (settings store + configurable window) unblocks the
operator; the Configuración panel and the session renewal come after it.

The gate that protects against a repeat blocks **forever**: it compares the
message fingerprint against every created run record and never looks at a clock
(`src/cli/gates.ts:342-378`). The operator's rule is narrower and was never
implemented: repeats on a different day are legitimate; repeats close in time
are the ones worth stopping. There is also no surface where the operator can
change such a rule: env vars need a container recreate, and no settings file
exists.

## Specs

S1. The duplicate gate blocks a repeat only inside a configured window. Outside
that window the same message runs again normally, and the run record it writes
is fresh, not a reuse.

S2. "por defeco debe venir desdactivado xq no tiene sentido" — the default is
**disabled**: with no configuration the gate never refuses a repeat of a message
that already **created** a shipment, and the first run of a same-day repeat is not
refused.

S2b. The window time-bounds the **created** duplicate only. A run that was clicked
and never resolved (`unknown`, `attempted-unresolved`) is not a duplicate but an
open question: time does not answer it, so it keeps blocking whatever the window
says, until the operator reconciles it. Recorded as its own spec because it is the
one part of the gate that is about evidence rather than about time.

S3. The window is selectable as `desactivado`, `24` hours or `48` hours.

S4. Changing the window takes effect on the next run, without a rebuild and
without recreating the container ("toco, spinner ... y que este segun la
configuracion").

S5. A refusal still names the shipment it is protecting and the stage, exactly as
today: `refused: this message already created a shipment (#EM1094) (etapa:
prior-attempt)`.

S6. A run record whose timestamp cannot be read stays **fail-closed** (blocks):
an unparseable record is not evidence that the window passed.

S7. No store credential is stored, requested or filled anywhere. Session renewal
stays a human login; the interface may report its progress, never imply an
automatic login with a stored password.

S8. **"Actualizar token" lives in Configuración and needs no command.** One
button starts the renewal: the server opens its own browser on the store login,
the dashboard shows that browser's screen, and the operator types their password
and 2FA code there ("me abra el navegdaor todo perfecot par iniciar sesion poenr
mi codigo").

S9. When the admin shell appears, the app saves the session by itself, closes
that browser by itself, and reports the new expiry ("que tome esa sesion y guarde
todo y me cierre le navegador solo autoamtico cuando este todo listo").

S10. The panel states where it is at every moment (`abriendo`, `esperando
login`, `esperando el código`, `guardando`, `listo`, `falló`) and the button
spins until the saved session passes `session-check` (exit 0). It never says
"listo" on a saved file that was not verified.

S11. Nothing the operator types into that screen is logged, echoed, stored or
sent anywhere except to the store's own login form. The screen stream is
authenticated like every other route: no credential, no keypress and no
screenshot of a filled password field is written to the artifacts.

S12. That browser can only reach the store login: it creates nothing and buys
nothing, and it is closed on success, on failure and on timeout.

## T4 design (decided, not delegated)

The browser must live on the server: the session file is what the app uses, and the
operator's own browser is on another machine. So the flow is a server-side
Playwright browser driven from the page.

- One login session per process, held by one module (`src/ui/session-login.ts`).
  States: `abriendo`, `esperando-login`, `esperando-codigo`, `guardando`, `listo`,
  `falló`, `cancelado`, `vencido`. Every transition is observable through the state
  read; nothing is inferred by the page.
- Authenticated routes, cookie-protected like `/api/queue`: start, state, screen
  (PNG), input, cancel. The input route accepts a click coordinate, a key, or text.
  It never echoes text back, never logs it and never writes it to an artifact.
- It takes the same `browserLock` a create run takes, so a login dialog and a
  shipment run can never share a Chromium.
- Completion is detected by the existing session probe (`readSessionState` in
  `src/ui/sessionCheck.ts`), not by a timer or a URL guess. On success: save the
  context's `storageState` to the configured path atomically at mode 600, close the
  browser, then run the session check. `listo` only after that check passes (S10).
- It is closed on success, on failure, on cancel and on timeout (S12). A closed or
  cancelled dialog leaves the previous session file untouched.
- The screen stream is a screenshot per request, at most one in flight; it is not
  stored anywhere.

## Tasks

| ID | Task | Specs | Route | State |
| --- | --- | --- | --- | --- |
| T1 | Settings store: a validated JSON under `artifacts/`, defaults in code, unreadable values fall back to defaults | S2, S3, S4 | worker | done — `74c6f9d` |
| T2 | Gate window: inject the window into `assertNoBlockingPriorAttempt` from its two callers; unparseable stamps stay fail-closed | S1, S2, S5, S6 | worker | done — `74c6f9d` |
| T3 | Configuración panel in the rail: the window selector, saved on change, the rail reads it back | S3, S4 | worker | pending |
| T4a | Server side of the renewal: the login session module, its five authenticated routes, the lock, the detection, the atomic save and the check | S8, S9, S11, S12 | worker | pending |
| T4b | Page side of the renewal: the "Actualizar token" button, the streamed screen, the input forwarding and the states until `listo` | S8, S10 | worker | pending |
| T5 | Fallback for a session produced outside the app: an authenticated upload of a `storage-state.json`, written atomically at mode 600 | S7, S10 | pending |

## Log

L1 (verbatim): "lo que no entiendo, en teoria la sesion de tiendanube que diraba 30 dias ya vencio, y verifique y me pone suable no entiendo, anda o no anda, donde la pongo para actualziarla? esta todo re verde eso, no e sun dashbaord comodo de configurar, e intent eponer uno y no me dejo xq ya lo use hace unos dias, ya habalmos que eso no peudo ocurrir, una misma perosna peude hacer compras en dias separados, no mismo 3 compras distintas en un mismo dia, asi que esa limitacion no tiene sentido, de utlima poner en configuracion del agente, donde este rtambine lo de el token de accesos de tiendanube para renovar el navegador, para cambiar ya sea desactivado, 24 horas, 48 horas, por ejemplo y se active enseguida, osea toco, spinner de boton hasta que este 100% activo para ya ir cargar y que este segun la configuracion. por defecot debe venir desdactivado xq no tiene sentido, igual lo del navegador nc si esta o no xq lo que me bloqueo ahora es la repeticion no el navegador"

L2 (evidence, explorer): the gate lives at `src/cli/gates.ts:342-378`,
called from `src/ui/actions.ts:384` and `src/cli/ship.ts:356`; identity is
`messageFingerprint` (`gates.ts:306-308`), the message hash only; no `Date`
arithmetic exists in `gates.ts`; `recordedAt`/`finishedAt` are loosened to
`'(not recorded)'` on read (`src/cli/runRecord.ts:163`), so unparseable stamps
must be handled explicitly.

L3 (evidence, explorer): the rail's expiry reads the `admn_session` cookie's
`expires` from the storageState and floors it (`src/ui/console.ts:369-386`),
warning from `EXPIRY_SOON_DAYS = 3`. The deployed file is 31,904 bytes, dated
2026-11-17 22:49, mode 600, mounted at `/run/mdl/storage-state.json`; the
operator's session file lives at `session/storage-state.json` in the server's
clone. No automatic re-login is possible: `scripts/session-export.mjs:4-11` is
explicit that the 2FA recovery code keeps login human.

L4 (decision): enabled by the operator's own words in L1 (S2). Disabled default
means a same-day repeat is not refused; the accepted cost is an accidental
duplicate, which creates an unpaid label and is resolved by hand — creating does
not charge (R10 as amended).

L5 (correction of the runbook): the deploy doc points at `/srv/mdl-session/…`,
but this deployment mounts `./session/storage-state.json` from the repository
root. Recorded here so the next session does not chase the wrong path.

L6 (verbatim): "beuno no se, poneme un boton en configuracion que sea Actualizar token o nc lo que se ay me abra el navegdaor todo perfecot par iniciar sesion poenr mi codigo y ahi que tome esa sesion y guarde todo y me cierre le navegador sol oautoamtico cuando este todo listo, no pienso tirar un solo comando, para algo tenemso un dashboard"

L7 (constraint, from the code): the browser that must hold the session lives on
the server, so the operator's screen cannot be the one that logs in. The store's
login also demands a 2FA recovery code, which no automation can supply. Hence
S8-S12: a server-side browser the operator drives through the dashboard.
`MDL_HEADLESS=true` is not an obstacle — a headless Chromium can be screenshotted
and driven through the same CDP surface. The risk to state honestly: some login
flows challenge a headless browser, and that shows up as a stop the operator sees
in the panel, never as a silent failure.

L8 (decision, parent, after the writer's question): the window bounds the created
duplicate only (S2, S2b). Two tests outside the writer's surfaces pinned the old
forever-block of an unresolved record; they were right to keep blocking, and the
spec was wrong to say "does not block anything". The writer's alternative — delete
its own unresolved-window test — was refused: the coverage is inverted instead, so
it now asserts that an unresolved record blocks whatever the window says.

L9 (review correction, native): the refuter and both reviewers found one
introduced CRITICAL. `attemptStampMs` fell back from a created record's unreadable
`outcome.finishedAt` to `recordedAt` — written before the click, so always older —
which made a corrupt creation stamp look older than the window and let the
duplicate through, against S6. Fixed by measuring a created record by its own
creation stamp only; a new test pins it (`a created record with an unreadable
creation stamp blocks, however old its attempt stamp is`). Lineage
`review-1aec51c9429d4990`, correction 46 diff lines, `risk` + `reliability` +
refuter + targeted validator: approved and the authority burned.

L10 (deploy): `74c6f9d` then `60ec43a` (v0.6.0) rebuilt and recreated on the VPS.
Verified from the server: commit `60ec43a`, container healthy, image reports
`0.6.0`, no `artifacts/settings.json` on the volume — which is the disabled
default, the state the operator asked for. Tests 353/353, typecheck clean.
