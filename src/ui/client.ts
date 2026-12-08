/**
 * The page's script: a handful of `fetch` calls and DOM rendering. No framework,
 * no bundler, no dependency — served verbatim by `server.ts` as `/app.js`.
 *
 * Deliberate boundaries:
 *
 * - **No native dialog.** `alert`, `confirm` and `prompt` are not used anywhere:
 *   every message, warning, rejection, 409 and success is rendered in the page
 *   itself, in `#analyze-status`, `#run-status`, `#result` or the rail. The
 *   operator asked for that, and a test asserts it.
 * - **No creation ceremony.** The script posts the message, the values on screen
 *   and the mode — always `create`: it is the only run path in the UI (the
 *   `Probar en seco` button is gone; the executor's dry run stays a dev-tool
 *   capability). It never computes or echoes an approval hash and there is no
 *   token input to fill: creating a shipment costs nothing (R10 as amended).
 * - **The queue answers at once.** `Crear envío` posts the approved submission
 *   and the server answers `enqueued` immediately (`POST /api/run`, v0.4.0): the
 *   payload is stored server-side, so the form clears the moment the entry is
 *   stacked — nothing to re-paste — and the workers panel shows the new entry as
 *   `en espera`. The server's worker drains the queue one entry at a time with
 *   the existing gates (duplicate message, unresolved prior attempt) run at
 *   execution time; an entry whose gates refuse shows as `rechazada` with its
 *   reason, never retried.
 * - **Honest progress on the worker card.** While a queue entry is `en proceso`
 *   the card carries the journey's step checklist and an approximate percentage
 *   (the same `JOURNEY_STEPS` estimate as before), computed from the entry's own
 *   start instant: the server runs on, the page polls whose turn is done.
 *   While any entry is `en espera` or `en proceso` the page polls
 *   `GET /api/queue` every ~3 s; when the queue empties the interval stops.
 *   Nothing says "creado" before the poll actually reports it.
 * - **Every run has a duration.** The drained journey measures its own
 *   wall-clock duration, the entry persists it, and the panel row and the
 *   post-run card show it (`creada · 19s`, `Duración: 19,4 s`).
 * - **The desk top-aligns.** The workers panel sits beside the message column
 *   at the same top edge: the desk grid pins both columns to row 1, so the
 *   panel never floats above-right (the operator's red sketch, v0.4.0).
 * - **No markup injection.** Every value shown comes from a server response and
 *   is written with `textContent`/`createElement`: pasted data, panel text, file
 *   names and record fields are never interpreted as HTML.
 * - **The rail is read-only** except for its own `Verificar ahora` button, which
 *   is the one control that opens a browser, its `Configuración` select, which
 *   saves the duplicate window through `POST /api/settings`, `Cerrar sesión`,
 *   which posts the logout and returns to the login card, and the theme toggle,
 *   which is the one control that writes anything locally (the theme key, never a
 *   datum).
 * - **The rail's one active control starts a browser, and that browser is not
 *   the operator's.** `Actualizar token` (S8-S10) starts the server's session
 *   renewal and the panel becomes a viewer for it: the screen route in an
 *   `<img>` refreshed on one interval, clicks forwarded as coordinates of the
 *   image's own size, the 2FA code forwarded as text and cleared before the
 *   request leaves. Every state word comes from the state route — nothing is
 *   inferred here — and `listo` re-reads `/api/console`, so the expiry on screen
 *   is the one the saved file carries. The five route paths are interpolated
 *   from `session-login.ts`: this script cannot name a sixth one.
 * - **An expired session is not an error dialog.** A `401` from any call sends the
 *   browser to `/login`: the operator sees the card, not a JSON reason in the rail.
 * - **Progress is an honest estimate.** The run POST answers only at the end, so
 *   the in-flight card advances its step checklist on a timer over the known
 *   journey (`JOURNEY_STEPS`, injected from `./progress`), labels the percentage
 *   `aproximado`/`estimado`, never shows the last step as done, and snaps to the
 *   response's real outcome when it arrives. Nothing says "creado" before the
 *   response says so.
 * - **Errors come in tiers.** One human heading, one actionable sentence, and
 *   the raw internals (run-record paths, the executor's reason) collapsed inside
 *   a `<details>` that wraps and scrolls inside its card. The hand-edit JSON
 *   recipe for resolving a record never reaches the screen — the record's file
 *   path does, and the recipe itself stays in docs/ops.
 */
import { JOURNEY_STEPS } from './progress';
import {
  SESSION_LOGIN_CANCEL_PATH,
  SESSION_LOGIN_INPUT_PATH,
  SESSION_LOGIN_SCREEN_PATH,
  SESSION_LOGIN_START_PATH,
  SESSION_LOGIN_STATE_PATH,
} from './session-login';

/** The one human-resolution route. `server.ts` imports this same constant. */
export const RESOLVE_RUN_PATH = '/api/runs/resolve';

