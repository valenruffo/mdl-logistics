/**
 * The one page: an operator's desk, not a console with tabs.
 *
 * The layout follows the approved artboard (`design/consola-operador/04-mesa-con-rail.html`)
 * exactly: a 224 px dark rail on the left holding the agent's state, and a
 * single centred work column on the right holding the whole shipment flow.
 *
 * - **The rail** is fed only by `GET /api/console`: the session as the last
 *   recorded check saw it (plus the panel cookie's expiry), the newest run
 *   records, the newest failing report, the count of open attempts and the
 *   duplicate window in force (the agent's settings). Every one of those is
 *   closed-vocabulary data — a level, a timestamp, a count, an identifier, a
 *   number of days, a number of hours. No report text, no check output, no
 *   recipient data, no cookie value. The rail's dots always carry a word next to
 *   them, so no state is conveyed by colour alone.
 * - **The work column** is paste → `Analizar` → edit → `Crear envío`. Create is
 *   the only run path (`Probar en seco` was removed; the executor's dry run
 *   stays a dev-tool/harness capability). There is no approval hash and no
 *   typed token: creating a shipment costs nothing, so it needs no ceremony
 *   (R10 as amended). Buying the label does cost money, it stays forbidden, and
 *   nothing on this page names it.
 *
 * The markup carries **no data**: every value on screen comes from
 * `/api/console` or from an analyze/run response, and the client writes all of it
 * with `textContent`. Nothing on this page is written by a model.
 *
 * The rail says only what an operator reads at a glance: the session's word and
 * when it was last verified (plus the panel cookie's expiry), the last five runs,
 * the error word and, when there is one, the failing check with its time. It
 * explains nothing: process facts, artifact listings and the on-disk notes live in
 * the request docs, not here.
 */

import { CARRIER_NAME } from '../core/carrier';

/**
 * What the rail's footer shows on the right. The artboard prints a commit hash
 * there; the page cannot know one without shelling out to `git` at runtime, so it
 * prints the package version instead. `tests/unit/ui-flow.test.ts` pins it to
 * `package.json`, so the two cannot drift apart.
 *
 * The standing rule: every deploy that ships changes bumps the minor version
 * here and adds a line to `CHANGELOG` below, so the operator can tell from the
 * sidebar whether the deployed page is the version of the change.
 */
export const APP_VERSION = '0.8.0';

/**
 * What each shipped version carried, newest first, maintained by hand. The
 * rail's footer turns this into a CSS-only popover: tapping the version opens
 * the list, so the operator reads what changed without a dialog or any script.
 * Keep it to the last few versions.
 */
export const CHANGELOG: ReadonlyArray<{ readonly version: string; readonly note: string }> = [
  { version: '0.8.0', note: 'botón «Actualizar token» en Configuración: renovás la sesión de la tienda desde la página, sin comandos, y el navegador se cierra solo cuando quedó guardada y verificada' },
  { version: '0.7.0', note: 'configuración del agente en el rail: la ventana de duplicados se elige y se guarda desde la página, y vale desde la próxima corrida, sin reiniciar nada' },
  { version: '0.6.0', note: 'una repetición del mismo mensaje ya no se frena para siempre: ventana de duplicados configurable, apagada por defecto' },
  { version: '0.5.0', note: 'la cotización que leyó el panel se muestra con el desenlace, tal cual la dijo' },
  { version: '0.4.0', note: 'cola de envíos persistente: encolá varios y se crean solos, uno por uno' },
  { version: '0.3.0', note: 'duración de cada corrida, Analizar habilitado durante la corrida, panel de Corridas a la derecha' },
  { version: '0.2.0', note: 'sucursal punta a punta, cola de envíos, progreso por pasos, match por calle+número' },
  { version: '0.1.0', note: 'MVP domicilio' },
];

export const PAGE_HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>MDL Logistics — enviar un pedido</title>
<script>
/* The saved theme is applied before the first paint, so a page opened in dark
   never flashes light. The key is the same one the script below writes. */