export const CLIENT_JS = `(function (document, fetch, localStorage, matchMedia, setTimer, clearTimer) {
  'use strict';

  var THEME_KEY = 'mdl-theme';

  // The fixed journey steps, injected from src/ui/progress.ts: one source of
  // truth for the estimate the progress card shows while the run POST is in
  // flight.
  var JOURNEY_STEPS = ${JSON.stringify(JOURNEY_STEPS)};

  // The one route the resolution control posts to, injected from the server's
  // own route constant so the page cannot grow a second path.
  var RESOLVE_URL = ${JSON.stringify(RESOLVE_RUN_PATH)};

  var state = {
    message: '',
    analyzed: false,
    modalidad: null,
    fieldsByModalidad: null,
    provinces: [],
    busy: false,
    consoleBusy: false,
    // True when the operator analyzed a NEW message while a POST was in flight:
    // that preview is the next stacking, and the enqueued reset must not wipe it.
    preparedNext: false,
    // The entry the operator stacked last: the page announces its outcome on
    // screen the moment a poll reports it finished.
    lastQueuedId: null,
    announcedLast: true,
    // The latest /api/queue snapshot: the workers panel's data since v0.4.0.
    queue: [],
    queueFetchBusy: false,
    // The last console snapshot, so the panel can keep showing the legacy rows
    // before anything was ever stacked.
    lastConsole: null,
    // The duplicate window in force, as the last console read reported it. The
    // select shows this and goes back to it when a save is refused.
    duplicateWindowHours: null
  };

  function byId(id) { return document.getElementById(id); }

  function show(id, visible) { byId(id).hidden = !visible; }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setText(id, text) { byId(id).textContent = text; }

  function setStatus(id, text, className) {
    var node = byId(id);
    node.className = 'inline-status' + (className ? ' ' + className : '');
    node.textContent = text;
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      if (!response.ok) {
        // The session expired or the cookie is gone: there is nothing to show in
        // the page, so go back to the card that can establish a new one.
        if (response.status === 401) document.location.assign('/login');
        return response.text().then(function (text) {
          // A 409 while another run holds the browser lock carries an actionable
          // sentence in "reason"; show that instead of the raw JSON.
          var detail = text;
          try {
            var parsed = JSON.parse(text);
            if (parsed && typeof parsed.reason === 'string' && parsed.reason !== '') detail = parsed.reason;
          } catch (ignored) {}
          var error = new Error(detail);
          error.status = response.status;
          throw error;
        });
      }
      return response.json();
    });
  }

  function issueList(items) {
    var list = make('ul', 'issues');
    items.forEach(function (item) {
      if (item === '') return;
      list.appendChild(make('li', null, item));
    });
    return list;
  }

  function textOr(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback || '(no registrado)';
    return String(value);
  }

  function pad2(value) { return value < 10 ? '0' + value : String(value); }

  /**
   * A run duration as the created card prints it: seconds with one decimal and
   * a comma, "Duración: 19,4 s". null when the response carried no usable
   * duration — the line is then omitted, never invented.
   */
  function durationText(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return null;
    return 'Duración: ' + (ms / 1000).toFixed(1).replace('.', ',') + ' s';
  }

  /**
   * The same duration as a workers-panel row prints it: rounded seconds
   * ("19s"), or minutes and seconds once it passes a minute ("2m 05s").
   */
  function durationShort(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return null;
    var seconds = Math.round(ms / 1000);
    if (seconds < 60) return seconds + 's';
    return Math.floor(seconds / 60) + 'm ' + pad2(seconds % 60) + 's';
  }

  /** A wall-clock label for an ISO timestamp; the raw value when it is not one. */
  function timeOf(iso) {
    if (iso === null || iso === undefined || iso === '') return '(sin fecha)';
    var parsed = new Date(String(iso));
    if (isNaN(parsed.getTime())) return String(iso);
    return pad2(parsed.getHours()) + ':' + pad2(parsed.getMinutes());
  }

  /**
   * A short "since when": the clock for a same-day timestamp, and a relative
   * count for anything older ("hace 3 h", "hace 2 d"). Nothing longer, because
   * the rail is read in a glance.
   */
  function sinceWhen(iso) {
    if (iso === null || iso === undefined || iso === '') return null;
    var then = Date.parse(String(iso));
    if (isNaN(then)) return null;

    var now = new Date();
    var when = new Date(then);
    var sameDay = when.getFullYear() === now.getFullYear() &&
      when.getMonth() === now.getMonth() && when.getDate() === now.getDate();
    var minutes = Math.round((now.getTime() - then) / 60000);

    if (minutes < 60) return 'hace ' + (minutes < 1 ? 1 : minutes) + ' min';
    if (sameDay) return timeOf(iso);
    var hours = Math.round(minutes / 60);
    if (hours < 24) return 'hace ' + hours + ' h';
    return 'hace ' + Math.round(hours / 24) + ' d';
  }

  // ------------------------------------------------------------ the message

  /**
   * How many "label: value" pairs the operator just pasted. It is a counter, not
   * a parser: the server decides whether the message is usable, this only fills
   * the badge next to the heading.
   */
  function countPastedFields(text) {
    var count = 0;
    text.split(String.fromCharCode(10)).forEach(function (line) {
      var trimmed = line.split('*').join('').trim();
      if (trimmed === '') return;
      var colon = trimmed.indexOf(':');
      if (colon <= 0) return;
      if (trimmed.slice(colon + 1).trim() === '') return;
      count += 1;
    });
    return count;
  }

  function updateMessageBadge() {
    var count = countPastedFields(byId('message').value);
    setText('message-badge', count === 0 ? 'sin datos' : count === 1 ? '1 campo' : count + ' campos');
  }

  // --------------------------------------------------------------- the form

  function fieldLabel(field) {
    var suffix = [];
    if (field.unit) suffix.push(field.unit);
    if (!field.required) suffix.push('opcional');
    return suffix.length === 0 ? field.label : field.label + ' (' + suffix.join(', ') + ')';
  }

  function controlFor(field) {
    var control;
    if (field.kind === 'modalidad') {
      // The segmented control: two radios, one per modality. Switching one
      // re-derives the visible field set (see switchModalidad).
      control = document.createElement('span');
      control.className = 'segmented';
      ['domicilio', 'sucursal'].forEach(function (option) {
        var optionLabel = document.createElement('label');
        var input = document.createElement('input');
        input.type = 'radio';
        input.name = 'modalidad';
        input.value = option;
        input.checked = field.value === option;
        input.setAttribute('data-key', 'modalidad');
        input.addEventListener('change', function () { switchModalidad(option); });
        optionLabel.appendChild(input);
        optionLabel.appendChild(make('span', null, option));
        control.appendChild(optionLabel);
      });
    } else if (field.kind === 'province') {
      control = document.createElement('select');
      var blank = document.createElement('option');
      blank.value = '';
      blank.textContent = 'Seleccioná una provincia';
      control.appendChild(blank);
      state.provinces.forEach(function (option) {
        var node = document.createElement('option');
        node.value = option.name;
        node.textContent = option.name + ' (' + option.code + ')';
        control.appendChild(node);
      });
      control.value = field.value;
    } else {
      control = document.createElement('input');
      control.type = 'text';
      control.autocomplete = 'off';
      if (field.kind === 'measure') control.setAttribute('inputmode', 'decimal');
      control.value = field.value;
    }
    if (field.kind !== 'modalidad') {
      // The radio pair carries its own data-key and per-option labels; a single
      // id here would be duplicated across the two inputs.
      control.id = 'field-' + field.key;
      control.setAttribute('data-key', field.key);
    }
    return control;
  }

  function renderFields(fields) {
    var grid = byId('shipment-form');
    clear(grid);

    var currentGroup = null;
    fields.forEach(function (field) {
      if (field.group !== currentGroup) {
        currentGroup = field.group;
        grid.appendChild(make('div', 'group', field.groupLabel));
      }

      var wrap = make('div', field.wide ? 'wide' : null);
      var label = document.createElement('label');
      label.className = 'field-wrap';
      label.setAttribute('for', 'field-' + field.key);
      label.appendChild(make('span', 'field-label', fieldLabel(field)));

      var control = controlFor(field);
      label.appendChild(control);

      // The panel field and the unit hint are useful but noisy: they stay
      // available to a screen reader and out of the artboard's visual rhythm.
      if (field.help) {
        var help = make('span', 'sr-only', field.help + ' (campo del panel: ' + field.panelField + ')');
        help.id = 'help-' + field.key;
        label.appendChild(help);
        control.setAttribute('aria-describedby', help.id);
      } else {
        control.setAttribute('title', 'campo del panel: ' + field.panelField);
      }

      wrap.appendChild(label);

      (field.derived || []).forEach(function (derivation) {
        wrap.appendChild(make('p', 'field-note', 'derivado: ' + derivation.note));
      });

      grid.appendChild(wrap);
    });
  }

  /**
   * Re-derives the visible field set when the operator switches the Modalidad
   * control: domicilio shows the address group, sucursal shows Sucursal + CP
   * and hides it. Values the operator already has on screen for shared keys
   * (postal code, recipient, package) carry over; mode-specific keys take the
   * target list's own prefill — the sucursal field stays empty (nothing is
   * invented), and each modality keeps its own declared-value policy.
   */
  var SHARED_FIELD_KEYS = ['zipCode', 'name', 'lastName', 'height', 'width', 'depth', 'weight'];

  function switchModalidad(next) {
    if (!state.fieldsByModalidad || (next !== 'domicilio' && next !== 'sucursal')) return;
    if (next === state.modalidad) return;
    var current = collect();
    state.modalidad = next;
    renderFields(state.fieldsByModalidad[next].map(function (field) {
      if (SHARED_FIELD_KEYS.indexOf(field.key) !== -1 && typeof current[field.key] === 'string') {
        field.value = current[field.key];
      }
      return field;
    }));
  }

  function collect() {
    var values = {};
    var nodes = byId('shipment-form').querySelectorAll('[data-key]');
    for (var index = 0; index < nodes.length; index += 1) {
      // The Modalidad control is a radio pair: only the checked one counts.
      if (nodes[index].type === 'radio' && !nodes[index].checked) continue;
      values[nodes[index].getAttribute('data-key')] = nodes[index].value;
    }
    return values;
  }

  function syncButtons() {
    var ready = state.analyzed && !state.busy;
    byId('create').disabled = !ready;
    // Analizar never locks: parsing is pure and never touches the executor's
    // browser lock, so the operator prepares the next message during a run.
    byId('analyze').disabled = false;
  }

  // -------------------------------------------------- the queue: poll + cards

  var PROGRESS_TICK_MS = 2000;
  var QUEUE_POLL_MS = 3000;
  var queuePollTimer = null;
  var progressTimer = null;

  function stepsFor(modality) {
    return JOURNEY_STEPS[modality === 'sucursal' ? 'sucursal' : 'domicilio'];
  }

  /** Completed steps to a percentage, capped below 100: only a poll can say "done". */
  function approximatePercent(completed, total) {
    if (total <= 0) return 0;
    var capped = Math.max(0, Math.min(completed, total - 1));
    return Math.round((capped / total) * 100);
  }

  function terminalState(word) {
    return word !== 'en-espera' && word !== 'en-proceso';
  }

  /**
   * Completed steps of an 'en proceso' entry, from its own start instant: one
   * step per tick over the known journey — the same estimate the in-flight card
   * used, now computed instead of ticked, so it survives reloads.
   */
  function completedStepsOf(entry) {
    var started = Date.parse(String(entry.startedAt === null || entry.startedAt === undefined || entry.startedAt === '' ? '' : entry.startedAt));
    if (isNaN(started)) return 0;
    var elapsed = Date.now() - started;
    if (!isFinite(elapsed) || elapsed < 0) return 0;
    return Math.floor(elapsed / PROGRESS_TICK_MS);
  }

  /**
    * Two timers, honestly armed from the snapshot itself: the poll refreshes
    * the queue while any entry is 'en espera' or 'en proceso' (~3 s), and the
    * progress card of an 'en proceso' entry advances roughly every 2 s. Both
    * stop the moment the queue has nothing left in them — otherwise the panel
    * renders once per poll and stays still.
    */
  function scheduleQueueTimers() {
    var waiting = state.queue.some(function (entry) {
      return entry.state === 'en-espera' || entry.state === 'en-proceso';
    });
    if (waiting && queuePollTimer === null) queuePollTimer = setTimer(pollQueue, QUEUE_POLL_MS);
    if (!waiting && queuePollTimer !== null) {
      clearTimer(queuePollTimer);
      queuePollTimer = null;
    }

    var running = state.queue.some(function (entry) { return entry.state === 'en-proceso'; });
    if (running && progressTimer === null) {
      progressTimer = setTimer(function () { renderWorkersFromState(); }, PROGRESS_TICK_MS);
    }
    if (!running && progressTimer !== null) {
      clearTimer(progressTimer);
      progressTimer = null;
    }
  }

  // ------------------------------------------------------------ the error card

  function pushUnique(lines, text) {
    if (text !== '' && lines.indexOf(text) === -1) lines.push(text);
  }

  /**
   * The technical lines for the collapsed details: everything is demoted there,
   * nothing is dropped — except the hand-edit JSON recipe for resolving a run
   * record, which is an operator trap on screen. The recipe stays in docs/ops;
   * here the record's file path survives so the file can still be found.
   */
  function technicalLines(items) {
    var lines = [];
    (items || []).forEach(function (item) {
      var text = String(item);
      if (text.indexOf('"runId"') !== -1) {
        var recordPath = /run-records\\/[^\\s")]+\\.json/.exec(text);
        if (recordPath) pushUnique(lines, 'registro en disco: ' + recordPath[0]);
        return;
      }
      pushUnique(lines, text);
    });
    return lines;
  }

  function errorDetails(lines) {
    var details = document.createElement('details');
    details.className = 'error-details';
    var summary = document.createElement('summary');
    summary.textContent = 'Detalles técnicos';
    details.appendChild(summary);
    var body = make('div', 'error-detail-body');
    lines.forEach(function (line) {
      body.appendChild(make('p', 'mono', line));
    });
    details.appendChild(body);
    return details;
  }

  /**
   * The readable, contained error: one short human heading, one actionable
   * sentence, and the raw internals collapsed. Everything lives inside the
   * card, so long paths wrap instead of pushing the layout wide.
   */
  function renderErrorCard(parts) {
    var box = byId('result');
    clear(box);
    var card = make('div', 'result-card is-bad');
    card.appendChild(make('p', 'error-heading bad', parts.heading));
    if (parts.sub) card.appendChild(make('p', null, parts.sub));
    card.appendChild(make('p', 'error-action', 'Qué podés hacer: ' + parts.action));
    if (parts.lines.length > 0) card.appendChild(errorDetails(parts.lines));
    if (parts.note) card.appendChild(make('p', 'note', parts.note));
    // The real duration, when the run measured one — the final word on how
    // long the attempt actually took, over whatever the estimate claimed.
    var duration = durationText(parts.durationMs);
    if (duration !== null) card.appendChild(make('p', 'note result-duration', duration));
    box.appendChild(card);
  }

  /** The heading and the one action sentence, derived from the gate's refusal. */
  function refusalCopy(reason) {
    if (String(reason).indexOf('already created a shipment') !== -1) {
      return {
        heading: 'Este mensaje ya creó un envío.',
        action: 'Si de verdad necesitás otro envío, cambiá el mensaje para que sea un pedido distinto.',
      };
    }
    return {
      heading: 'Este mensaje ya tiene una corrida sin resolver.',
      action: 'Revisá el panel y, si el envío no existe, marcá la corrida como resuelta.',
    };
  }

  /** An HTTP-level failure (the run POST itself failed): the same tiers, honestly worded. */
  function renderRunFailure(error) {
    var reason = error && error.message ? error.message : String(error);
    if (error && error.status === 409 && String(reason).indexOf('cola') !== -1) {
      renderErrorCard({
        heading: 'La cola de envíos está llena.',
        sub: 'Nada se perdió: este envío no llegó a encolarse.',
        action: 'Esperá a que se liberen lugares — los que cargaste se crean solos, de a uno — y volvé a crear este envío.',
        lines: [reason],
        note: null,
      });
      setStatus('run-status', 'No se encoló: la cola está llena.', 'bad');
      return;
    }
    renderErrorCard({
      heading: 'No se pudo encolar el envío.',
      sub: null,
      action: 'Podés volver a intentar; si vuelve a fallar, avisá con los detalles de abajo.',
      lines: ['código HTTP: ' + (error && error.status ? error.status : '(desconocido)'), reason],
      note: null,
    });
    setStatus('run-status', 'La corrida no se completó.', 'bad');
  }

  // ------------------------------------------------------------- the actions

  function analyze() {
    var message = byId('message').value;
    if (message.trim() === '') {
      setStatus('analyze-status', 'Pegá el mensaje primero.', 'bad');
      return;
    }

    state.message = message;
    state.analyzed = false;
    syncButtons();
    setStatus('analyze-status', 'Analizando el mensaje…', null);
    // The in-flight progress card is not the preview's to close: analyzing the
    // next message while a run is going leaves it exactly where it was.
    if (!state.busy) clear(byId('result'));
    clear(byId('warnings'));
    clear(byId('rejection'));
    setText('data-badge', 'analizando');

    post('/api/analyze', { message: message }).then(function (data) {
      if (data.status === 'rejected') {
        renderRejection(data);
        setStatus('analyze-status', 'El mensaje fue rechazado: revisá los motivos y corregí el texto.', 'bad');
        return;
      }
      renderParsed(data);
      setStatus('analyze-status', 'Mensaje leído: revisá los datos antes de crear el envío.', 'ok');
    }).catch(function (error) {
      state.analyzed = false;
      syncButtons();
      setText('data-badge', 'sin analizar');
      setStatus('analyze-status', describeError(error), 'bad');
    });
  }

  function describeError(error) {
    var reason = error && error.message ? error.message : String(error);
    if (error && error.status) return 'No se pudo completar (' + error.status + '): ' + reason;
    return 'No se pudo completar: ' + reason;
  }

  function renderRejection(data) {
    state.analyzed = false;
    state.modalidad = null;
    state.fieldsByModalidad = null;
    state.provinces = [];
    syncButtons();
    clear(byId('shipment-form'));
    show('data-empty', true);
    setText('data-badge', 'rechazado');

    var box = byId('rejection');
    clear(box);
    box.appendChild(make('p', 'bad', 'RECHAZADO. El mensaje no se puede usar: el panel no se abrió y no se creó nada.'));

    if (data.missing.length > 0) {
      box.appendChild(make('p', 'bad', 'Faltan datos obligatorios:'));
      box.appendChild(issueList(data.missing.map(function (item) {
        return item.label + ' - ' + item.reason;
      })));
    }

    if (data.invalid.length > 0) {
      box.appendChild(make('p', 'bad', 'Datos inválidos:'));
      box.appendChild(issueList(data.invalid.map(function (item) {
        return item.label + ' (' + (item.value === '' ? 'vacío' : item.value) + ') - ' + item.reason;
      })));
    }

    if (data.unknownLabels.length > 0) {
      box.appendChild(make('p', 'bad', 'Etiquetas que el formato no define:'));
      box.appendChild(issueList(data.unknownLabels.map(function (label) {
        return label + ' - el formato solo acepta las etiquetas conocidas; revisá cómo está escrito el mensaje';
      })));
    }
  }

  function renderParsed(data) {
    state.analyzed = true;
    state.modalidad = data.modalidad;
    state.fieldsByModalidad = data.fieldsByModalidad;
    state.provinces = data.provinces;

    var warnings = byId('warnings');
    clear(warnings);
    if (data.warnings.length > 0) {
      warnings.appendChild(make('p', 'warn', 'Avisos del parser (no bloquean, confirmalos al revisar):'));
      warnings.appendChild(issueList(data.warnings.map(function (warning) { return warning.message; })));
    }

    clear(byId('rejection'));
    renderFields(data.fields);
    show('data-empty', false);
    setText('data-badge', 'editable');
    setText('quote-text', data.carrier + ' · el costo y el plazo se leen del panel en el resumen');
    if (state.busy) {
      // This message was analyzed while another run is in flight: it is the
      // prepared next step of the queue, and the reset below must keep it.
      state.preparedNext = true;
    } else {
      clear(byId('result'));
      setStatus('run-status', '', null);
    }
    syncButtons();
  }

  function run() {
    if (!state.analyzed) {
      setStatus('run-status', 'Analizá el mensaje antes de continuar.', 'warn');
      return;
    }

    state.busy = true;
    state.preparedNext = false;
    syncButtons();
    setStatus('run-status', 'Encolando el envío…', null);

    // v0.4.0: the POST answers 'enqueued' at once — the approved payload is
    // stored server-side, so nothing long waits on the browser here. The queue
    // worker creates the shipment when the entry's turn arrives, and the poll
    // announces its outcome in #result.
    post('/api/run', { message: state.message, form: collect(), mode: 'create' }).then(function (data) {
      if (data.status === 'enqueued') {
        state.lastQueuedId = data.queueId;
        state.announcedLast = false;
        setStatus('run-status',
          'Encolado en el lugar ' + data.position + ': se crea solo cuando le toque. Podés seguir cargando los siguientes.',
          null);
        // The operator asked for exactly this: as soon as the payload is on the
        // server, the form clears — the values live there now, nothing to re-paste.
        if (state.preparedNext) {
          setStatus('analyze-status', 'Envío anterior en cola: el mensaje que analizaste ya está listo para encolar.', null);
        } else {
          resetForNextShipment();
        }
        pollQueue();
        return;
      }
      if (data.status === 'invalid-form') {
        renderInvalidFormCard(data);
        setStatus('run-status', 'El envío no se creó.', 'bad');
        return;
      }
    }).catch(function (error) {
      renderRunFailure(error);
    }).then(function () {
      state.busy = false;
      syncButtons();
    });
  }

  /**
   * The queue step the operator asked for: after a confirmed creation only the
   * inputs reset — message, fields, preview — so the next message can be pasted
   * immediately. The result card is not touched: it keeps showing the created
   * shipment id until the next analyze clears it. A failure or refusal never calls
   * this: the operator fixes the form and retries without re-pasting.
   */
  function resetForNextShipment() {
    state.message = '';
    state.analyzed = false;
    state.modalidad = null;
    state.fieldsByModalidad = null;
    byId('message').value = '';
    updateMessageBadge();
    clear(byId('shipment-form'));
    clear(byId('warnings'));
    clear(byId('rejection'));
    show('data-empty', true);
    setText('data-badge', 'sin analizar');
    setStatus('analyze-status', 'En cola: pegá el siguiente mensaje y tocá Analizar.', null);
    syncButtons();
  }

  /**
   * The enqueue refusal that can still reach the page: the posted values do not
   * build a payload, so nothing was stacked at all.
   */
  function renderInvalidFormCard(data) {
    var box = byId('result');
    clear(box);
    var formCard = make('div', 'result-card is-bad');
    formCard.appendChild(make('p', 'error-heading bad', 'No se encoló nada: revisá estos campos.'));
    formCard.appendChild(issueList(data.errors.map(function (item) { return item.message; })));
    box.appendChild(formCard);
  }

  // ---------------------------------------------------------------- the rail

  /**
   * Every rail state is a dot **plus its own words**, so nothing is conveyed by
   * colour alone: ok / warn / bad only tints the dot.
   */
  function railState(stateId, textId, level, text, meta) {
    var box = byId(stateId);
    var dot = box.querySelector('.b');
    if (dot) dot.className = 'b ' + level;

    var span = byId(textId);
    span.textContent = text;
    if (meta) span.appendChild(make('span', 'meta', meta));
  }

  function renderSessionRail(data) {
    var last = data.session.lastCheck;
    if (last === null) {
      railState('rail-session-state', 'rail-session-text', 'warn', 'Sin chequeos', 'nunca se verificó');
    } else {
      var since = sinceWhen(last.runAt);
      var meta = since === null ? null : 'verificada ' + since;
      if (last.result === 'usable') {
        railState('rail-session-state', 'rail-session-text', 'ok', 'Utilizable', meta);
      } else {
        railState('rail-session-state', 'rail-session-text', 'bad', 'No utilizable', meta);
      }
    }
    renderExpiry(data.session.expiry);
  }

  /**
   * The panel cookie's expiry, as a number of days. The payload carries only
   * the day count; a value that could not be read says so instead of guessing.
   */
  function renderExpiry(expiry) {
    var node = byId('rail-expiry');
    if (!node) return;
    var days = expiry && typeof expiry.daysRemaining === 'number' ? expiry.daysRemaining : null;
    if (days === null) {
      node.className = 'rail-line';
      node.textContent = 'vence: desconocido';
      return;
    }
    node.className = expiry.soon ? 'rail-line warn' : 'rail-line';
    node.textContent = 'vence en ' + days + (days === 1 ? ' día' : ' días');
  }

  /** The one word a run's outcome gets in its single line. */
  function outcomeWord(row) {
    if (row.outcome === 'created') return 'creada';
    if (row.outcome === 'unknown') return 'desconocida';
    if (row.outcome === 'not-created') return 'sin crear';
    return 'sin desenlace';
  }

  /**
   * One queue entry as its worker card. 'en proceso' carries the journey's step
   * checklist and its approximate percentage (computed from the entry's own
   * start instant, labelled 'aproximado'); 'en espera' is a plain waiting card;
   * finished entries are the classic row with the outcome word and duration.
   */
  function entryWord(state) {
    if (state === 'creada') return 'creada';
    if (state === 'sin-crear') return 'sin crear';
    if (state === 'desconocida') return 'desconocida';
    if (state === 'rechazada') return 'rechazada';
    if (state === 'fallida') return 'fallida';
    return 'sin desenlace';
  }

  function renderQueueEntry(entry) {
    var item = document.createElement('li');

    if (entry.state === 'en-proceso') {
      item.className = 'worker in-flight';
      item.appendChild(make('span', 'worker-line', '— · en proceso · ' + timeOf(entry.startedAt)));
      var steps = stepsFor(entry.modality);
      var completed = Math.min(completedStepsOf(entry), steps.length - 1);
      var list = document.createElement('ul');
      list.className = 'progress-steps';
      steps.forEach(function (label, index) {
        if (index < completed) list.appendChild(make('li', 'done', '✓ ' + label));
        else if (index === completed) list.appendChild(make('li', 'current', '⏳ ' + label));
        else list.appendChild(make('li', 'pending', '· ' + label));
      });
      item.appendChild(list);
      // Approximate by nature: the steps last about the same, the clock is a
      // guess, and the wording on screen says so. It never reaches 100: only
      // the poll's real outcome can close the entry.
      item.appendChild(make('span', 'worker-progress',
        'Progreso estimado: ' + approximatePercent(completed, steps.length) + ' % (aproximado)'));
      return item;
    }

    if (entry.state === 'en-espera') {
      item.className = 'worker waiting';
      item.appendChild(make('span', 'worker-line', '— · en espera · desde ' + timeOf(entry.enqueuedAt)));
      return item;
    }

    var when = entry.finishedAt === null || entry.finishedAt === undefined || entry.finishedAt === ''
      ? entry.enqueuedAt
      : entry.finishedAt;
    var line = textOr(entry.shipmentId, '—') + ' · ' + entryWord(entry.state) + ' · ' + timeOf(when);
    var duration = durationShort(entry.durationMs);
    if (duration !== null) line += ' · ' + duration;
    if (
      entry.reason !== null && entry.reason !== undefined && entry.reason !== '' &&
      (entry.state === 'rechazada' || entry.state === 'fallida' || entry.state === 'desconocida' || entry.state === 'sin-crear')
    ) {
      // The operator asked for 'rechazada · motivo': its reason rides on its own
      // line, so the row keeps wrapping inside the column.
      item.className = 'worker ' + entry.state;
      item.appendChild(make('span', 'worker-line', line));
      item.appendChild(make('span', 'meta', entry.reason));
    } else {
      item.textContent = line;
    }
    // The panel's own quote, repeated as it printed it. Nothing is parsed out of
    // it: a rounded or re-derived amount would be a number the panel never said.
    if (typeof entry.quote === 'string' && entry.quote !== '') {
      item.appendChild(make('span', 'meta', 'cotización: ' + entry.quote));
    }
    return item;
  }

  // ------------------------------------------------------- human resolution
  //
  // An unresolved run is the gate's open question. The row carries a Resolver
  // control that opens an inline form — never a native dialog — with the two
  // answers the gate accepts. The typed #EM travels only in the POST body: it is
  // never put in a URL, a title or a log. The result is the console snapshot, so
  // the panel simply re-reads it through the same helper as every other refresh.

  var openResolver = null;

  function closeResolverForm() {
    if (openResolver === null) return;
    openResolver.parent.removeChild(openResolver.node);
    openResolver = null;
  }

  /**
   * A real button whose label is its 'value', not a text node. Keeping the label
   * out of 'textContent' leaves the run line readable as one line by the
   * existing readers and tests; the control stays a native, accessible button.
   */
  function resolverButton(label, className) {
    var button = document.createElement('input');
    button.type = 'button';
    button.value = label;
    button.className = className;
    button.setAttribute('aria-label', label);
    return button;
  }

  function resolverStatus(node, text, level) {
    node.className = 'inline-status' + (level ? ' ' + level : '');
    node.textContent = text;
  }

  function submitResolution(runId, status, shipmentId, statusNode) {
    var body = { runId: runId, status: status };
    if (status === 'created') body.shipmentId = shipmentId;
    resolverStatus(statusNode, 'Guardando…', null);

    post(RESOLVE_URL, body).then(function () {
      closeResolverForm();
      loadConsole(null);
    }).catch(function (error) {
      resolverStatus(statusNode, describeError(error), 'bad');
    });
  }

  function openResolver(runId, row) {
    if (openResolver !== null && openResolver.runId === runId) {
      closeResolverForm();
      return;
    }
    closeResolverForm();

    var form = make('div', 'resolver-form');
    form.setAttribute('data-run-id', runId);

    var shipment = document.createElement('input');
    shipment.type = 'text';
    shipment.className = 'resolver-shipment';
    shipment.setAttribute('aria-label', 'Número de envío #EM');
    shipment.setAttribute('placeholder', '#EM');
    shipment.autocomplete = 'off';
    shipment.hidden = true;

    var status = make('p', 'inline-status');
    status.setAttribute('role', 'status');

    var notCreated = resolverButton('sin crear', 'resolver-choice');
    var created = resolverButton('creado', 'resolver-choice');

    notCreated.addEventListener('click', function () {
      submitResolution(runId, 'not-created', null, status);
    });
    created.addEventListener('click', function () {
      if (shipment.hidden) {
        shipment.hidden = false;
        resolverStatus(status, 'Escribí el #EM del envío que ya existe.', null);
        return;
      }
      var typed = String(shipment.value || '').trim();
      if (typed === '') {
        resolverStatus(status, 'Escribí el #EM del envío.', 'bad');
        return;
      }
      submitResolution(runId, 'created', typed, status);
    });

    var actions = make('div', 'resolver-actions');
    actions.appendChild(notCreated);
    actions.appendChild(created);
    form.appendChild(actions);
    form.appendChild(shipment);
    form.appendChild(status);
    row.appendChild(form);
    openResolver = { runId: runId, node: form, parent: row };
  }

  /**
   * One console run row. The outcome word is already how a resolved row says it
   * ('creada', 'sin crear'); an unresolved one gets the Resolver control and a
   * data mark. The control is a sibling of the line, so the row text stays the
   * same one-line summary the panel has always shown.
   */
  function appendRunRow(list, row) {
    var item = document.createElement('li');
    var line = textOr(row.shipmentId, '—') + ' · ' + outcomeWord(row) + ' · ' + timeOf(row.recordedAt);
    var duration = durationShort(row.durationMs);
    if (duration !== null) line += ' · ' + duration;

    var lineNode = make('span', 'worker-line', line);
    if (row.unresolved) {
      item.setAttribute('data-unresolved', 'true');
    } else {
      item.setAttribute('data-resolved', 'true');
      lineNode.setAttribute('aria-label', line + ' · resuelta');
    }
    item.appendChild(lineNode);

    if (row.unresolved) {
      var toggle = resolverButton('Resolver', 'resolver-toggle');
      toggle.setAttribute('aria-label', 'Resolver la corrida ' + row.runId);
      toggle.addEventListener('click', function () {
        openResolver(row.runId, item);
      });
      var actions = make('div', 'row-actions');
      actions.appendChild(toggle);
      item.appendChild(actions);
    }

    list.appendChild(item);
  }

  function renderWorkers(data) {
    var list = byId('workers-list');
    if (!list) return;
    // An open inline form belongs to the row it was opened from. A poll must not
    // wipe it while the operator is writing the #EM; the submit closes it before
    // the console reloads.
    if (openResolver !== null) {
      scheduleQueueTimers();
      return;
    }
    clear(list);

    var rows = (data && data.runs && data.runs.rows ? data.runs.rows : []);

    // v0.4.0: the queue is the panel's source of truth. The server returns the
    // entries in panel order — 'en proceso' first, then 'en espera' oldest
    // first, then the finished ones newest first.
    if (state.queue.length > 0) {
      state.queue.forEach(function (entry) {
        list.appendChild(renderQueueEntry(entry));
      });
      // The queue lists its own recent entries, but an open run from before it
      // (or one whose entry fell out of the window) is still the gate's open
      // question. Its row stays reachable here so it can be resolved.
      var open = rows.filter(function (row) { return row.unresolved; }).slice(0, 5);
      if (open.length > 0) {
        var heading = make('li', 'runs-separator', 'Corridas sin resolver');
        list.appendChild(heading);
        open.forEach(function (row) { appendRunRow(list, row); });
      }
      scheduleQueueTimers();
      return;
    }

    // Nothing was ever stacked in this deployment yet: the panel keeps showing
    // the run records' own rows, exactly as before the queue existed.
    var recent = rows.slice(0, 5);
    if (recent.length === 0) {
      var empty = document.createElement('li');
      empty.appendChild(make('span', 'meta', 'no hay ningún run registrado todavía'));
      list.appendChild(empty);
      scheduleQueueTimers();
      return;
    }

    recent.forEach(function (row) { appendRunRow(list, row); });
    scheduleQueueTimers();
  }

  /**
   * One queue poll: refresh the snapshot, announce the last stacked entry's
   * outcome in the page itself, re-render the panel and re-arm the timers.
   * While nothing is waiting or running, the poll simply stops being scheduled.
   */
  function pollQueue() {
    if (state.queueFetchBusy) return;
    state.queueFetchBusy = true;
    fetch('/api/queue', { method: 'GET' }).then(function (response) {
      if (response.status === 401) {
        document.location.assign('/login');
        throw new Error('/api/queue respondió 401');
      }
      if (!response.ok) throw new Error('/api/queue respondió ' + response.status);
      return response.json();
    }).then(function (data) {
      state.queue = (data && data.entries) || [];
      announceLastEntry();
      if (!state.consoleBusy) renderWorkers(state.lastConsole);
    }).catch(function () {
      // The panel keeps the last snapshot: the next poll retries, and the
      // timers stay armed until a poll sees the queue empty.
    }).then(function () {
      state.queueFetchBusy = false;
      scheduleQueueTimers();
    });
  }

  /** The last entry the operator stacked, announced on screen when it finishes. */
  function announceLastEntry() {
    if (state.lastQueuedId === null || state.announcedLast) return;
    var entry = null;
    for (var index = 0; index < state.queue.length; index += 1) {
      if (state.queue[index].id === state.lastQueuedId) {
        entry = state.queue[index];
        break;
      }
    }
    if (entry === null || !terminalState(entry.state)) return;
    state.announcedLast = true;
    renderEntryOutcome(entry);
    // The rail's own rows change when an entry finishes: one honest read now.
    loadConsole(null);
  }

  /** The paths the drained run wrote, for the card's collapsed technical block. */
  function entryPaths(entry) {
    return [
      entry.recordPath ? 'registro previo al click: ' + entry.recordPath : '',
      entry.outcomePath ? 'desenlace: ' + entry.outcomePath : '',
      entry.reportPath ? 'informe del ejecutor: ' + entry.reportPath : ''
    ];
  }

  /**
   * The outcome of the operator's own last stacked entry, said out loud in the
   * result area: what the poll reports is what the screen says, nothing more.
   */
  function renderEntryOutcome(entry) {
    var duration = durationText(entry.durationMs);

    if (entry.state === 'creada') {
      var box = byId('result');
      clear(box);
      var card = make('div', 'result-card');
      card.appendChild(make('p', 'result-id ok', 'Envío creado: ' + textOr(entry.shipmentId, '(sin identificador)')));
      card.appendChild(make('p', 'ok',
        'El agente dejó la etiqueta como está: no accionó nada sobre ella. Revisala en el panel cuando quieras imprimirla.'));
      if (duration !== null) card.appendChild(make('p', 'result-duration', duration));
      // The price the panel showed on its summary screen, before the click. It
      // is quoted, never summarized: the operator reads the panel's own line.
      if (typeof entry.quote === 'string' && entry.quote !== '') {
        card.appendChild(make('p', 'result-quote', 'Cotización del panel: ' + entry.quote));
      }
      card.appendChild(errorDetails(technicalLines(entryPaths(entry))));
      box.appendChild(card);
      setStatus('run-status', 'Listo: la etiqueta sigue impaga.', 'ok');
      return;
    }

    if (entry.state === 'sin-crear') {
      renderErrorCard({
        heading: 'El envío no se creó.',
        sub: 'La corrida se detuvo antes del click: nada se creó y la corrida quedó resuelta sola.',
        action: 'Podés repetir este mensaje cuando quieras: no hay nada que conciliar.',
        lines: technicalLines((entry.reason ? [entry.reason] : [])
          .concat(entry.stage ? ['Etapa alcanzada: ' + entry.stage] : [])
          .concat(entryPaths(entry))),
        note: null,
        durationMs: entry.durationMs,
      });
      setStatus('run-status', 'El envío no se creó. La corrida quedó resuelta: podés reintentar.', 'warn');
      return;
    }

    if (entry.state === 'desconocida') {
      renderErrorCard({
        heading: 'No sabemos si el envío se creó.',
        sub: 'El click se hizo una sola vez y la página de detalle nunca llegó: la corrida queda abierta a propósito.',
        action: 'Revisá la lista de envíos del panel antes de repetir este mensaje.',
        lines: technicalLines((entry.reason ? [entry.reason] : []).concat(entryPaths(entry))),
        note: null,
        durationMs: entry.durationMs,
      });
      setStatus('run-status', 'Hay que conciliar a mano antes de repetir este mensaje.', 'warn');
      return;
    }

    if (entry.state === 'rechazada') {
      var copy = refusalCopy(entry.reason || '');
      renderErrorCard({
        heading: copy.heading,
        sub: 'La corrida se detuvo antes del primer paso: el panel no se abrió y no se creó nada.',
        action: copy.action,
        lines: technicalLines([entry.reason || ''].concat(entryPaths(entry))),
        note: null,
      });
      setStatus('run-status', 'El envío no se creó.', 'bad');
      return;
    }

    renderErrorCard({
      heading: 'No se pudo crear el envío.',
      sub: 'La corrida se detuvo: no se puede saber hasta qué paso llegó.',
      action: entry.recordPath
        ? 'Antes de reintentar, resolvé la corrida que quedó abierta (el archivo está en los detalles).'
        : 'Podés volver a intentar cuando quieras: no quedó ninguna corrida abierta.',
      lines: technicalLines([entry.reason || ''].concat(entryPaths(entry))),
      note: null,
      durationMs: entry.durationMs,
    });
    setStatus('run-status', 'La corrida no se completó.', 'bad');
  }

  /** Re-renders the workers panel over the last console snapshot, queue included. */
  function renderWorkersFromState() {
    renderWorkers(state.lastConsole);
  }

  function renderErrorsRail(data) {
    var detail = byId('rail-errors-detail');
    clear(detail);

    var latest = data.errors.latest;
    if (latest === null) {
      railState('rail-errors-state', 'rail-errors-text', 'ok', 'Ninguno', null);
    } else {
      railState('rail-errors-state', 'rail-errors-text', 'bad', 'Hay un informe con fallas', null);

      // One line: the failing check and when. The report's path and its text stay
      // on disk; the check names come from the server's closed vocabulary.
      var check = latest.checks.length > 0
        ? latest.checks.join(', ')
        : latest.unparseable ? 'informe ilegible' : 'sin comprobación';
      detail.appendChild(make('p', 'rail-line bad', check + ' · ' + timeOf(latest.recordedAt)));
    }

    var warnings = byId('rail-warnings');
    clear(warnings);
    if (data.warnings && data.warnings.length > 0) {
      data.warnings.forEach(function (warning) {
        warnings.appendChild(make('p', 'rail-line bad', warning.source + ': ' + warning.message));
      });
    }
  }

  function renderOpenAttempts(data) {
    var open = data.runs.rows.filter(function (row) { return row.unresolved; }).length;
    var node = byId('rail-open');
    node.className = open === 0 ? null : 'bad';
    node.textContent = open === 0 ? 'sin abiertas' : open === 1 ? '1 abierta' : open + ' abiertas';
  }

  function renderRail(data) {
    renderSessionRail(data);
    renderDuplicateWindow(data.settings);
    renderErrorsRail(data);
    renderOpenAttempts(data);
  }

  // ------------------------------------------------------- the settings block
  //
  // The Configuración block: one select, the duplicate window, saved on change.
  // The value comes back from the console snapshot, so a reload shows what the
  // next run will read; nothing here guesses a default. A save the server refuses
  // leaves the control on the value still in force and shows the reason in red.

  var DUPLICATE_WINDOW_CHOICES = ['0', '24', '48'];

  function renderDuplicateWindow(settings) {
    var select = byId('duplicate-window');
    if (!select || !settings) return;
    var hours = String(settings.duplicateWindowHours);
    // An unreadable or absent value is not a reason to invent one: the control
    // stays where it is rather than showing a window that is not in force.
    if (DUPLICATE_WINDOW_CHOICES.indexOf(hours) === -1) return;
    state.duplicateWindowHours = hours;
    select.value = hours;
  }

  function saveDuplicateWindow() {
    var select = byId('duplicate-window');
    if (!select) return;
    var previous = state.duplicateWindowHours;
    var chosen = String(select.value);

    select.disabled = true;
    setStatus('duplicate-window-status', 'Guardando…', null);

    post('/api/settings', { duplicateWindowHours: Number(chosen) }).then(function (data) {
      var saved = data && data.settings ? String(data.settings.duplicateWindowHours) : chosen;
      state.duplicateWindowHours = saved;
      select.value = saved;
      setStatus('duplicate-window-status', 'guardado', 'ok');
    }).catch(function (error) {
      // The stored file is what the next run reads, so the control goes back to
      // it: a refused save must not look like a window that is now in force.
      if (previous !== null) select.value = previous;
      setStatus('duplicate-window-status', error && error.message ? error.message : String(error), 'bad');
    }).then(function () {
      select.disabled = false;
    });
  }

  // ------------------------------------ the session renewal (S8, S9, S10)
  //
  // The operator asked for exactly this: "poneme un boton en configuracion que
  // sea Actualizar token … me abra el navegador todo perfecto para iniciar
  // sesion, poner mi codigo, y ahi que tome esa sesion y guarde todo y me cierre
  // el navegador solo automatico cuando este todo listo, no pienso tirar un solo
  // comando". So the page drives the dialog the server owns and never guesses:
  //
  // - Every word of the state comes from GET /api/session-login/state; this
  //   script translates its eight names into Spanish and nothing else.
  // - The screen is the screen route in an <img>, refreshed on one interval. A
  //   fresh URL per frame keeps the browser asking; the only thing in it is a
  //   counter.
  // - A click becomes coordinates of the *image's own* size, never the CSS box:
  //   the operator sees a scaled-down browser, and the mouse must land on the
  //   pixel they see.
  // - The code field posts its text and clears itself, before the request
  //   leaves. Nothing typed is written back into the page, a title, a URL or a
  //   sentence (S11).
  // - listo re-reads /api/console, so the rail shows the renewed expiry the
  //   file now carries; the failure words say what happened and offer the button
  //   again.

  // The five route paths are the ones the server declares (session-login.ts),
  // interpolated here: the page cannot name a sixth route by construction.
  var RENEW_START_URL = ${JSON.stringify(SESSION_LOGIN_START_PATH)};
  var RENEW_STATE_URL = ${JSON.stringify(SESSION_LOGIN_STATE_PATH)};
  var RENEW_SCREEN_URL = ${JSON.stringify(SESSION_LOGIN_SCREEN_PATH)};
  var RENEW_INPUT_URL = ${JSON.stringify(SESSION_LOGIN_INPUT_PATH)};
  var RENEW_CANCEL_URL = ${JSON.stringify(SESSION_LOGIN_CANCEL_PATH)};

  // How often the panel asks where the dialog is and, while it waits, for a new
  // frame. Short enough to feel live, long enough that one screenshot per tick is
  // all the one Chromium is asked for.
  var RENEW_TICK_MS = 900;

  // The eight states of the dialog, as the operator reads them.
  var RENEW_WORDS = {
    'abriendo': 'abriendo',
    'esperando-login': 'esperando el login',
    'esperando-codigo': 'esperando el código',
    'guardando': 'guardando',
    'listo': 'listo',
    'falló': 'falló',
    'cancelado': 'cancelado',
    'vencido': 'vencido'
  };

  // The four that end the dialog: from there nothing happens by itself.
  var RENEW_ENDED = ['listo', 'falló', 'cancelado', 'vencido'];

  // The two where a browser is open and waiting for the operator: the only ones
  // where a new frame is worth asking for.
  var RENEW_WAITING = ['esperando-login', 'esperando-codigo'];

  var renew = { state: null, timer: null, busy: false, frame: 0 };

  function renewEnded(word) { return RENEW_ENDED.indexOf(word) !== -1; }

  function renewWaiting(word) { return RENEW_WAITING.indexOf(word) !== -1; }

  function renewWord(word) {
    return RENEW_WORDS[word] || String(word);
  }

  /**
   * The one sentence the viewer says for a fact. Running states describe what
   * the operator can do right now; the three failure words repeat the server's
   * own reason — which quotes no typing — and offer the button again (S10).
   */
  function renewMessage(fact) {
    if (fact.state === 'listo') {
      return { text: 'Listo: la sesión quedó guardada y verificada, y el rail ya muestra el nuevo vencimiento.', level: 'ok' };
    }
    if (fact.state === 'falló') {
      return {
        text: textOr(fact.reason, 'la actualización falló: el navegador se cerró y el archivo de sesión quedó como estaba.') +
          ' Podés tocar «Actualizar token» para intentar de nuevo.',
        level: 'bad'
      };
    }
    if (fact.state === 'cancelado' || fact.state === 'vencido') {
      return {
        text: textOr(fact.reason, 'la actualización se cerró sin guardar nada: el archivo de sesión quedó como estaba.') +
          ' Podés volver a empezar con «Actualizar token».',
        level: 'warn'
      };
    }
    if (fact.state === 'guardando') {
      return { text: 'Guardando la sesión y verificándola: el navegador ya se cerró y esto se cierra solo.', level: null };
    }
    if (fact.state === 'esperando-codigo') {
      return { text: 'La tienda pide el código: escribilo acá abajo y mandalo con enter.', level: null };
    }
    if (fact.state === 'esperando-login') {
      return { text: 'Poné tu contraseña en esa pantalla: cada clic de acá llega al navegador del servidor.', level: null };
    }
    return { text: 'Abriendo el navegador de la tienda…', level: null };
  }

  /** Draws one state of the dialog: word, controls, sentence and button. */
  function renderRenewFact(fact) {
    renew.state = fact.state;
    var ended = renewEnded(fact.state);

    var button = byId('session-renew-button');
    if (button) {
      button.disabled = fact.active === true;
      button.className = fact.active === true ? 'working' : '';
    }

    setText('session-renew-state', renewWord(fact.state));
    // Nothing left to drive once the dialog ended — there is no browser to
    // screenshot and nothing to send.
    show('session-renew-live', !ended);

    var message = renewMessage(fact);
    setStatus('session-renew-message', message.text, message.level);

    if (fact.state === 'listo') {
      setStatus('session-renew-status', 'listo: la sesión quedó guardada y verificada.', 'ok');
      // The rail's session and expiry come from /api/console; reading it again is
      // what makes the renewed expiry the fact on screen.
      loadConsole(null);
    }

    if (ended) {
      stopRenewPolling();
      byId('session-renew-code').value = '';
    }
  }

  function ensureRenewPolling() {
    if (renew.timer !== null || typeof setTimer !== 'function') return;
    renew.timer = setTimer(renewTick, RENEW_TICK_MS);
  }

  function stopRenewPolling() {
    if (renew.timer === null) return;
    if (typeof clearTimer === 'function') clearTimer(renew.timer);
    renew.timer = null;
  }

  /** One frame: ask where the dialog is, then — while it waits — for a new screen. */
  function renewTick() {
    if (renew.busy || renew.state === null || renewEnded(renew.state)) return;
    fetch(RENEW_STATE_URL, { method: 'GET' }).then(function (response) {
      if (response.status === 401) {
        document.location.assign('/login');
        throw new Error('el estado de la renovación respondió 401');
      }
      if (!response.ok) throw new Error('el estado de la renovación respondió ' + response.status);
      return response.json();
    }).then(function (fact) {
      renderRenewFact(fact);
      if (renewWaiting(fact.state)) refreshRenewScreen();
    }).catch(function () {
      // The panel keeps the last frame it had: the next tick retries, and the
      // dialog's own timeout still ends it.
    });
  }

  /**
   * One new screenshot. The counter in the URL is the only thing in it: the
   * route answers no-store, and a changed URL is what makes the browser ask
   * again instead of showing the frame it already has.
   */
  function refreshRenewScreen() {
    var image = byId('session-renew-screen');
    if (!image) return;
    renew.frame += 1;
    image.src = RENEW_SCREEN_URL + '?frame=' + renew.frame;
  }

  /** Starts a renewal: the server opens its browser, the panel becomes a viewer. */
  function startRenewal() {
    var button = byId('session-renew-button');
    if (button) {
      button.disabled = true;
      button.className = 'working';
    }
    setStatus('session-renew-status', 'Abriendo el navegador de la tienda…', null);

    post(RENEW_START_URL, {}).then(function (fact) {
      byId('session-renew-code').value = '';
      renderRenewFact(fact);
      show('session-renew', true);
      ensureRenewPolling();
    }).catch(function (error) {
      // Nothing opened — usually because another browser holds the one Chromium.
      // The block says why, and the viewer stays closed: there is nothing in it.
      if (button) {
        button.disabled = false;
        button.className = '';
      }
      setStatus('session-renew-status', describeError(error), 'bad');
      show('session-renew', false);
      stopRenewPolling();
    });
  }

  /** Forwards one input and draws whatever state the server answers. */
  function sendRenewInput(body) {
    if (renew.busy) return;
    renew.busy = true;
    post(RENEW_INPUT_URL, body).then(function (fact) {
      renderRenewFact(fact);
    }).catch(function (error) {
      setStatus('session-renew-message', describeError(error), 'bad');
    }).then(function () {
      renew.busy = false;
    });
  }

  /**
   * A click on the screenshot, forwarded as coordinates of the image's own size.
   * Both numbers come from the element — the CSS box it is drawn in and the
   * image's natural size — so nothing here assumes a viewport, and a scaled-down
   * panel still clicks the pixel the operator aimed at.
   */
  function renewScreenClick(event) {
    var image = byId('session-renew-screen');
    if (!image || !event || typeof image.getBoundingClientRect !== 'function') return;

    var box = image.getBoundingClientRect();
    if (!box || !(box.width > 0) || !(box.height > 0)) return;

    var naturalWidth = image.naturalWidth > 0 ? image.naturalWidth : box.width;
    var naturalHeight = image.naturalHeight > 0 ? image.naturalHeight : box.height;
    var x = Math.round((event.clientX - box.left) * (naturalWidth / box.width));
    var y = Math.round((event.clientY - box.top) * (naturalHeight / box.height));
    sendRenewInput({ x: Math.max(0, x), y: Math.max(0, y) });
  }

  /**
   * The code the operator typed, forwarded as text and cleared **before** the
   * request leaves: it is handed to the store's own form and then lives nowhere
   * in this page (S11).
   */
  function sendRenewCode() {
    var field = byId('session-renew-code');
    if (!field || field.value === '') return;
    var code = field.value;
    field.value = '';
    sendRenewInput({ text: code });
  }

  function renewCodeKey(event) {
    if (!event || event.key !== 'Enter') return;
    sendRenewCode();
  }

  /** cancelar: the server closes the browser and leaves the session file as it was. */
  function cancelRenewal() {
    post(RENEW_CANCEL_URL, {}).then(function (fact) {
      renderRenewFact(fact);
    }).catch(function (error) {
      setStatus('session-renew-message', describeError(error), 'bad');
    });
  }

  function renderRailFailure(reason) {
    railState('rail-session-state', 'rail-session-text', 'bad', 'No se pudo leer', reason);
    renderExpiry(null);
  }

  function loadConsole(statusId) {
    if (state.consoleBusy) return;
    state.consoleBusy = true;
    if (statusId) setStatus(statusId, 'Leyendo el estado del agente…', null);

    fetch('/api/console', { method: 'GET' }).then(function (response) {
      if (response.status === 401) {
        document.location.assign('/login');
        throw new Error('/api/console respondió 401');
      }
      if (!response.ok) throw new Error('/api/console respondió ' + response.status);
      return response.json();
    }).then(function (data) {
      state.lastConsole = data;
      renderRail(data);
      renderWorkers(data);
      if (statusId) setStatus(statusId, 'Leído a las ' + timeOf(data.readAt) + '.', 'ok');
    }).catch(function (error) {
      var reason = error && error.message ? error.message : String(error);
      renderRailFailure(reason);
      // The workers panel follows the same truth: with busy already false, the
      // in-flight card is dropped and the last known rows stay.
      renderWorkersFromState();
      if (statusId) setStatus(statusId, 'No se pudo leer: ' + reason, 'bad');
    }).then(function () {
      state.consoleBusy = false;
    });
  }

  function runSessionCheck() {
    if (state.consoleBusy) return;
    state.consoleBusy = true;

    var button = byId('session-check-run');
    button.disabled = true;
    setStatus('session-check-status', 'Corriendo el chequeo: abre un navegador y puede tardar uno o dos minutos.', null);

    post('/api/session-check', {}).then(function (data) {
      state.lastConsole = data;
      renderRail(data);
      renderWorkers(data);
      setStatus('session-check-status',
        'Chequeo terminado: ' + data.check.result +
        ' (' + (data.check.exitCode === null ? 'sin código de salida' : 'código ' + data.check.exitCode) + ').',
        data.check.result === 'usable' ? 'ok' : 'bad');
    }).catch(function (error) {
      setStatus('session-check-status', describeError(error), 'bad');
      if (error && error.status === 409) loadConsole(null);
    }).then(function () {
      state.consoleBusy = false;
      button.disabled = false;
    });
  }

  /** The one control that ends the session: post, then show the login card. */
  function logout() {
    var button = byId('logout');
    button.disabled = true;
    fetch('/api/logout', { method: 'POST' }).then(function () {
      document.location.assign('/login');
    }, function () {
      document.location.assign('/login');
    });
  }

  // ------------------------------------------------------------------ the theme
  //
  // The page follows the system until the operator picks a theme. The pick is
  // kept under THEME_KEY and wins over the system on the next load; the head of
  // the page reads the very same key before the first paint, so nothing flashes.

  function savedTheme() {
    try {
      var value = localStorage.getItem(THEME_KEY);
      return value === 'light' || value === 'dark' ? value : null;
    } catch (ignored) {
      return null;
    }
  }

  function systemTheme() {
    if (typeof matchMedia !== 'function') return 'light';
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function effectiveTheme() {
    var saved = savedTheme();
    return saved === null ? systemTheme() : saved;
  }

  /** Write the theme on the root element and keep the toggle's label honest. */
  function applyTheme(saved) {
    if (saved === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', saved);

    var shown = saved === null ? systemTheme() : saved;
    var button = byId('theme-toggle');
    if (!button) return;
    button.textContent = shown === 'dark' ? 'Tema: oscuro' : 'Tema: claro';
    button.setAttribute('aria-pressed', shown === 'dark' ? 'true' : 'false');
  }

  function toggleTheme() {
    var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (ignored) {}
    applyTheme(next);
  }

  var themeToggle = byId('theme-toggle');
  if (themeToggle) themeToggle.addEventListener('click', toggleTheme);
  applyTheme(savedTheme());

  // While no choice is stored, a system change is followed without a reload.
  if (typeof matchMedia === 'function') {
    var darkQuery = matchMedia('(prefers-color-scheme: dark)');
    var onSystemThemeChange = function () {
      if (savedTheme() === null) applyTheme(null);
    };
    if (typeof darkQuery.addEventListener === 'function') darkQuery.addEventListener('change', onSystemThemeChange);
    else if (typeof darkQuery.addListener === 'function') darkQuery.addListener(onSystemThemeChange);
  }

  byId('analyze').addEventListener('click', analyze);
  byId('message').addEventListener('input', updateMessageBadge);
  byId('create').addEventListener('click', run);
  byId('session-check-run').addEventListener('click', runSessionCheck);
  var duplicateWindow = byId('duplicate-window');
  if (duplicateWindow) duplicateWindow.addEventListener('change', saveDuplicateWindow);
  var renewButton = byId('session-renew-button');
  if (renewButton) renewButton.addEventListener('click', startRenewal);
  var renewScreen = byId('session-renew-screen');
  if (renewScreen) renewScreen.addEventListener('click', renewScreenClick);
  var renewCode = byId('session-renew-code');
  if (renewCode) renewCode.addEventListener('keydown', renewCodeKey);
  var renewCodeSend = byId('session-renew-code-send');
  if (renewCodeSend) renewCodeSend.addEventListener('click', sendRenewCode);
  var renewCancel = byId('session-renew-cancel');
  if (renewCancel) renewCancel.addEventListener('click', cancelRenewal);
  byId('logout').addEventListener('click', logout);

  updateMessageBadge();
  syncButtons();
  loadConsole(null);
  // The queue may already hold entries stacked before this page load (or before
  // a restart): one poll at boot shows them and arms the timers.
  pollQueue();
})(document, fetch, localStorage, matchMedia, setInterval, clearInterval);
`;