(function () {
  'use strict';
  try {
    var saved = localStorage.getItem('mdl-theme');
    if (saved === 'light' || saved === 'dark') document.documentElement.setAttribute('data-theme', saved);
  } catch (ignored) {}
})();
</script>
<style>
  :root {
    color-scheme: light;
    --bg:#f6f5f2; --surface:#fff; --ink:#15181d; --muted:#5b6270; --line:#e4e1da; --field:#fdfcfa;
    --rail:#1a1d22; --rail-ink:#e7e5e0; --rail-muted:#8f96a2; --rail-line:#2a3038;
    --rail-edge:#6b7484; --rail-hover:#22272e; --rail-focus:#66c2a4;
    --rail-ok:#5fbf9a; --rail-warn:#e0b862; --rail-bad:#f0907d;
    --accent:#1f5c4a; --accent-ink:#fff; --accent-off:#e9e7e2;
    --ok:#2f8a68; --warn:#c9963c; --bad:#c9614f;
    --ok-text:#1f6b4f; --warn-text:#7a5a12; --bad-text:#a23325;
    --focus:#1f5c4a;
    --sans:-apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
    --mono:ui-monospace, "Cascadia Mono", Consolas, monospace;
  }
  /* Dark, chosen by hand: the rail's palette carried over the work column. */
  html[data-theme="dark"] {
    color-scheme: dark;
    --bg:#0e1116; --surface:#151a21; --ink:#dfe3e9; --muted:#8b93a1; --line:#252c36; --field:#11161c;
    --accent-off:#1f252d; --focus:#5fbfa0;
    --ok-text:#5fbf9a; --warn-text:#e0b862; --bad-text:#f0907d;
  }
  /* Dark because the system says so. The same values as the block above; it is
     skipped when the operator stored a choice, and never when the choice is dark. */
  @media (prefers-color-scheme: dark) {
    html:not([data-theme="light"]) {
      color-scheme: dark;
      --bg:#0e1116; --surface:#151a21; --ink:#dfe3e9; --muted:#8b93a1; --line:#252c36; --field:#11161c;
      --accent-off:#1f252d; --focus:#5fbfa0;
      --ok-text:#5fbf9a; --warn-text:#e0b862; --bad-text:#f0907d;
    }
  }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.5 var(--sans); }
  :focus-visible { outline:2px solid var(--focus); outline-offset:2px; border-radius:4px; }
  .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden;
             clip:rect(0 0 0 0); white-space:nowrap; border:0; }
  .app { display:grid; grid-template-columns:224px 1fr; min-height:100vh; }

  /* The rail is furniture of the viewport, not of the page: it sticks beside
     the scrolling work column at exactly one screen tall, so a long work
     column can never stretch it into a giant half-empty sidebar. Only Corridas
     scrolls, and only inside itself, so Sesión, Errores and the footer stay
     visible without ever scrolling the rail. On narrow screens the media query
     below resets the stickiness: there the rail stacks on top and flows with
     the page, exactly as before. */
  .rail { position:sticky; top:0; height:100vh; overflow:hidden;
          background:var(--rail); color:var(--rail-ink); padding:16px 14px; display:flex; flex-direction:column; gap:18px; font-size:13px; }
  /* The brand and the theme toggle share one discreet line. */
  .rail-head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; }
  .rail .brand { font-weight:650; font-size:14px; letter-spacing:-.01em; }
  .rail h2 { font-size:10px; text-transform:uppercase; letter-spacing:.11em; color:var(--rail-muted); margin:0 0 6px; font-weight:600; }
  .state { display:flex; gap:7px; align-items:flex-start; line-height:1.35; }
  .state + .state { margin-top:6px; }
  .b { width:7px; height:7px; border-radius:50%; background:var(--rail-muted); flex:none; margin-top:6px; }
  .b.ok { background:var(--ok); } .b.warn { background:var(--warn); } .b.bad { background:var(--bad); }
  .rail .meta { color:var(--rail-muted); font-size:11.5px; display:block; margin-top:1px; }
  .rail .rail-line { color:var(--rail-muted); font-size:11.5px; margin:8px 0 0; }
  .rail .inline-status { color:var(--rail-muted); font-size:11.5px; }
  /* The agent's Configuración block: one select holding the duplicate window,
     in the rail's own palette — the work column's light field is unreadable on
     the dark surface. The note and the save status are the same quiet lines as
     the rest of the rail. */
  .rail .field-label { color:var(--rail-muted); font-size:11.5px; }
  .rail select { background:var(--rail-hover); color:var(--rail-ink); border-color:var(--rail-edge);
                 font-size:12.5px; padding:6px 8px; }
  .rail select:hover { border-color:var(--rail-ink); }
  .rail footer { margin-top:auto; font-size:11px; color:var(--rail-muted); display:flex; justify-content:space-between; gap:8px; }
  /* The version popover: the operator taps the version in the footer and reads
     what each recent version shipped. CSS only — a hidden checkbox toggled by
     the label, shown on :checked and on keyboard focus, never a dialog and
     never a line of script. The colours are the rail's own tokens, so the
     measured contrast pairs hold in both themes. */
  .ver { position:relative; }
  .ver-toggle { position:absolute; width:1px; height:1px; padding:0; margin:0; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
  .ver-label { cursor:pointer; }
  .ver-label:hover { color:var(--rail-ink); }
  .ver-toggle:focus-visible + .ver-label { outline:2px solid var(--rail-focus); outline-offset:2px; border-radius:4px; }
  .ver-popover { display:none; position:absolute; right:0; bottom:calc(100% + 8px); width:240px; padding:10px 12px;
                 background:var(--rail-hover); border:1px solid var(--rail-edge); border-radius:8px;
                 color:var(--rail-ink); font-size:11.5px; line-height:1.45; z-index:10; }
  .ver-toggle:checked ~ .ver-popover, .ver-toggle:focus-visible ~ .ver-popover { display:block; }
  .ver-entry { display:block; }
  .ver-entry + .ver-entry { margin-top:6px; }
  .ver-entry strong { font-weight:650; }
  /* Small and quiet: one line in the corner, not a control that competes. */
  .rail button.rail-toggle { width:auto; align-self:center; margin-top:0; padding:2px 6px; font-size:10.5px;
                             border-color:transparent; color:var(--rail-muted); font-weight:500; }
  .rail button.rail-toggle:hover { color:var(--rail-ink); }
  /* Corridas moved to the workers panel on the right: the rail keeps Sesión,
     Errores and the footer, still fixed to the viewport at one screen tall
     with nothing inside it that scrolls. */

  /* The rail's blocks sit on the dark surface: they are not cards, so they get
     no fill, no border, no radius and no shadow. The section rule below belongs
     to the work column only. */
  .rail section { background:none; border:0; border-radius:0; box-shadow:none; padding:0; margin:0; }

  .rail button { width:100%; font:600 12px/1 var(--sans); color:var(--rail-ink); background:transparent;
                 border:1px solid var(--rail-edge); border-radius:6px; padding:8px; cursor:pointer; margin-top:10px; }
  .rail button:hover { background:var(--rail-hover); border-color:var(--rail-ink); }
  .rail button:disabled { color:var(--rail-muted); border-color:var(--rail-line); cursor:not-allowed; }
  .rail button:disabled:hover { background:transparent; border-color:var(--rail-line); }
  .rail :focus-visible { outline-color:var(--rail-focus); }
  /* The renewal button spins until the saved session passes its check (S10):
     one ring drawn from a border, never a second element or a line of script. */
  .rail button.working::after { content:""; display:inline-block; width:9px; height:9px; margin-left:7px;
                                border:1.5px solid currentColor; border-right-color:transparent;
                                border-radius:50%; vertical-align:-1px; animation:rail-spin .8s linear infinite; }
  @keyframes rail-spin { to { transform:rotate(360deg); } }

  /* work */
  .work { padding:36px 40px 64px; }
  /* The operator's desk: the message + fields + create column on the left, the
     workers panel (Corridas) on the right. Two columns on wide screens, stacked
     with the left column first on narrow ones. The operator's red sketch (v0.4.0):
     the two columns must top-align — same top edge, the workers panel sitting
     beside the message column, never floating above-right. The placement is
     therefore pinned explicitly: both columns are grid item 1 of row 1
     (align-self:start), so no auto-placement order or column stretching can
     ever offset them again. */
  .desk { max-width:1080px; margin:0 auto; display:grid; grid-template-columns:minmax(0,720px) minmax(240px,1fr);
          gap:32px; align-items:start; }
  .desk > .col { grid-column:1; grid-row:1; align-self:start; min-width:0; }
  .desk > .workers { grid-column:2; grid-row:1; align-self:start; margin:0; min-width:0; }
  .col { min-width:0; }
  h1 { font-size:28px; line-height:1.2; letter-spacing:-.02em; margin:0 0 6px; }
  .sub { color:var(--muted); margin:0 0 26px; }

  .work section { background:var(--surface); border:1px solid var(--line); border-radius:10px; padding:22px; }
  .work section + section { margin-top:18px; }
  .sec-head { display:flex; align-items:baseline; gap:10px; margin-bottom:16px; }
  h2.sec { font-size:11px; text-transform:uppercase; letter-spacing:.1em; color:var(--muted); margin:0; font-weight:600; }
  .badge { font-size:11.5px; color:var(--muted); border:1px solid var(--line); border-radius:99px; padding:2px 8px; }

  .field-label { display:block; font-size:12.5px; color:var(--muted); margin-bottom:5px; }
  textarea, input, select { width:100%; font:14px/1.5 var(--sans); color:var(--ink); background:var(--field);
    border:1px solid var(--line); border-radius:8px; padding:9px 11px; }
  ::placeholder { color:var(--muted); opacity:1; }
  textarea { min-height:132px; font-family:var(--mono); font-size:13px; resize:vertical; }
  .hint { font-size:12.5px; color:var(--muted); margin:7px 0 0; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:14px 18px; }
  .grid .wide { grid-column:1/-1; }
  .group { grid-column:1/-1; font-size:11px; text-transform:uppercase; letter-spacing:.09em; color:var(--muted); font-weight:600; margin:6px 0 -2px; }

  /* The Modalidad segmented control: one decision, two equal options. */
  .segmented { display:flex; gap:10px; flex-wrap:wrap; }
  .segmented label { display:inline-flex; align-items:center; gap:8px; border:1px solid var(--line);
    background:var(--field); border-radius:8px; padding:8px 14px; cursor:pointer; font-size:13.5px; }
  .segmented input { width:auto; margin:0; accent-color:var(--accent); cursor:pointer; }
  .segmented label:hover { border-color:var(--ink); }

  .quote { display:flex; gap:10px; align-items:center; font-size:13.5px; color:var(--ok-text); margin-top:18px; padding-top:16px; border-top:1px solid var(--line); }
  .actions { display:flex; gap:10px; align-items:center; margin-top:18px; flex-wrap:wrap; }
  button.primary, button.ghost { font:600 14px/1 var(--sans); border-radius:8px; padding:11px 18px; cursor:pointer; border:1px solid transparent; }
  button.primary { background:var(--accent); color:var(--accent-ink); }
  button.ghost { background:transparent; color:var(--ink); border-color:var(--line); }
  /* A disabled control is dimmer, never unreadable: the label keeps its 4.5:1
     instead of being faded with an opacity on the whole button. */
  button.primary:disabled { background:var(--accent-off); color:var(--muted); border-color:var(--accent-off); cursor:not-allowed; }
  button.ghost:disabled { background:transparent; color:var(--muted); border-color:var(--line); cursor:not-allowed; }
  .note { font-size:12.5px; color:var(--muted); }

  ul.issues { margin:6px 0 0; padding-left:1.1rem; font-size:13.5px; }
  ul.issues li { margin:2px 0; overflow-wrap:anywhere; }
  /* The analyze rejection and its warnings are prose fed by the parser: same
     containment rule, so no reason line can leave the frame either. */
  #rejection, #warnings { min-width:0; overflow-wrap:anywhere; }
  /* Text colours are the ones that clear 4.5:1 on their own surface; the dot
     palette above stays for the dots, which always carry a word next to them. */
  .bad { color:var(--bad-text); } .ok { color:var(--ok-text); } .warn { color:var(--warn-text); }
  .rail .bad { color:var(--rail-bad); } .rail .ok { color:var(--rail-ok); } .rail .warn { color:var(--rail-warn); }
  .mono { font-family:var(--mono); font-size:12px; word-break:break-all; }
  .field-note { font-size:11.5px; color:var(--warn-text); margin:4px 0 0; }
  /* The renewal viewer: the server's browser screen, a picture the operator
     clicks. A pointer, no text selection, and it never grows past the column. */
  .screen { display:block; width:100%; height:auto; margin:0 0 14px; border:1px solid var(--line);
            border-radius:8px; background:var(--field); cursor:pointer; user-select:none; }
  .field-wrap { display:block; }
  .inline-status { min-height:1.2rem; font-size:13px; color:var(--muted); margin:12px 0 0; }
  .inline-result { margin-top:16px; padding-top:14px; border-top:1px solid var(--line); font-size:13.5px;
                   min-width:0; overflow-wrap:anywhere; }
  .inline-result:empty { margin:0; padding:0; border:0; }
  .inline-result p { margin:4px 0; }
  .result-id { font-size:19px; font-weight:650; letter-spacing:-.01em; margin:0 0 6px; }

  /* Every run outcome — success, estimate or error — is one contained card.
     overflow-wrap:anywhere keeps run-record paths and long technical lines
     inside the column (the operator's complaint: "todo salido del encuadre"),
     and the details body scrolls internally so even a big raw reason can never
     push the layout wider than the page. */
  .result-card { border:1px solid var(--line); border-radius:8px; padding:14px 16px; margin-top:6px;
                 min-width:0; overflow-wrap:anywhere; }
  .result-card.is-bad { border-color:var(--bad); }
  .error-heading { font-size:15px; font-weight:650; margin:0 0 6px; }
  .error-action { margin:0; }
  .error-details { margin-top:10px; }
  .error-details summary { cursor:pointer; font-size:12.5px; color:var(--muted); }
  .error-detail-body { margin-top:8px; padding:10px; border:1px solid var(--line); border-radius:6px;
                       background:var(--field); max-height:220px; overflow-y:auto; overflow-wrap:anywhere; }
  .error-detail-body p { margin:3px 0; }
  .progress-title { font-weight:650; margin:0 0 2px; }
  .progress-note { font-size:12px; color:var(--muted); margin:0 0 8px; }
  .progress-steps { list-style:none; margin:0; padding:0; font-size:13.5px; }
  .progress-steps li { padding:3px 0; }
  .progress-steps li.done { color:var(--ok-text); }
  .progress-steps li.current { font-weight:600; }
  .progress-steps li.pending { color:var(--muted); }
  .progress-percent { font-variant-numeric:tabular-nums; margin:10px 0 0; }
  .result-duration { font-variant-numeric:tabular-nums; }

  /* The workers panel: the queue entries, each one a small card with its id,
     state, start time and duration. The list scrolls inside itself — the same
     honest cap the rail's Corridas block had, now painted from the work
     column's own palette. */
  .workers { min-width:0; }
  .workers-list { list-style:none; margin:14px 0 0; padding:0; max-height:70vh; overflow-y:auto;
                  scrollbar-width:thin; scrollbar-color:var(--line) transparent; }
  .workers-list::-webkit-scrollbar { width:8px; }
  .workers-list::-webkit-scrollbar-track { background:transparent; }
  .workers-list::-webkit-scrollbar-thumb { background:var(--line); border-radius:99px; }
  .workers-list li { padding:8px 0; border-bottom:1px solid var(--line); font-size:13px; line-height:1.35;
                     font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
  .workers-list li:last-child { border-bottom:0; }
  .workers-list .meta { color:var(--muted); font-size:11.5px; }
  /* The entry being created is the first worker card, with its step checklist
     and its approximate percentage; a waiting entry carries the same card
     styling, so the stack reads as a queue. */
  .worker.in-flight, .worker.waiting { border:1px solid var(--line); background:var(--field); border-radius:8px;
                      padding:10px 12px; margin:0 0 4px; }
  .worker-line { display:block; }
  .worker-progress { display:block; font-size:12px; color:var(--muted); margin-top:4px;
                     font-variant-numeric:tabular-nums; }
  .worker .progress-steps { margin-top:6px; }
  /* The Resolver control of an open run. It lives inside the row, as a native
     button whose label is its value, so the one-line summary stays the row's
     text. The inline form is part of the page: no dialog, no overlay. */
  .workers-list li[data-resolved="true"] .worker-line::after {
    content:" · resuelta"; color:var(--muted); font-size:11.5px; }
  .workers-list .row-actions { display:flex; gap:6px; margin-top:6px; flex-wrap:wrap; }
  .workers-list input.resolver-toggle, .workers-list input.resolver-choice {
    width:auto; font:600 12px/1 var(--sans); border-radius:6px; padding:6px 9px; cursor:pointer; }
  .workers-list input.resolver-toggle { background:transparent; color:var(--ink); border:1px solid var(--line); }
  .workers-list input.resolver-toggle:hover { border-color:var(--ink); }
  .workers-list input.resolver-choice { background:var(--accent); color:var(--accent-ink); border:1px solid transparent; }
  .workers-list .resolver-form { margin-top:6px; }
  .workers-list .resolver-form .resolver-actions { display:flex; gap:6px; flex-wrap:wrap; }
  .workers-list .resolver-form input.resolver-shipment {
    width:100%; margin-top:6px; font-size:12.5px; padding:6px 8px; }
  .workers-list .resolver-form .inline-status { margin:6px 0 0; font-size:12px; }
  .workers-list .runs-separator { color:var(--muted); font-size:10.5px; text-transform:uppercase;
                                  letter-spacing:.09em; font-weight:600; }

  /* Narrow screens: the rail stacks on top of the work column and flows with
     the page again — sticky, viewport height and overflow clipping are wide
     -screen behaviour only — and the desk stacks too: left column first, then
     the workers panel. */
  @media (max-width:860px){ .app { grid-template-columns:1fr; }
    .rail { position:static; top:auto; height:auto; overflow:visible; flex-direction:row; flex-wrap:wrap; gap:14px; }
    .rail footer { margin:0; } .work { padding:22px 18px 40px; } .grid { grid-template-columns:1fr; }
    .desk { grid-template-columns:1fr; gap:24px; } .workers-list { max-height:40vh; } }
  @media (prefers-reduced-motion:reduce){ * { transition:none !important; animation:none !important; } }
</style>
</head>
<body>
<div class="app">

  <aside class="rail" aria-label="Estado del agente">
    <div class="rail-head">
      <span class="brand">MDL Logistics</span>
      <button type="button" id="theme-toggle" class="rail-toggle" aria-pressed="false">Tema: sistema</button>
    </div>

    <section aria-labelledby="rail-session-heading">
      <h2 id="rail-session-heading">Sesión</h2>
      <div class="state" id="rail-session-state">
        <span class="b" aria-hidden="true"></span>
        <span id="rail-session-text">Leyendo el estado…</span>
      </div>
      <p class="rail-line" id="rail-expiry"></p>
      <button type="button" id="session-check-run">Verificar ahora</button>
      <p class="inline-status" id="session-check-status" role="status" aria-live="polite"></p>
    </section>

    <section aria-labelledby="rail-settings-heading">
      <h2 id="rail-settings-heading">Configuración</h2>
      <label class="field-wrap" for="duplicate-window">
        <span class="field-label">Ventana de duplicados</span>
        <select id="duplicate-window">
          <option value="0">desactivado</option>
          <option value="24">24 horas</option>
          <option value="48">48 horas</option>
        </select>
      </label>
      <p class="rail-line" id="duplicate-window-note">Una corrida que se clickeó y nunca se concilió siempre frena el mensaje, diga lo que diga esta opción.</p>
      <p class="inline-status" id="duplicate-window-status" role="status" aria-live="polite"></p>
      <button type="button" id="session-renew-button">Actualizar token</button>
      <p class="rail-line" id="session-renew-note">Abre el navegador de la tienda acá al lado, para que pongas tu contraseña y tu código: se cierra solo cuando la sesión quedó guardada y verificada, y no hace falta ningún comando.</p>
      <p class="inline-status" id="session-renew-status" role="status" aria-live="polite"></p>
    </section>

    <section aria-labelledby="rail-errors-heading">
      <h2 id="rail-errors-heading">Errores</h2>
      <div class="state" id="rail-errors-state">
        <span class="b" aria-hidden="true"></span>
        <span id="rail-errors-text">Leyendo los informes…</span>
      </div>
      <div id="rail-errors-detail"></div>
      <div id="rail-warnings"></div>
    </section>

    <footer><span id="rail-open">leyendo intentos…</span><span class="ver">\
      <input type="checkbox" id="ver-changelog" class="ver-toggle" aria-label="Qué cambió en cada versión">\
      <label for="ver-changelog" class="ver-label">v${APP_VERSION}</label>\
      <span class="ver-popover" role="note" aria-label="Qué cambió en cada versión">\
        ${CHANGELOG.map(
          (entry) => `<span class="ver-entry"><strong>v${entry.version}</strong> — ${entry.note}</span>`,
        ).join('\n        ')}\
      </span>\
    </span></footer>
    <button type="button" id="logout">Cerrar sesión</button>
  </aside>

  <main class="work">
    <div class="desk">
      <div class="col">
        <h1>Enviar un pedido</h1>
        <p class="sub">Pegá el mensaje, revisá los datos, creá el envío. La etiqueta queda impaga.</p>

        <section aria-labelledby="sec-session-renew" id="session-renew" hidden>
          <div class="sec-head"><h2 class="sec" id="sec-session-renew">Actualizar token</h2><span class="badge" id="session-renew-state"></span></div>
          <div id="session-renew-live">
            <p class="hint">Esa es la pantalla del navegador del servidor, donde la tienda te pide la contraseña. Cada clic en la imagen llega ahí; el código va en el campo de abajo y se manda con enter.</p>
            <img id="session-renew-screen" class="screen" alt="Pantalla del navegador de sesión de la tienda" width="640" height="400">
            <label class="field-wrap" for="session-renew-code">
              <span class="field-label">Código de verificación</span>
              <input id="session-renew-code" type="text" autocomplete="one-time-code" spellcheck="false" inputmode="numeric">
            </label>
            <div class="actions">
              <button class="primary" type="button" id="session-renew-code-send">Enviar código</button>
              <button class="ghost" type="button" id="session-renew-cancel">cancelar</button>
            </div>
          </div>
          <p class="inline-status" id="session-renew-message" role="status" aria-live="polite"></p>
        </section>

        <section aria-labelledby="sec-mensaje">
          <div class="sec-head"><h2 class="sec" id="sec-mensaje">Mensaje</h2><span class="badge" id="message-badge">sin datos</span></div>
          <label class="field-wrap" for="message">
            <span class="field-label">Mensaje estructurado</span>
            <textarea id="message" spellcheck="false" autocomplete="off" placeholder="MDL - Datos de envío&#10;&#10;Destino&#10;Código postal: 1424&#10;Provincia: ..."></textarea>
          </label>
          <p class="hint">Los asteriscos se descartan solos. Si falta un dato, se rechaza y te dice cuál.</p>
          <p class="inline-status" id="analyze-status" role="status" aria-live="polite"></p>
          <div class="actions">
            <button class="primary" type="button" id="analyze">Analizar</button>
          </div>
        </section>

        <section aria-labelledby="sec-datos">
          <div class="sec-head"><h2 class="sec" id="sec-datos">Datos del envío</h2><span class="badge" id="data-badge">sin analizar</span></div>
          <p class="hint" id="data-empty">Pegá el mensaje y tocá Analizar: acá aparecen los datos que se van a escribir en el panel, todos editables.</p>
          <div id="rejection"></div>
          <div id="warnings"></div>
          <div class="grid" id="shipment-form"></div>

          <div class="quote">
            <span class="b ok" aria-hidden="true"></span>
            <span id="quote-text">${CARRIER_NAME} · el costo y el plazo se leen del panel en el resumen</span>
          </div>

          <div class="actions">
            <button class="primary" type="button" id="create" disabled>Crear envío</button>
            <span class="note">Crear no cobra. La etiqueta se paga aparte.</span>
          </div>
          <p class="hint" id="single-flight-note">Los envíos se crean de a uno (un solo navegador): podés encolar varios seguidos y el agente los crea solo, en orden.</p>

          <p class="inline-status" id="run-status" role="status" aria-live="polite"></p>
          <div class="inline-result" id="result" aria-live="polite"></div>
        </section>
      </div>

      <aside class="workers" aria-label="Corridas recientes">
        <section aria-labelledby="workers-heading">
          <div class="sec-head"><h2 class="sec" id="workers-heading">Corridas</h2></div>
          <ul class="workers-list" id="workers-list">
            <li><span class="meta">leyendo los registros…</span></li>
          </ul>
        </section>
      </aside>
    </div>
  </main>
</div>

<script src="/app.js"></script>
</body>
</html>
`;
