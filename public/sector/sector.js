'use strict';
/**
 * Sector console — UNDERCITY / HAVEN-9 (spec §6.1, contract §3 and §8).
 *
 * One laptop per sector, read under time pressure. The screen answers, in
 * this order: what is wrong, how long we have, what we hold, what to type.
 *
 * Rules that shape this file:
 *   · It renders what the server sends and sends intents back. No game state
 *     is computed here, so a rejected code never briefly looks accepted.
 *   · Frames arrive every second while anything is counting. The console
 *     (code input, workers select) is a PERSISTENT DOM element: renders only
 *     touch text nodes and attributes, never rebuild it, so typing is never
 *     interrupted. Fault rows are keyed by code and updated in place.
 *   · Countdowns run locally on a 250 ms tick from the last frame
 *     (Undercity.countdown) and never past zero, never while frozen.
 *   · The fault list keeps server order. Triage is the team's job.
 *   · Status is always printed as a word; colour only reinforces it.
 *   · No chat surface of any kind (contract §0.5).
 */
(function sectorConsole() {
  const U = window.Undercity;
  const CTX = U.context();
  const SECTOR = CTX.sector;
  const $ = (id) => document.getElementById(id);
  const esc = U.escapeHtml;

  const RESOURCES = [
    { key: 'power', glyph: '⚡', name: 'POWER' },
    { key: 'water', glyph: '💧', name: 'WATER' },
    { key: 'parts', glyph: '🔧', name: 'PARTS' },
    { key: 'med',   glyph: '⚕',  name: 'MEDICAL' },
  ];
  const RES = Object.fromEntries(RESOURCES.map((r) => [r.key, r]));
  RES.workers = { key: 'workers', glyph: '👤', name: 'WORKERS' };

  const TRANSFER_WORD = {
    REQUESTED: 'WAITING FOR SUPPLIER', TRANSFER_CREATED: 'SUPPLIER ACCEPTED',
    DECLINED_BY_SUPPLIER: 'DECLINED', PENDING_TRN_APPROVAL: 'WAITING FOR TRN',
    APPROVED: 'APPROVED BY TRN', DELIVERED: 'DELIVERED', DECLINED_BY_TRN: 'TRN DECLINED',
    CANCELLED: 'CANCELLED', EXPIRED: 'EXPIRED',
    WAITING_FOR_MED: 'WAITING FOR MEDICAL', HEALED: 'HEALED', DECLINED_BY_MED: 'DECLINED BY MEDICAL',
  };
  const OPEN_TRANSFER = new Set(['REQUESTED', 'PENDING_TRN_APPROVAL', 'APPROVED']);
  const ALERT_FULL_S = 8;
  const CITY_TAKEOVER_S = 4;  // CITY EVENTS (2026-10-06): the activation wash, mirrored from the frame
  const WARN_S = 120;
  const DANGER_S = 30;
  const RESULT_BANNER_MS = 9000;
  const REQUEST_BANNER_MS = 12000;

  // -- state ------------------------------------------------------------------

  let state = null;
  let mine = null;
  let teamName = null;
  let selected = null;        // fault code whose card is open
  let consoleFor = null;      // fault code the console inputs currently hold a draft for
  const draft = new Map();    // fault code -> { code, workers }
  const verdict = new Map();  // fault code -> last submit_result
  const consecutive = new Map(); // fault code -> consecutive invalid codes (local mirror)
  const opened = new Set();   // fault codes we have sent fault_open for
  const localLock = new Map(); // fault code -> performance.now() when a client-side lock ends
  const faultRows = new Map(); // fault code -> list row element
  const cityRows = new Map();  // sector code -> feed row element
  const transferRows = new Map(); // (unused since v12; kept for the healing rows' pattern)
  // RESOURCE EXCHANGE (2026-09-21): the console has two destinations. OVERVIEW
  // is situational awareness; EXCHANGE is the workspace where asks are made and
  // answered. Nothing about the lifecycle underneath changed.
  let page = 'overview';          // 'overview' | 'exchange'
  let exchangeFilter = 'ACTION';  // ACTION | INCOMING | OUTGOING | WAITING | COMPLETED | APPROVALS
  let filterTouched = false;      // until a filter is picked, Transport opens on its queue
  let modalOpen = false;          // the NEW REQUEST form
  let movementActing = null;      // card id the last ACCEPT / DECLINE / WITHDRAW was sent for
  const queueRows = new Map();    // transfer id -> queue card element
  let queueConfirm = null;        // { id, kind: 'approve' | 'decline' } — the one card asking "are you sure?"
  let queueActing = null;         // transfer id the last APPROVE / DECLINE / CHIT was sent for; its card shows the reply
  const inboxSeen = new Set();    // incoming request ids we have already rung for
  const queueSeen = new Set();    // approval-queue ids (TRN) already rung for
  const healSeen = new Set();     // healing-queue ids (MED) already rung for
  let requestBannerUntil = 0;     // when the arrival banner retires
  let alertSeen = null;       // { id, age, at } — age from the frame + local elapsed
  let cityTakeover = null;    // CITY EVENTS (2026-10-06): { activation, until } — the four-second wash
  const cityTakeoverSeen = new Set();   // activations this screen has washed for: never replayed
  // FALSE TELEMETRY (2026-10-06, COM only): the anomaly card the broadcast editor is correcting, if any.
  let correctionFor = null;   // { id, code, sector }
  let resultBanner = null;    // { until }
  let pendingTransferAction = null; // 'transfer' | 'stamp' — routes transfer_result to a panel
  let submitting = null;          // { code, at } while a code is on its way: a second Enter is not a second strike (UI-04)
  let consoleNote = null;         // { text, until }: a word the console line must show for a moment (NOT SENT)
  let lastDisabled = null;
  // -- connection -------------------------------------------------------------

  const socket = U.connect({
    hello: { type: 'hello', role: 'sector', session: CTX.session, sector: SECTOR, token: null },
    onState: render,
    onStatus: setConnStatus,
    onMessage: (msg) => {
      if (msg.type === 'welcome' && msg.team_name) {
        // The table's own name, so a room of six tables knows which is theirs.
        teamName = msg.team_name;
        const el = $('hdr-team');
        el.textContent = teamName;
        el.hidden = false;
      }
      if (msg.type === 'submit_result') { submitting = null; handleResult(msg); }
      // A refusal the server sends as an error frame (not_party, run_ended,
      // not_ready...) reaches the panel that asked, and clears the routing slots
      // so the next answer is not shown in the wrong place (audit UI-05).
      if (msg.type === 'error') handleErrorFrame(msg);
      if (msg.type === 'false_alert_prepare_result') handlePrepareResult(msg);
      if (msg.type === 'opportunity_result') handleOpportunityResult(msg);
      if (['transfer_result', 'heal_result', 'broadcast_result', 'agr_result', 'output_result'].includes(msg.type)) handleTransferResult(msg);
      if (msg.type === 'ai_result') handleAiResult(msg);
      if (msg.type === 'sting') U.playSting(msg.sound);
    },
  });

  function setConnStatus(status) {
    const el = $('conn');
    el.dataset.status = status;
    $('conn-text').textContent =
      status === 'live' ? 'LIVE' : status === 'stale' ? 'DELAYED'
        : status === 'ended' ? 'SESSION ENDED' : status === 'refused' ? 'INVALID LINK' : 'RECONNECTING';
  }

  // -- small DOM helpers ------------------------------------------------------

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }
  function show(el, on) {
    if (el && el.hidden === !!on) el.hidden = !on;
  }
  /** Urgency colouring for a countdown: amber under 2:00, pulsing red under 0:30. */
  function setUrgency(el, secs, active) {
    const cls = !active ? '' : secs < DANGER_S ? 'u-danger' : secs < WARN_S ? 'u-warn' : '';
    if (el.dataset.u === cls) return;
    el.classList.remove('u-warn', 'u-danger');
    if (cls) el.classList.add(cls);
    el.dataset.u = cls;
  }
  function flash(el, cls, ms) {
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth; // restart the animation
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), ms);
  }
  function fmtRes(obj, sep = '  ') {
    const parts = Object.entries(obj || {}).filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => `${v}${(RES[k] || {}).glyph || k}`);
    return parts.join(sep);
  }
  const timers = {};
  function transientMsg(id, text, cls, ms = 6000) {
    const el = $(id);
    el.textContent = text;
    el.className = `msg ${cls || ''}`;
    el.hidden = !text;
    clearTimeout(timers[id]);
    if (text) timers[id] = setTimeout(() => { el.hidden = true; }, ms);
  }

  // -- status words -----------------------------------------------------------

  /** The word we print. Never colour alone. The server computes it from the
   *  scenario thresholds (degraded_below / critical_below); the fallback only
   *  covers a frame from an older server. */
  function statusWord(s) {
    if (s.status_word) return s.status_word;
    if (s.status === 'DARK' || s.status === 'BROWNOUT' || s.status === 'CRITICAL') return s.status;
    return Number(s.integrity) >= 60 ? 'STABLE' : 'DEGRADED';
  }

  function lockRemaining(f) {
    const server = U.countdown({ running: !state.frozen, remaining_s: f.locked_until_s || 0 }, state.frozen);
    const local = localLock.has(f.code) ? (localLock.get(f.code) - performance.now()) / 1000 : 0;
    return Math.max(0, server, local);
  }
  function selectedFault() {
    return selected && mine ? (mine.faults || []).find((f) => f.code === selected) || null : null;
  }

  // -- init: persistent controls ----------------------------------------------

  function init() {
    document.title = `UNDERCITY — ${SECTOR || 'SECTOR'}`;

    // Resource rows: four persistent rows, values updated in place.
    const host = $('resources');
    for (const r of RESOURCES) {
      const row = document.createElement('div');
      row.className = 'res-row';
      row.dataset.key = r.key;
      // Read-only. Stock changes through the sanctioned paths only: production,
      // upkeep, a solved fault, and a transfer Transport has approved. A table
      // that could edit this number could walk straight through all of them.
      row.innerHTML =
        `<span class="res-glyph">${r.glyph}</span>` +
        `<span class="res-name">${r.name}</span>` +
        `<b class="res-val">—</b>` +
        `<span class="res-low" hidden>LOW</span>`;
      host.appendChild(row);
    }

    // The deck, the exchange queue's filters, and the NEW REQUEST form.
    for (const b of $('deck').querySelectorAll('[data-page]')) {
      b.addEventListener('click', () => goto(b.dataset.page));
    }
    $('xs-open').addEventListener('click', () => goto('exchange'));
    $('rx-new').addEventListener('click', openRequestForm);
    $('rx-cancel').addEventListener('click', closeRequestForm);
    $('transfer-form').addEventListener('submit', (e) => { e.preventDefault(); submitForm(); });
    $('qty-less').addEventListener('click', () => setQty(qtyValue() - 1));
    $('qty-more').addEventListener('click', () => setQty(qtyValue() + 1));
    for (const b of $('rx-filters').querySelectorAll('button')) {
      b.addEventListener('click', () => setFilter(b.dataset.filter));
    }
    for (const b of $('rx-summary').querySelectorAll('button')) {
      b.addEventListener('click', () => setFilter(b.dataset.filter));
    }
    // The arrival notice offers the page; it never takes the player there.
    $('banner-request').addEventListener('click', (e) => {
      if (e.target.closest('[data-goto-exchange]')) goto('exchange');
    });
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modalOpen) closeRequestForm(); });
    setQty(1);
    $('btn-heal-request').addEventListener('click', requestHealing);
    $('bc-publish').addEventListener('click', publishAnnouncement);
    $('bc-clear').addEventListener('click', clearAnnouncement);
    $('btn-generate').addEventListener('click', generateOutput);
    $('btn-restart').addEventListener('click', emergencyRestart);
    $('btn-gen-start').addEventListener('click', startUpgrade);
    $('btn-gen-cancel').addEventListener('click', cancelUpgrade);
    $('btn-gen-support').addEventListener('click', confirmSupport);

    // Console.
    const input = $('code-input');
    const select = $('workers-select');
    input.addEventListener('input', () => {
      if (!consoleFor) return;
      const d = draft.get(consoleFor) || {};
      d.code = input.value;
      draft.set(consoleFor, d);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
    select.addEventListener('change', () => {
      if (!consoleFor) return;
      const d = draft.get(consoleFor) || {};
      d.workers = select.value;
      draft.set(consoleFor, d);
    });
    $('submit-btn').addEventListener('click', submit);

    // Sound hint: goes away on the first gesture (which also unlocks audio).
    const hint = $('sound-hint');
    const dismiss = () => { hint.hidden = true; };
    window.addEventListener('pointerdown', dismiss, { once: true });
    window.addEventListener('keydown', dismiss, { once: true });

    setInterval(tick, 250);
  }

  // -- intents ----------------------------------------------------------------

  function submit() {
    const f = selectedFault();
    if (!f) return;
    if ($('submit-btn').disabled) return;
    // One code in flight at a time: a double Enter used to cost two attempts
    // toward the lockout (audit UI-04). The guard lifts on the answer, or after 3 s.
    if (submitting && submitting.code === f.code && performance.now() - submitting.at < 3000) return;
    const sent = socket.send({
      type: 'submit_code',
      sector: SECTOR,
      fault_code: f.code,
      code: $('code-input').value.trim(),
      workers_assigned: Number($('workers-select').value || 0),
    });
    if (!sent) { consoleNote = { text: 'NOT SENT — RECONNECTING. TRY AGAIN IN A MOMENT.', until: performance.now() + 5000 }; updateConsole(f); return; }
    submitting = { code: f.code, at: performance.now() };
  }

  /** Nothing leaves while the connection is down; say so instead of acting as if it had (audit UI-08). */
  function notSent(id) {
    transientMsg(id, 'NOT SENT — RECONNECTING. TRY AGAIN IN A MOMENT.', 'bad', 5000);
  }

  function handleErrorFrame(msg) {
    submitting = null;
    if (pendingTransferAction || queueActing || movementActing) {
      handleTransferResult({ type: 'transfer_result', ok: false, reason: msg.reason, action: msg.got || null });
    }
    queueActing = null;
    movementActing = null;
  }

  function selectFault(code) {
    if (selected === code) return;
    selected = code;
    if (code && !opened.has(code)) {
      opened.add(code);
      socket.send({ type: 'fault_open', fault_code: code });
    }
    for (const [c, row] of faultRows) row.classList.toggle('selected', c === code);
    renderCard();
    tick();
    if (code) {
      const input = $('code-input');
      if (!input.disabled) input.focus();
    }
  }

  /**
   * The one way a table starts a movement (v20): ask. It moves nothing and
   * commits nobody — the supplier answers, and only then does a transfer
   * exist for Transport to approve.
   */
  function submitForm() {
    if (!mine) return;
    const other = $('tf-sector').value;
    if (!other) return;
    const resource = $('tf-res').value;
    const amount = Number($('tf-amt').value || 1);
    pendingTransferAction = 'transfer';
    if (!socket.send({ type: 'transfer_request', from: other, to: SECTOR, resource, amount })) {
      pendingTransferAction = null;
      notSent('transfer-msg');
      return;   // the form stays open with what was typed (UI-08)
    }
    // Back to the queue, on the view the new request lands in. No other page
    // opens itself under the player.
    closeRequestForm();
    setFilter('OUTGOING');
  }

  function withdrawRequest(id) {
    pendingTransferAction = 'transfer';
    movementActing = id;
    socket.send({ type: 'request_cancel', id });
  }

  /** Supplier consent: raises the linked transfer. Not approval — that is Transport's. */
  function acceptRequest(id) {
    pendingTransferAction = 'transfer';
    movementActing = id;
    socket.send({ type: 'request_fulfill', id });
  }

  function declineRequest(id) {
    pendingTransferAction = 'transfer';
    movementActing = id;
    socket.send({ type: 'request_decline', id });
  }

  /** TRN only: the signed paper chit is in our hand. */
  function confirmChit(id, confirmed) {
    pendingTransferAction = 'stamp';
    queueActing = id;
    socket.send({ type: 'transfer_chit', id, confirmed });
  }

  /** TRN only: approve the movement. This is the step that moves stock. */
  function approveTransfer(id) {
    pendingTransferAction = 'stamp';
    queueActing = id;
    queueConfirm = null;
    socket.send({ type: 'transfer_approve', id });
  }

  function declineTransfer(id) {
    pendingTransferAction = 'stamp';
    queueActing = id;
    queueConfirm = null;
    socket.send({ type: 'transfer_decline', id });
  }

  /** Any sector with an injured worker. The target is always Medical. */
  function requestHealing() {
    pendingTransferAction = 'heal';
    socket.send({ type: 'heal_request' });
  }

  /** MED only. */
  function healWorker(id) {
    pendingTransferAction = 'healing';
    socket.send({ type: 'heal_worker', id });
  }

  function declineHealing(id) {
    pendingTransferAction = 'healing';
    socket.send({ type: 'heal_decline', id });
  }

  // -- replies ----------------------------------------------------------------

  function handleResult(msg) {
    verdict.set(msg.fault_code, msg);
    const card = $('card');
    const row = faultRows.get(msg.fault_code);

    if (msg.accepted) {
      draft.delete(msg.fault_code);
      consecutive.delete(msg.fault_code);
      localLock.delete(msg.fault_code);
      if (consoleFor === msg.fault_code) $('code-input').value = '';
      const r = msg.reward || {};
      const recovery = Number(msg.recovery) > 0 ? `  +${Number(msg.recovery)} HEALTH` : '';
      const reward = r.applied ? `  —  REWARD: ${r.result_text || r.text}` : '';
      const text = `${msg.fault_code}  FAULT RESOLVED${recovery}${reward}`;
      const banner = $('banner-result');
      banner.textContent = text;
      banner.hidden = false;
      resultBanner = { until: performance.now() + RESULT_BANNER_MS };
      flash(card, 'flash-ok', 900);
      flash(row, 'flash-ok', 900);
    } else {
      if (msg.reason === 'invalid_code') {
        if (msg.locked_until_s) {
          // Third strike: the server resets its consecutive count; mirror it.
          localLock.set(msg.fault_code, performance.now() + Number(msg.locked_until_s) * 1000);
          consecutive.set(msg.fault_code, 0);
        } else {
          consecutive.set(msg.fault_code, (consecutive.get(msg.fault_code) || 0) + 1);
        }
      }
      if (msg.reason === 'locked' && msg.locked_until_s) {
        localLock.set(msg.fault_code, performance.now() + Number(msg.locked_until_s) * 1000);
      }
      flash(card, 'flash-bad', 500);
      if (consoleFor === msg.fault_code) {
        const input = $('code-input');
        if (!input.disabled) { input.focus(); input.select(); }
      }
    }
    renderCard();
    tick();
  }

  function transferReason(msg) {
    const res = (RES[msg.resource] || { name: String(msg.resource || '').toUpperCase() }).name;
    switch (msg.reason) {
      case 'capacity':
        return `TRANSPORT HAS USED ALL ${msg.capacity} STAMPS FOR THIS ${String(msg.basis || 'round').toUpperCase()}`;
      case 'not_supplier':     return `ONLY ${msg.supplier || 'THE SUPPLYING SECTOR'} CAN ACCEPT OR DECLINE THIS REQUEST`;
      case 'approval_trn_only': return 'ONLY TRANSPORT & TUNNELS CAN APPROVE RESOURCE TRANSFERS';
      case 'insufficient_stock_accept':
        return `CANNOT ACCEPT — WE HOLD ${msg.have} ${res}, THE REQUEST IS FOR ${msg.need}`;
      case 'insufficient_stock_stamp':
        return 'SUPPLIER STOCK CHANGED — REQUEST CANNOT BE DELIVERED';
      case 'direct_transfer_removed':
        return 'SEND A REQUEST INSTEAD — THE SUPPLIER ACCEPTS, THEN TRN APPROVES';
      case 'not_accepted':     return 'CANNOT APPROVE — THE SUPPLIER HAS NOT ACCEPTED THIS REQUEST';
      case 'chit_required':    return 'CANNOT APPROVE — PHYSICAL TRANSFER CHIT NOT CONFIRMED';
      case 'cancel_locked':    return 'ALREADY ACCEPTED — ONLY THE SUPPLIER CAN WITHDRAW IT NOW, OR TRANSPORT CAN DECLINE IT';
      case 'expired':          return 'THIS EXPIRED';
      case 'already_stamped':  return 'ALREADY APPROVED';
      case 'transfer_closed':  return 'TRANSFER ALREADY CLOSED';
      case 'request_closed':   return 'REQUEST ALREADY ANSWERED';
      case 'unknown_transfer': return 'UNKNOWN TRANSFER';
      case 'unknown_request':  return 'UNKNOWN REQUEST';
      case 'unknown_healing':  return 'UNKNOWN HEALING REQUEST';
      case 'not_stamped':      return 'NOT APPROVED YET';
      case 'sector_dark':      return 'SECTOR IS DARK';
      case 'sector_hidden':    return 'YOUR SECTOR IS HIDING FROM THE AI — UNHIDE FIRST';
      case 'bad_request':      return 'INVALID REQUEST';
      case 'same_sector':      return 'SUPPLIER AND RECEIVER CANNOT BE THE SAME SECTOR';
      case 'invalid_amount':   return 'AMOUNT MUST BE GREATER THAN ZERO';
      // healing
      case 'heal_med_only':    return 'ONLY MEDICAL BAY CAN HEAL INJURED WORKERS';
      case 'med_capacity':     return `MEDICAL HAS USED ALL ${msg.capacity} HEALS FOR THIS ROUND`;
      case 'worker_not_injured': return 'THAT WORKER IS NOT CURRENTLY INJURED';
      case 'not_own_sector':   return 'A SECTOR MAY ONLY ASK FOR ITS OWN WORKERS';
      case 'healing_closed':   return 'THAT HEALING REQUEST IS ALREADY ANSWERED';
      // the city broadcast
      case 'com_edit_forbidden': return 'ONLY COMMS & SENSORS CAN UPDATE THE CITY BIG SCREEN';
      case 'empty_announcement': return 'WRITE A HEADLINE OR A MESSAGE FIRST';
      // AGR interventions
      case 'agr_only':               return 'ONLY AGRICULTURE CAN PLAY AN INTERVENTION';
      case 'agr_offer_not_ready':    return 'INTERVENTION CARDS HAVE NOT BEEN DEALT FOR THIS ROUND';
      case 'agr_card_not_in_offer':  return 'THAT CARD IS NOT IN THIS ROUND\'S HAND';
      case 'agr_card_already_used':  return 'INTERVENTION ALREADY USED THIS ROUND — NEW CARDS NEXT ROUND';
      case 'agr_target_required':    return 'CHOOSE A VALID TARGET BEFORE ACTIVATING';
      case 'agr_invalid_target':     return 'THAT TARGET IS NOT VALID FOR THIS INTERVENTION';
      case 'agr_injured_worker_blocked': return 'INJURED WORKERS MUST BE HEALED BY MEDICAL BAY';
      case 'agr_no_valid_worker':    return 'NO ELIGIBLE NON-INJURED WORKER IS AVAILABLE FOR RECOVERY';
      case 'agr_activation_failed':  return 'INTERVENTION COULD NOT BE APPLIED — YOUR CHOICE HAS NOT BEEN CONSUMED';
      default:                 return String(msg.reason || 'REFUSED').toUpperCase().replace(/_/g, ' ');
    }
  }

  function handleTransferResult(msg) {
    const target = {
      stamp: 'queue-msg', heal: 'heal-msg', healing: 'healing-msg',
      broadcast: 'broadcast-msg', agr: 'agr-msg', output: 'output-msg',
      focus: 'broadcast-msg',   // SECTOR FOCUS answers on COM's own page (UI-06)
    }[pendingTransferAction] || 'transfer-msg';
    pendingTransferAction = null;
    if (msg.type === 'output_result') {
      if (msg.ok) transientMsg(target, `${fmtAdded(msg.added)} GENERATED`, 'ok', 6000);
      else transientMsg(target, OUTPUT_WORD[msg.reason] || String(msg.reason || 'REFUSED').toUpperCase().replace(/_/g, ' '), 'bad', 6000);
      return;
    }
    if (msg.ok && msg.type === 'agr_result') {
      if (msg.action === 'activate') {
        agrPick = null;
        transientMsg(target, msg.pending
          ? 'PROPOSAL SENT TO TRANSPORT — awaiting TRN approval'
          : (state && state.agr_cards && state.agr_cards.consequences_active
            ? 'DECISION CONFIRMED — both effects now apply'
            : 'INTERVENTION ACTIVATED — LOCKED UNTIL NEXT ROUND'), 'ok', 8000);
      }
      if (msg.action === 'slot') transientMsg(target, msg.accepted ? 'FREIGHT SLOT ACCEPTED — +1 approval this round, −1 next round' : 'FREIGHT SLOT DECLINED', msg.accepted ? 'ok' : 'warn', 8000);
      return;
    }
    if (msg.ok && msg.type === 'broadcast_result') {
      const word = msg.action === 'row' ? `ROW SAVED — LAST UPDATED: ROUND ${state ? state.broadcast.round_number : ''}`
        : msg.action === 'announce' ? 'ANNOUNCEMENT PUBLISHED'
          : msg.action === 'focus' ? 'SECTOR FOCUS ON THE BIG SCREEN'
            : msg.action === 'focus_clear' ? 'SECTOR FOCUS CLEARED'
              : 'ANNOUNCEMENT CLEARED';
      if (msg.action === 'announce') { $('bc-head').value = ''; $('bc-msg').value = ''; }
      // FALSE TELEMETRY: a correction published — the alert is withdrawn from its sector; say so, then back to a plain editor.
      if (msg.action === 'announce' && correctionFor) {
        const corrected = !msg.correction || msg.correction.ok;
        correctionFor = null;
        renderCorrectionMode();
        transientMsg(target, corrected ? 'TELEMETRY CORRECTION PUBLISHED — the alert stays until the round ends' : 'ANNOUNCEMENT PUBLISHED — that alert is no longer live', corrected ? 'ok' : 'warn', 6000);
        return;
      }
      transientMsg(target, word, 'ok', 5000);
      return;
    }
    if (target === 'queue-msg' && queueActing) {
      // Transport's reply goes on the card it was about, in the queue's own words.
      const card = queueRows.get(queueActing);
      const el = card && card.querySelector('.q-msg');
      queueActing = null;
      const word = msg.ok
        ? (msg.action === 'approve' ? 'TRANSFER APPROVED' : msg.action === 'decline' ? 'TRANSFER DECLINED'
          : (msg.transfer && msg.transfer.chit_confirmed ? 'CHIT CONFIRMED' : 'CHIT WITHDRAWN'))
        : queueRefusal(msg);
      // A successful approve or decline removes its card with the next frame, so
      // that word goes on the panel; a refusal or a chit toggle stays on the card.
      const stays = !(msg.ok && (msg.action === 'approve' || msg.action === 'decline'));
      if (stays && el) { flashCard(el, word, msg.ok ? 'ok' : 'bad'); return; }
      transientMsg(target, word, msg.ok ? 'ok' : 'bad', msg.ok ? 4000 : 6000);
      return;
    }
    if (target === 'transfer-msg' && msg.type === 'transfer_result') {
      // A refusal lands on the card it was about; a success goes on the panel,
      // because the card it was about is usually gone with the next frame.
      const card = movementActing && $('rx-queue').querySelector(`[data-id="${movementActing}"]`);
      movementActing = null;
      if (!msg.ok) {
        const word = `REFUSED — ${transferReason(msg)}`;
        const el = card && card.querySelector('.mv-msg');
        if (el) { flashCard(el, word, 'bad'); return; }
        transientMsg(target, word, 'bad');
        return;
      }
      const t = msg.transfer || msg.request || {};
      const word = msg.action === 'request' ? `${t.id} SENT — WAITING FOR SUPPLIER`
        : msg.action === 'create' ? `${t.id} CREATED — WAITING FOR TRN`
          : msg.action === 'fulfill' ? `REQUEST ACCEPTED — ${(msg.transfer || {}).id || 'TRANSFER'} WAITING FOR TRN`
            : msg.action === 'decline_request' ? 'REQUEST DECLINED'
              : msg.action === 'cancel_request' ? 'REQUEST WITHDRAWN'
                : `${t.id ? `${t.id} ` : ''}${TRANSFER_WORD[t.status] || 'RECORDED'}`;
      transientMsg(target, word, 'ok', 5000);
      return;
    }
    if (msg.ok) {
      const t = msg.transfer || msg.request || msg.healing || {};
      transientMsg(target, `${t.id ? `${t.id} ` : ''}${TRANSFER_WORD[t.status] || 'RECORDED'}`, 'ok', 4000);
    } else {
      transientMsg(target, `REFUSED — ${transferReason(msg)}`, 'bad');
    }
  }

  /** The queue's short refusals. Anything else falls back to the long form. */
  function queueRefusal(msg) {
    switch (msg.reason) {
      case 'chit_required':            return 'CHIT REQUIRED BEFORE APPROVAL';
      case 'capacity':                 return 'APPROVAL CAPACITY REACHED — NEW APPROVALS AVAILABLE NEXT ROUND';
      case 'insufficient_stock_stamp': return 'SUPPLIER SHORT OF STOCK — NOTHING MOVED';
      case 'expired': case 'transfer_closed': case 'already_stamped': case 'unknown_transfer':
        return 'REQUEST NO LONGER AVAILABLE';
      case 'sector_dark':              return 'TRANSPORT DARK — CANNOT APPROVE';
      default:                         return `REFUSED — ${transferReason(msg)}`;
    }
  }

  const cardTimers = new WeakMap();
  function flashCard(el, text, cls) {
    el.textContent = text;
    el.className = `q-msg ${cls}`;
    el.hidden = false;
    clearTimeout(cardTimers.get(el));
    cardTimers.set(el, setTimeout(() => { el.hidden = true; }, cls === 'ok' ? 4000 : 7000));
  }

  // -- render (per frame; keyed, never rebuilds the console) -----------------

  function render(next) {
    state = next;
    mine = state.sectors && state.sectors[SECTOR];
    if (!mine) return;

    document.documentElement.style.setProperty('--sector', mine.colour || 'var(--accent)');
    renderHeader();
    renderModes();
    renderAi();
    renderResources();
    renderUpkeep();
    renderOutput();
    renderRestart();
    renderGenerator();
    renderInjured();
    renderExchange();
    renderFaultList();
    renderCard();
    renderTokens();
    renderCity();
    renderNotice();
    renderEffects();
    renderQueue();
    renderHealing();
    renderBroadcast();
    renderAgr();
    renderIntel();
    renderResolved();
    renderDeck();
    tick();
  }

  function renderHeader() {
    setText($('hdr-glyph'), U.SECTOR_GLYPH[SECTOR] || '');
    setText($('hdr-name'), String(mine.name || SECTOR).toUpperCase());
    setText($('hdr-code'), mine.code);

    const word = statusWord(mine);
    setText($('hdr-status'), word);
    $('hdr-status-block').dataset.status = word;

    const value = Math.round(mine.integrity);
    setText($('hdr-integrity'), `${value}%`);
    const bar = $('hdr-integrity-bar');
    const cls = `bar ${U.integrityClass(value)}`;
    if (bar.className !== cls) bar.className = cls;
    bar.firstElementChild.style.width = `${Math.max(0, Math.min(100, value))}%`;

    // The round as one number and its clock. Nothing on this screen names a phase.
    setText($('hdr-round'), state.round_number === undefined ? '—' : `Round ${state.round_number}`);
  }

  function renderModes() {
    const body = document.body;
    const word = statusWord(mine);
    /*
      CRITICAL, by either road. The server says CRITICAL when a sector is under
      the scenario's threshold, and that is the usual way in — but a BROWNOUT
      sector keeps the word BROWNOUT however badly hurt it is, and a table at
      18% in brownout is exactly the table that must not miss it. So the health
      band counts too, from the same helper the bar beside it is coloured by.
      DARK is neither: a sector at 0 is past warning and gets the curtain.
    */
    const critical = word !== 'DARK'
      && (word === 'CRITICAL' || U.integrityClass(Number(mine.integrity)) === 'critical');
    body.classList.toggle('is-critical', critical);
    body.classList.toggle('is-brownout', word === 'BROWNOUT');
    body.classList.toggle('is-dark', word === 'DARK');
    // END OF SIMULATION reads as a stop on every table, like PAUSE, with its
    // own words: the final state stands and nothing can be sent (audit UI-02).
    const ended = state.mode === 'ENDED';
    body.classList.toggle('is-paused', !!state.paused || ended);

    show($('banner-brownout'), word === 'BROWNOUT');
    show($('critical-overlay'), critical);
    show($('dark-overlay'), word === 'DARK');
    show($('pause-overlay'), !!state.paused || ended);
    setText($('pause-word'), ended ? 'SIMULATION ENDED' : 'SIMULATION PAUSED');
    setText($('pause-sub'), ended ? 'The final state of the city stands.' : 'Every clock is frozen.');
    // The request form never sits over a stop: it closes under PAUSE, DARK or the end (UI-07).
    if (state.paused || ended || word === 'DARK') closeRequestForm();

    // THE COUNCIL (2026-09-29): a summons banner with the facilitator's discussion
    // clock and nothing to press; the rest of the screen keeps working.
    const council = !!(state.council && state.council.active) || state.mode === 'COUNCIL';
    const councilExpired = !!(state.council && state.council.status === 'expired');
    show($('banner-council'), council);
    setText($('banner-council-text'), councilExpired ? 'COUNCIL TIME EXPIRED' : 'COUNCIL IN SESSION — CHIEF + LIAISON REPORT TO CENTRAL COUNCIL');
    show($('banner-council-clock'), council && !councilExpired);
    // The city feed is COM's product — its sensors, undelayed. Every other table reads the wall.
    show($('city-block'), SECTOR === 'COM' && !council);
    // Intelligence sits with it: the same job, the slower half of it.
    show($('intel-block'), SECTOR === 'COM' && !council && !!state.intel);

    // Alert: remember the frame's age so the tick can promote full → reduced locally.
    const a = state.alert;
    if (a) {
      alertSeen = { id: a.id, age: Number(a.age_s) || 0, at: performance.now(), full: !!a.full_screen, fullS: Number(a.full_s) || ALERT_FULL_S };
      setText($('alert-title'), a.title || '');
      setText($('alert-sub'), a.subtitle || '');
      setText($('alert-big'), a.big || '');
      show($('alert-big'), !!a.big);
      setText($('banner-alert-title'), a.title || '');
      setText($('banner-alert-sub'), a.subtitle ? ` — ${a.subtitle}` : '');
    } else {
      alertSeen = null;
      show($('alert-full'), false);
      show($('banner-alert'), false);
    }
    renderCityEvent(word, critical);
  }

  /**
   * CITY EVENTS (2026-10-06). A newly activated event washes the console for
   * four seconds — green for GOOD, red for BAD, with the words POSITIVE CITY
   * EVENT or CITY EMERGENCY, the name and the effect — then collapses to a
   * subtle state: a thin edge glow and a banner that stays while the event
   * does. The newest active event owns the colour; a deactivation removes
   * it at once, and a fallback to an older event never replays the wash.
   * Priority: SECTOR OFFLINE, the CRITICAL wash, SIMULATION PAUSED and the
   * facilitator's alert all sit above it, and while any of them shows the
   * colour is withheld entirely — the banner, which is words, stays.
   */
  function renderCityEvent(word, critical) {
    const ce = state.city_event;
    const cur = ce && ce.current;
    const body = document.body;
    const suppressed = word === 'DARK' || !!critical || !!state.paused || !!(alertSeen && alertSeen.full);
    body.classList.toggle('city-good', !!cur && cur.type === 'GOOD' && !suppressed);
    body.classList.toggle('city-bad', !!cur && cur.type !== 'GOOD' && !suppressed);
    if (!cur) {
      cityTakeover = null;
      show($('banner-city-event'), false);
      show($('city-takeover'), false);
      return;
    }
    const banner = $('banner-city-event');
    banner.classList.toggle('good', cur.type === 'GOOD');
    banner.classList.toggle('bad', cur.type !== 'GOOD');
    setText($('banner-city-event-label'), cur.label || '');
    setText($('banner-city-event-text'), `ACTIVE CITY EVENT · ${cur.name || ''}`);
    show(banner, true);
    if (cityTakeover && cityTakeover.activation !== cur.activation) cityTakeover = null;
    if (!cityTakeoverSeen.has(cur.activation)) {
      cityTakeoverSeen.add(cur.activation);
      if (cur.full_screen) {
        const left = Math.max(0, (Number(cur.full_s) || CITY_TAKEOVER_S) - (Number(cur.age_s) || 0));
        cityTakeover = { activation: cur.activation, until: performance.now() + left * 1000 };
        const box = $('city-takeover');
        box.classList.toggle('good', cur.type === 'GOOD');
        box.classList.toggle('bad', cur.type !== 'GOOD');
        setText($('city-takeover-label'), cur.label || '');
        setText($('city-takeover-name'), cur.name || '');
        setText($('city-takeover-fx'), cur.effect_summary || '');
      }
    }
    show($('city-takeover'), !!cityTakeover && performance.now() < cityTakeover.until && !suppressed);
  }

  /**
   * AI ATTACKS (2026-12-08). The server owns the warning, the HIDE window and
   * the damage; this console draws the frame. The targeted table gets the
   * count and HIDE; every other table gets the warning card (no clicks). A
   * table that is hiding gets the locked curtain with UNHIDE and its price —
   * or, when it cannot pay, the words that send it to ask another table. The
   * other tables see a banner of who is hiding with RELEASE, which they pay.
   */
  let aiActing = null;          // 'hide' | 'unhide' | 'release:CODE' while an AI intent is on its way
  let aiResultSeen = null;      // the attack id whose result card this screen has shown
  let aiResultUntil = 0;        // performance.now() at which that card retires
  const AI_REASON = {
    ai_not_targeted: 'THE AI IS NOT COMING FOR YOU', ai_already_hidden: 'ALREADY HIDDEN',
    ai_not_hidden: 'NOT HIDING', ai_still_coming: 'WAIT — THE AI IS STILL COMING',
    cannot_afford_unhide: 'YOU CANNOT PAY — ASK ANOTHER SECTOR TO RELEASE YOU',
    cannot_afford_release: 'NOT ENOUGH STOCK TO PAY FOR THE RELEASE',
    sector_hidden: 'YOU ARE HIDING — UNHIDE FIRST', sector_dark: 'SECTOR IS DARK',
    ai_release_self: 'USE UNHIDE FOR YOUR OWN SECTOR', ai_disabled: 'AI ATTACKS ARE OFF', run_ended: 'THE SIMULATION HAS ENDED',
  };
  const aiReason = (r) => AI_REASON[r] || String(r || 'REFUSED').toUpperCase().replace(/_/g, ' ');

  function renderAi() {
    const ai = state.ai || {};
    if (!ai.enabled) {
      for (const id of ['ai-warn', 'ai-target', 'ai-hidden', 'ai-result', 'banner-ai-hidden']) show($(id), false);
      document.body.classList.remove('is-ai-hidden');
      return;
    }
    const me = ai.mine || {};
    const p = ai.pending;
    const dark = statusWord(mine) === 'DARK';
    const targeted = !!(p && p.target === SECTOR) && !dark;

    // The table the AI is coming for: the count and HIDE.
    show($('ai-target'), targeted);
    if (targeted) {
      $('ai-target').classList.toggle('hid', !!p.hidden);
      setText($('ai-target-sub'), p.hidden ? 'THE AI WILL FIND NOTHING — WAIT FOR IT TO PASS' : `PRESS HIDE NOW OR LOSE ${p.damage} HEALTH`);
      show($('ai-hide-btn'), !p.hidden);
      $('ai-hide-btn').disabled = !me.can_hide || aiActing === 'hide';
      show($('ai-target-hid'), !!p.hidden);
    } else if (aiActing === 'hide') aiActing = null;

    // Every other table: who, and how long — it takes no clicks.
    const warn = !!p && !targeted;
    show($('ai-warn'), warn);
    if (warn) {
      setText($('ai-warn-name'), `${p.target} · ${String(p.target_name || '').toUpperCase()}`);
      setText($('ai-warn-sub'), p.hidden ? `${p.target} HAS GONE INTO HIDING` : `${p.target} MUST HIDE OR LOSE ${p.damage} HEALTH`);
    }

    // This table is hiding: locked, with its way out.
    const hidden = !!me.hidden && !dark;
    document.body.classList.toggle('is-ai-hidden', hidden);
    show($('ai-hidden'), hidden && !targeted);
    if (hidden) {
      closeRequestForm();
      const btn = $('ai-unhide-btn');
      setText(btn, me.unhide_text ? `UNHIDE — PAY ${me.unhide_text}` : 'UNHIDE');
      btn.disabled = !me.can_unhide || aiActing === 'unhide';
      setText($('ai-unhide-note'), me.can_unhide
        ? `PRICE TO COME OUT, IN THIS ORDER: ${(me.ladder || []).join(' · ELSE ')}`
        : me.unhide_blocked === 'ai_still_coming' ? 'WAIT — THE AI IS STILL COMING'
          : `YOU CANNOT PAY TO COME OUT. ANOTHER SECTOR CAN RELEASE YOU FOR ${ai.release_text || '—'} — SEND SOMEONE TO ASK. THE NEXT ROUND RELEASES YOU FREE.`);
    } else if (aiActing === 'unhide') aiActing = null;

    // Who else is hiding, each with RELEASE — this table pays.
    const others = (ai.hidden || []).filter((c) => c !== SECTOR);
    show($('banner-ai-hidden'), others.length > 0);
    const chips = others.map((code) => {
      const coming = !!(p && p.target === code);
      const can = !!me.can_release && !coming && !hidden && !dark;
      const busy = aiActing === `release:${code}`;
      return `<span class="ai-chip"><b>${esc(code)}</b><button type="button" data-ai-release="${esc(code)}"${can && !busy ? '' : ' disabled'}>RELEASE — PAY ${esc(ai.release_text || '')}</button></span>`;
    }).join('');
    const host = $('ai-hidden-chips');
    if (host.dataset.sig !== chips) { host.dataset.sig = chips; host.innerHTML = chips; }

    // How the last attack ended, for a few seconds, on every table.
    const last = ai.last;
    if (last && last.id !== aiResultSeen) {
      aiResultSeen = last.id;
      aiResultUntil = performance.now() + Math.max(0, (Number(last.show_s) || 6) - (Number(last.age_s) || 0)) * 1000;
      const hid = last.outcome === 'HID';
      $('ai-result').classList.toggle('hid', hid);
      setText($('ai-result-kicker'), last.outcome === 'HIT' ? 'THE AI STRUCK' : hid ? 'THE AI FOUND NOTHING' : 'THE AI PASSED');
      setText($('ai-result-name'), last.target === SECTOR ? `${last.target} · YOUR SECTOR` : last.target);
      setText($('ai-result-sub'), last.outcome === 'HIT' ? `−${last.damage} HEALTH` : hid ? `${last.target} HID IN TIME — NO DAMAGE` : `${last.target} WAS ALREADY DARK`);
    }
    if (!last) aiResultUntil = 0;
    show($('ai-result'), !p && aiResultUntil > performance.now());
  }

  function tickAi(frozen) {
    const ai = state.ai || {};
    const p = ai.pending;
    if (p) {
      const secs = String(Math.ceil(U.countdown(p, frozen)));
      setText($('ai-target-count'), secs);
      setText($('ai-warn-count'), secs);
    }
    if (aiResultUntil && performance.now() >= aiResultUntil) { aiResultUntil = 0; show($('ai-result'), false); }
    const me = ai.mine || {};
    if (me.hidden && me.hidden_since) {
      const s = Math.max(0, (Date.now() - Date.parse(me.hidden_since)) / 1000);
      setText($('ai-hidden-time'), `HIDDEN FOR ${U.mmss(s)}`);
    }
  }

  function handleAiResult(msg) {
    if (msg.action === 'hide') {
      aiActing = null;
      setText($('ai-target-msg'), msg.ok ? '' : aiReason(msg.reason));
    } else if (msg.action === 'unhide') {
      aiActing = null;
      if (msg.ok) {
        const banner = $('banner-result');
        banner.textContent = `OUT OF HIDING — PAID ${msg.paid_text}`;
        banner.hidden = false;
        resultBanner = { until: performance.now() + RESULT_BANNER_MS };
      } else setText($('ai-hidden-msg'), aiReason(msg.reason));
    } else if (msg.action === 'release') {
      aiActing = null;
      const banner = $('banner-result');
      banner.textContent = msg.ok ? `${msg.sector} RELEASED FROM HIDING — WE PAID ${msg.paid_text}` : `RELEASE REFUSED — ${aiReason(msg.reason)}`;
      banner.hidden = false;
      resultBanner = { until: performance.now() + RESULT_BANNER_MS };
    }
    if (state) renderAi();
  }

  $('ai-hide-btn').addEventListener('click', () => {
    if ($('ai-hide-btn').disabled) return;
    aiActing = 'hide';
    $('ai-hide-btn').disabled = true;
    if (!socket.send({ type: 'ai_hide' })) { aiActing = null; $('ai-hide-btn').disabled = false; setText($('ai-target-msg'), 'NOT SENT — RECONNECTING'); }
  });
  $('ai-unhide-btn').addEventListener('click', () => {
    if ($('ai-unhide-btn').disabled) return;
    aiActing = 'unhide';
    $('ai-unhide-btn').disabled = true;
    setText($('ai-hidden-msg'), '');
    if (!socket.send({ type: 'ai_unhide' })) { aiActing = null; $('ai-unhide-btn').disabled = false; setText($('ai-hidden-msg'), 'NOT SENT — RECONNECTING'); }
  });
  $('ai-hidden-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ai-release]');
    if (!b || b.disabled) return;
    const code = b.dataset.aiRelease;
    const price = (state && state.ai && state.ai.release_text) || '';
    if (!confirm(`Release ${code} from hiding?\n\nYour sector pays ${price}. ${code}'s console unlocks at once.`)) return;
    aiActing = `release:${code}`;
    b.disabled = true;
    // 'target', not 'sector': a message naming another table is refused upstream.
    if (!socket.send({ type: 'ai_release', target: code })) { aiActing = null; b.disabled = false; }
  });

  function renderResources() {
    const host = $('resources');
    for (const row of host.children) {
      const key = row.dataset.key;
      const v = Number(mine.inventory[key]) || 0;
      const low = !!(mine.low && mine.low[key]);
      setText(row.querySelector('.res-val'), String(v));
      row.classList.toggle('low', low);
      show(row.querySelector('.res-low'), low);
    }
    const wf = mine.workforce || {};
    setText($('wf-avail'), String(wf.available ?? wf.active ?? 0));
    setText($('wf-total'), String(wf.total ?? 0));
    const extra = [];
    if (wf.injured > 0) extra.push(`INJURED ${wf.injured}`);
    if (wf.loaned > 0) extra.push(`LOANED OUT ${wf.loaned}`);
    if (wf.borrowed > 0) extra.push(`BORROWED ${wf.borrowed}`);
    // Brownout holds crew back without injuring anyone; say so.
    // The brownout's own hold, from the server — the old sum counted borrowed
    // workers twice and called an upgrade crew "held by the brownout" (audit ECO-09).
    const held = Number(wf.brownout_held ?? 0) || 0;
    if (held > 0 && mine.brownout) extra.push(`HELD BACK ${held} (BROWNOUT)`);
    setText($('wf-extra'), extra.join(' · '));
    show($('wf-extra'), extra.length > 0);
    $('wf-avail').classList.toggle('low', Number(wf.available) <= 0);
  }

  function renderUpkeep() {
    const delivery = mine.upkeep_delivery || mine.upkeep_per_round || {};
    const items = Object.entries(delivery).filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => `<span class="uk"><i>${(RES[k] || {}).glyph || ''}</i> ${v} ${(RES[k] || { name: k }).name}</span>`);
    const html = items.length ? items.join('<span class="uk-plus">+</span>') : '<span class="uk dim">NONE</span>';
    const host = $('upkeep-delivery');
    if (host.innerHTML !== html) host.innerHTML = html;

    // Brownout: half rations — show the full entitlement struck through beside it.
    const full = $('upkeep-full');
    if (mine.brownout) {
      const fullText = fmtRes(mine.upkeep_per_round, ' ');
      const fh = `<s>${esc(fullText)}</s> <em>HALF RATIONS</em>`;
      if (full.innerHTML !== fh) full.innerHTML = fh;
    }
    show(full, !!mine.brownout);

    // READY or SHORTFALL, from the tray's real stock — never COM's board.
    const status = $('upkeep-status');
    const short = mine.upkeep_short || {};
    const shortText = Object.entries(short).map(([k, v]) => `${v} ${(RES[k] || { name: k }).name}`).join(', ');
    const word = mine.upkeep_status || (shortText ? 'SHORTFALL' : 'READY');
    setText(status, word === 'SHORTFALL' && shortText ? `SHORTFALL — ${shortText} SHORT` : word);
    status.dataset.status = word;

    // The last charge (2026-10-05): the whole bill was paid, or none of it was
    // and the sector lost Health — once, for that round — in the spec's words.
    const res = $('upkeep-result');
    if (res) {
      const r = mine.last_upkeep;
      if (r) {
        setText(res, `ROUND ${r.round_number} · ${r.message}`);
        res.dataset.status = r.status;
      }
      show(res, !!r);
    }
  }

  // -- ROUND OUTPUT: a producing table generates its own stock, once a round --

  const OUTPUT_WORD = {
    already_generated: 'OUTPUT ALREADY GENERATED THIS ROUND',
    sector_dark: 'SECTOR DARK — NO OUTPUT',
    no_output_now: 'NO OUTPUT AVAILABLE THIS ROUND',
    no_output: 'THIS SECTOR HAS NO OUTPUT',
    frozen: 'CLOCKS FROZEN',
    output_automatic: 'OUTPUT IS AUTOMATIC IN THIS SCENARIO',
  };

  function fmtAdded(o) {
    return Object.entries(o || {}).filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => `+${v} ${(RES[k] || { name: k }).name}`).join(' ');
  }

  function generateOutput() {
    pendingTransferAction = 'output';
    socket.send({ type: 'generate_output' });
  }

  function renderOutput() {
    const ro = mine.round_output;
    show($('output-panel'), !!ro);
    if (!ro) return;
    const resKey = Object.keys(ro.base)[0];
    const resName = (RES[resKey] || { name: resKey }).name;
    setText($('output-round'), `ROUND ${state.period_number ?? ''}`);   // Round 0 is a number too (UI-14)
    setText($('output-amount'), ro.used ? fmtAdded(ro.added) : (fmtAdded(ro.amount) || `+0 ${resName}`));
    $('output-amount').classList.toggle('reduced', !ro.used && ro.reduced);
    const note = [];
    if (!ro.manual) note.push('GENERATED AUTOMATICALLY AT THE NEXT ROUND');
    else if (!ro.used && ro.reduced) {
      if (mine.brownout) note.push('BROWNOUT — OUTPUT HALVED');
      if (resKey === 'power' && ro.core_output < 100) note.push(`CORE AT ${ro.core_output}% — OUTPUT SCALED`);
      if (!Object.values(ro.amount).some((v) => v > 0)) note.push('NO OUTPUT THIS ROUND');
      if (!note.length) note.push(`ENTITLEMENT ${fmtAdded(ro.base)}`);
    }
    setText($('output-note'), note.join(' · '));
    show($('output-note'), note.length > 0);
    const btn = $('btn-generate');
    setText(btn, `GENERATE ${resName}`);
    show(btn, ro.manual && !ro.used);
    btn.disabled = !ro.available;
    show($('output-used'), ro.used);
  }

  // -- EMERGENCY RESTART: the way back on ------------------------------------

  const RS_BLOCK = {
    restart_running: 'RESTART ALREADY UNDER WAY',
    insufficient_stock: 'NOT ENOUGH STOCK FOR THE RESTART',
    insufficient_crew: 'NOT ENOUGH AVAILABLE WORKERS',
  };

  function emergencyRestart() { socket.send({ type: 'emergency_restart' }); }

  function renderRestart() {
    const r = mine && mine.emergency_restart;
    show($('restart-panel'), !!r);
    if (!r) return;
    const costText = Object.entries(r.cost)
      .map(([k, v]) => `${v} ${resName(k)}`).join(' · ');
    setText($('rs-health'), String(r.health_after));
    setText($('rs-cost'), costText);
    setText($('rs-crew'), `${r.workers_required} WORKER${r.workers_required === 1 ? '' : 'S'}, HELD UNTIL THE NEXT ROUND`);
    setText($('rs-have'), Object.keys(r.cost)
      .map((k) => `${ourStock(k)} ${resName(k)}`).concat(`${r.workers_available} AVAILABLE`).join(' · '));
    const shortText = Object.entries(r.short).map(([k, v]) => `${v} MORE ${resName(k)}`).join(' · ');
    setText($('rs-warn'), shortText ? `SHORT: ${shortText}` : '');
    show($('rs-warn'), !!shortText);
    $('btn-restart').disabled = !r.can_start;
    const blocked = r.blockers.length ? (RS_BLOCK[r.blockers[0]] || r.blockers[0]) : '';
    setText($('rs-blocked'), blocked);
    show($('rs-blocked'), !!blocked);
  }

  // -- GENERATOR: the one piece of infrastructure a table can buy ------------

  const GEN_BLOCK = {
    not_open_yet: 'UPGRADES OPEN ONCE LIVE PLAY BEGINS',
    sector_dark: 'SECTOR DARK — NO UPGRADE',
    upgrade_pending: 'UPGRADE ALREADY RUNNING',
    used_this_round: 'UPGRADE ALREADY USED THIS ROUND',
    at_maximum: 'GENERATOR AT MAXIMUM LEVEL',
    insufficient_parts: 'NOT ENOUGH PARTS',
    insufficient_crew: 'NOT ENOUGH AVAILABLE WORKERS',
    missing_support: 'WAITING FOR CROSS-SECTOR SUPPORT',
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 'S'}`;

  function startUpgrade() { socket.send({ type: 'generator_upgrade_start' }); }
  function cancelUpgrade() { socket.send({ type: 'generator_upgrade_cancel' }); }
  function confirmSupport() {
    const code = $('btn-gen-support').dataset.forSector;
    if (code) socket.send({ type: 'generator_support_confirm', for: code });
  }

  function renderGenerator() {
    const g = mine && mine.generator;
    show($('gen-panel'), !!g);
    renderSupportAsk();
    if (!g) return;

    setText($('gen-cap'), `L${g.level} / ${g.max_level}`);
    setText($('gen-level'), `L${g.level}`);
    setText($('gen-name'), g.level_name || '');
    setText($('gen-output'), `${g.output_now} / ROUND`);

    const pending = g.pending;
    show($('gen-pending'), !!pending);
    if (pending) {
      setText($('gen-p-level'), `L${pending.to_level}`);
      setText($('gen-p-crew'), `${plural(pending.workers_committed, 'WORKER')} · ${plural(pending.parts_spent, 'PART')} SPENT`);
      setText($('btn-gen-cancel'), `CANCEL UPGRADE — ${plural(g.cancel_parts_lost, 'PART')} LOST`);
    }

    // the offer, only when there is one to make
    const offer = !pending && g.next_level;
    show($('gen-next'), !!offer);
    if (offer) {
      setText($('gen-next-level'), `L${g.next_level} ${g.next_level_name} — ${g.output_next} / ROUND`);
      setText($('gen-cost'), `${plural(g.parts_required, 'PART')} · ${plural(g.workers_required, 'WORKER')}`);
      setText($('gen-have'), `${plural(g.parts_available, 'PART')} · ${plural(g.workers_available, 'WORKER')} AVAILABLE`);
      show($('gen-support-row'), !!g.support_from);
      if (g.support_from) {
        setText($('gen-support'), `${g.support_from} ${g.support_label} — ${g.support_confirmed ? 'CONFIRMED' : 'NOT CONFIRMED'}`);
        $('gen-support').classList.toggle('ok', !!g.support_confirmed);
      }
      // the sentence the table must read before it commits
      const warn = g.can_start
        ? `${plural(g.workers_after, 'WORKER')} WILL REMAIN. COMMITTED WORKERS CANNOT REPAIR FAULTS UNTIL THE NEXT ROUND.`
        : '';
      setText($('gen-warn'), warn);
      show($('gen-warn'), !!warn);
      const btn = $('btn-gen-start');
      btn.disabled = !g.can_start;
      setText(btn, `START UPGRADE — L${g.next_level}`);
    }

    const blocked = !pending && g.blockers.length ? (GEN_BLOCK[g.blockers[0]] || g.blockers[0]) : '';
    setText($('gen-blocked'), blocked);
    show($('gen-blocked'), !!blocked && !offer);
  }

  /**
   * The other generator asking us to sign off on its Level 5 step. It is a
   * signature, not stock: it lives beside the exchange queue as TECHNICAL
   * SUPPORT and never becomes a resource card.
   */
  function supportAsk() {
    for (const [c, s] of Object.entries((state && state.sectors) || {})) {
      if (c !== SECTOR && s && s.support_request) return { ask: s.support_request, code: c };
    }
    return null;
  }

  function renderSupportAsk() {
    const found = supportAsk();
    show($('gen-ask-panel'), !!found);
    if (!found) return;
    const { ask, code } = found;
    setText($('gen-ask-text'), `${code} NEEDS ${ask.label} TO REACH L${ask.to_level}. CONFIRMING COSTS YOU NOTHING BUT COMMITS THE CITY'S PARTS TO THEIR GENERATOR.`);
    $('btn-gen-support').dataset.forSector = code;
  }

  function sectorLabel(code) {
    const s = state.sectors && state.sectors[code];
    return String((s && s.name) || code).toUpperCase();
  }
  function resName(key) {
    return (RES[key] || { name: String(key).toUpperCase() }).name;
  }
  function ourStock(key) {
    if (!mine) return 0;
    const wf = mine.workforce || {};
    return key === 'workers'
      ? Number(wf.transferable ?? wf.active) || 0
      : Number((mine.inventory || {})[key]) || 0;
  }

  /**
   * A banner and a sound, once, when something new lands on this screen. It
   * offers the page; the player decides whether to leave what they are doing.
   */
  function notifyArrival(text) {
    const rules = state.transfer_rules || {};
    const el = $('banner-request');
    const html = `<span>${esc(text)}</span><button type="button" class="banner-act" data-goto-exchange>VIEW</button>`;
    if (el.dataset.sig !== html) { el.dataset.sig = html; el.innerHTML = html; }
    show(el, true);
    requestBannerUntil = performance.now() + REQUEST_BANNER_MS;
    if (rules.notify_supplier_with_sound !== false) U.playSting('chime');
  }

  // -- RESOURCE EXCHANGE: one card per journey (v20), one page for them ------

  /** "⚡ 1 POWER", "👤 2 WORKERS": the icon always with its word. */
  function movementItem(c) {
    const r = RES[c.resource] || { glyph: '', name: String(c.resource || '').toUpperCase() };
    const n = Number(c.amount) || 0;
    const name = c.resource === 'workers' ? (n === 1 ? 'WORKER' : 'WORKERS') : r.name;
    return `${r.glyph} ${n} ${name}`;
  }

  /** Before the supplier answers, who asked whom; after, where the goods go. */
  function movementRoute(c) {
    return c.stage === 'REQUEST' ? `${c.to} requests from ${c.from}` : `${c.from} → ${c.to}`;
  }

  /**
   * The word the card prints. The engine's own status names are untouched;
   * this is only what a player reads.
   */
  function rxStatus(c) {
    if (c.action_required) return 'NEEDS RESPONSE';
    switch (c.status) {
      case 'WAITING_FOR_SUPPLIER': return 'AWAITING OTHER SECTOR';
      case 'WAITING_FOR_TRN': case 'DELAYED': return 'WAITING TRN';
      case 'APPROVED': return 'PROCESSING';
      case 'DELIVERED': return 'COMPLETED';
      case 'DECLINED': case 'TRN_DECLINED': return 'DECLINED';
      case 'EXPIRED': return 'EXPIRED';
      case 'CANCELLED': return 'CANCELLED';
      default: return c.label;
    }
  }

  /**
   * WHOSE ASK IT IS — the page's direction, which is not the frame's. The
   * frame says which way the STOCK would travel, so while a supplier is still
   * deciding, its card reads OUTGOING there. A player means something simpler:
   * INCOMING is an ask that came to this table, OUTGOING is one it sent. A
   * transfer with no request behind it keeps the stock's direction, because
   * nobody asked for it.
   */
  function rxDirection(c) {
    if (c.kind !== 'journey') return c.direction;
    return c.from === SECTOR ? 'INCOMING' : 'OUTGOING';
  }

  /** Whose move it is. Never whether the move is a good one. */
  function rxWhose(c) {
    if (c.action_required) return 'YOUR RESPONSE IS REQUIRED';
    if (c.stage === 'REQUEST') return `${c.from} HAS NOT ANSWERED YET`;
    if (c.status === 'WAITING_FOR_TRN' || c.status === 'DELAYED') return 'TRANSPORT HAS NOT APPROVED YET';
    return '';
  }

  /** Three steps, always the same three, with the one it is on marked. */
  const RX_STEPS = ['SUPPLIER RESPONSE', 'TRANSPORT APPROVAL', 'DELIVERY'];
  function rxSteps(c) {
    const delivered = c.status === 'DELIVERED';
    const at = c.stage === 'REQUEST' ? 0 : c.stage === 'TRANSFER' ? 1 : 2;
    return `<div class="rx-steps">${RX_STEPS.map((n, i) => {
      const st = delivered || i < at ? 'done' : i > at ? 'next' : c.active ? 'now' : 'stopped';
      return `<span class="rx-step" data-step="${st}">${n}</span>`;
    }).join('')}</div>`;
  }

  /**
   * FULFILMENT FIGURES. What is in the tray, what would leave it, what would
   * be left, and what the next round asks for. Numbers only: whether to send
   * is the table's call and the screen does not have an opinion.
   */
  function rxFigures(c) {
    const have = ourStock(c.resource);
    const amount = Number(c.amount) || 0;
    const name = resName(c.resource);
    const need = c.resource === 'workers' ? 0
      : Number(((mine && mine.upkeep_delivery) || {})[c.resource]) || 0;
    const figs = [
      ['CURRENT STOCK', `${have} ${name}`],
      ['TRANSFER', `−${amount} ${name}`],
      ['REMAINING', `${have - amount} ${name}`],
    ];
    if (need > 0) figs.push(['NEXT UPKEEP', `${need} ${name}`]);
    return `<div class="rx-figs">${figs.map(([k, v]) =>
      `<span class="rx-fig"><i>${esc(k)}</i><b>${esc(v)}</b></span>`).join('')}</div>`;
  }

  /**
   * One card for the whole journey: the request's reference the whole way,
   * the words changing as it moves. The linked transfer is named underneath
   * once it exists, because that is the number on the paper chit.
   */
  function movementCard(c, { history = false } = {}) {
    const btns = [];
    if (!history && c.action_required) {
      btns.push(`<button type="button" class="primary" data-accept="${esc(c.id)}"${c.can_accept ? '' : ' disabled title="Not enough stock to send"'}>FULFILL</button>`);
      btns.push(`<button type="button" class="secondary" data-decline="${esc(c.id)}">DECLINE</button>`);
    }
    if (!history && c.can_withdraw) btns.push(`<button type="button" class="ghost" data-withdraw="${esc(c.id)}">WITHDRAW</button>`);
    const linked = c.transfer_id && c.transfer_id !== c.id ? `<div class="mv-link">Transfer ${esc(c.transfer_id)}${c.stage === 'TRANSFER' ? ' — chit with Transport' : ''}</div>` : '';
    const short = !history && c.action_required && !c.can_accept ? '<div class="mv-short">NOT ENOUGH STOCK TO SEND</div>' : '';
    const whose = history ? '' : rxWhose(c);
    const word = rxStatus(c);
    // How the age reads, and which stamp it counts from.
    const mode = history ? 'closed' : c.stage === 'REQUEST' ? (c.action_required ? 'received' : 'waiting') : 'trn';
    const since = mode === 'closed' || mode === 'trn' ? (c.updated_at || c.at) : c.at;
    return `<article class="rx-card mv-${c.kind} stage-${c.stage} dir-${rxDirection(c)}${c.action_required && !history ? ' act' : ''}" data-id="${esc(c.id)}" data-status="${esc(c.status)}" data-mode="${mode}" data-since="${esc(since || '')}">
        <div class="rx-top">
          <span class="rx-state" data-label="${esc(word)}">${esc(word)}</span>
          <span class="rx-id">${esc(c.id)}</span>
          <span class="rx-age"></span>
        </div>
        <div class="rx-line">
          <span class="rx-route">${esc(movementRoute(c))}</span>
          <span class="rx-item">${esc(movementItem(c))}</span>
        </div>
        ${rxSteps(c)}
        ${whose ? `<div class="rx-whose">${esc(whose)}</div>` : ''}
        ${!history && c.action_required ? rxFigures(c) : ''}
        ${short}${linked}
        ${btns.length ? `<div class="mv-btns">${btns.join('')}</div>` : ''}
        <div class="mv-msg" hidden></div>
      </article>`;
  }

  /** Transport's answer to AGR's freight-slot proposal. Both effects, or neither. */
  function slotCard(r) {
    return `<article class="rx-card mv-slot stage-SLOT dir-INCOMING act" data-id="${esc(r.id)}" data-status="${esc(r.status)}" data-mode="received" data-since="${esc(r.requested_at || '')}">
        <div class="rx-top"><span class="rx-state" data-label="AGR PROPOSAL">AGR PROPOSAL</span><span class="rx-id">${esc(r.id)}</span><span class="rx-age"></span></div>
        <div class="rx-line"><span class="rx-route">AGR → TRN</span><span class="rx-item">${esc(r.title)}</span></div>
        <div class="rx-slot-body">${esc(r.short_description || r.description || '')}</div>
        <div class="agr-sum">${agrLinesHtml('gain', 'GAIN', r.gain, (l) => l.text, agrAffectsText((r.affects || {}).gain))}${agrLinesHtml('trade', 'TRADE-OFF', r.trade_off, (l) => l.text, agrAffectsText((r.affects || {}).tradeoff))}</div>
        <div class="agr-rule">BOTH EFFECTS APPLY IF ACCEPTED.</div>
        <div class="mv-btns"><button type="button" class="primary" data-slot-accept="${esc(r.id)}">ACCEPT</button><button type="button" class="ghost" data-slot-decline="${esc(r.id)}">DECLINE</button></div>
        <div class="mv-msg" hidden></div>
      </article>`;
  }

  function bindMovement(host) {
    for (const b of host.querySelectorAll('[data-slot-accept]')) b.addEventListener('click', () => { pendingTransferAction = 'agr'; socket.send({ type: 'agr_slot_respond', id: b.dataset.slotAccept, accept: true }); });
    for (const b of host.querySelectorAll('[data-slot-decline]')) b.addEventListener('click', () => { pendingTransferAction = 'agr'; socket.send({ type: 'agr_slot_respond', id: b.dataset.slotDecline, accept: false }); });
    for (const b of host.querySelectorAll('[data-accept]')) b.addEventListener('click', () => acceptRequest(b.dataset.accept));
    for (const b of host.querySelectorAll('[data-decline]')) b.addEventListener('click', () => declineRequest(b.dataset.decline));
    for (const b of host.querySelectorAll('[data-withdraw]')) b.addEventListener('click', () => withdrawRequest(b.dataset.withdraw));
  }

  /** The one reading of the frame both pages count from. */
  function rxBuckets() {
    const mv = (state && state.movement) || { active: [], history: [], history_total: 0 };
    const active = mv.active;
    // AGR's freight-slot proposal (2026-10-04) is paperwork Transport must
    // answer, so it sits in the same NEEDS MY ACTION pile as a request.
    const slots = ((state && state.slot_requests) || []).filter((r) => r.action_required).map((r) => ({ ...r, kind: 'slot', stage: 'SLOT', at: r.requested_at }));
    const action = [...slots, ...active.filter((c) => c.action_required)];
    const rest = active.filter((c) => !c.action_required);
    return {
      mv,
      active,
      action,
      waiting: rest,
      waiting_trn: rest.filter((c) => c.status === 'WAITING_FOR_TRN' || c.status === 'DELAYED'),
      outgoing: rest.filter((c) => rxDirection(c) === 'OUTGOING'),
      approvals: ((state && state.transfer_queue && state.transfer_queue.items) || []),
      support: supportAsk() ? 1 : 0,
    };
  }

  /**
   * Sort: what this table must answer first, then the oldest wait, then the
   * newest. No request carries an expiry, so nothing is ranked by one.
   */
  const rxAt = (c) => Date.parse(c.at) || 0;
  function rxSort(list) {
    return list.slice().sort((a, b) =>
      (a.action_required === b.action_required ? 0 : a.action_required ? -1 : 1) || (rxAt(a) - rxAt(b)));
  }

  const RX_EMPTY = {
    ACTION: 'NOTHING NEEDS YOUR RESPONSE',
    INCOMING: 'NOTHING INCOMING',
    OUTGOING: 'NOTHING OUTGOING',
    WAITING: 'NOTHING WAITING FOR TRANSPORT',
    COMPLETED: 'NOTHING CLOSED YET',
  };

  // -- the deck ---------------------------------------------------------------

  const PAGES = ['overview', 'exchange', 'bigscreen'];

  function goto(p) {
    page = PAGES.includes(p) ? p : 'overview';
    // Comms' two pages exist for Comms alone: a stray hash or a stale button
    // cannot walk another table onto them.
    if (page === 'bigscreen' && SECTOR !== 'COM') page = 'overview';
    show($('columns'), page === 'overview');
    show($('exchange-page'), page === 'exchange');
    show($('bigscreen-page'), page === 'bigscreen');
    for (const btn of $('deck').querySelectorAll('[data-page]')) {
      const on = btn.dataset.page === page;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (page === 'exchange') { requestBannerUntil = 0; show($('banner-request'), false); }
    else closeRequestForm();
    if (state) { renderExchange(); renderQueue(); renderBroadcast(); renderIntel(); }
  }

  function setFilter(f) {
    if (!f) return;
    exchangeFilter = f;
    filterTouched = true;
    if (page !== 'exchange') { goto('exchange'); return; }
    if (state) { renderExchange(); renderQueue(); }
  }

  /** The badge counts only what this sector can resolve itself. */
  function renderDeck() {
    const b = rxBuckets();
    const n = b.action.length + b.approvals.length + b.support;
    const badge = $('deck-badge');
    setText(badge, String(n));
    show(badge, n > 0);
    $('deck-exchange').classList.toggle('needs', n > 0);
    setText($('deck-exchange-label'), state.transfer_queue ? 'TRANSFER CONTROL' : 'RESOURCE EXCHANGE');
  }

  // -- the NEW REQUEST form ---------------------------------------------------

  function qtyValue() { return Math.max(1, Math.min(9, Number($('tf-amt').value) || 1)); }

  function setQty(n) {
    const v = Math.max(1, Math.min(9, Number(n) || 1));
    $('tf-amt').value = String(v);
    setText($('qty-value'), String(v));
    $('qty-less').disabled = v <= 1;
    $('qty-more').disabled = v >= 9;
  }

  function openRequestForm() {
    modalOpen = true;
    show($('rx-modal'), true);
    setQty(1);
    $('tf-sector').focus();
  }

  function closeRequestForm() {
    modalOpen = false;
    show($('rx-modal'), false);
  }

  // -- the page ---------------------------------------------------------------

  /** ACTIVE cards under the chosen view, plus the dashboard's compact count. */
  function renderExchange() {
    const b = rxBuckets();
    const isTransport = !!state.transfer_queue;
    // Transport opens on the queue only it can clear, until it says otherwise —
    // unless Agriculture has put a freight-slot proposal in front of it, which
    // is Transport's to answer and would be hidden behind the approvals tab.
    if (!filterTouched && isTransport && exchangeFilter === 'ACTION' && !b.action.some((c) => c.kind === 'slot')) exchangeFilter = 'APPROVALS';
    if (!isTransport && exchangeFilter === 'APPROVALS') exchangeFilter = 'ACTION';

    setText($('rx-title'), isTransport ? 'TRANSFER CONTROL' : 'RESOURCE EXCHANGE');
    show($('rx-f-approvals'), isTransport);

    setText($('rx-n-action'), String(b.action.length + b.approvals.length));
    setText($('rx-n-waiting'), String(b.waiting.length));
    setText($('rx-n-outgoing'), String(b.outgoing.length));
    setText($('rx-n-history'), String(b.mv.history_total));
    for (const el of $('rx-summary').querySelectorAll('.rx-tile')) el.classList.toggle('on', el.dataset.filter === exchangeFilter);
    for (const el of $('rx-filters').querySelectorAll('button')) el.classList.toggle('on', el.dataset.filter === exchangeFilter);

    const history = exchangeFilter === 'COMPLETED';
    const list = history ? b.mv.history
      : exchangeFilter === 'ACTION' ? rxSort(b.action)
        : exchangeFilter === 'INCOMING' ? rxSort(b.active.filter((c) => rxDirection(c) === 'INCOMING'))
          : exchangeFilter === 'OUTGOING' ? rxSort(b.active.filter((c) => rxDirection(c) === 'OUTGOING'))
            : exchangeFilter === 'WAITING' ? rxSort(b.waiting_trn)
              : [];

    const host = $('rx-queue');
    show(host, exchangeFilter !== 'APPROVALS');
    const html = list.length
      ? list.map((c) => (c.kind === 'slot' ? slotCard(c) : movementCard(c, { history }))).join('')
      : `<div class="empty"><b>${RX_EMPTY[exchangeFilter] || 'NOTHING HERE'}</b><br>New requests appear here as they arrive.</div>`;
    if (host.dataset.sig !== html) { host.dataset.sig = html; host.innerHTML = html; bindMovement(host); }
    rxAges();

    // The dashboard's compact summary: how much is waiting, never the workflow.
    setText($('xs-action-n'), String(b.action.length));
    setText($('xs-waiting-n'), String(b.waiting_trn.length));
    setText($('xs-outgoing-n'), String(b.outgoing.length));
    setText($('xs-approvals-n'), String(b.approvals.length));
    show($('xs-approvals'), isTransport);
    setText($('xs-support-n'), String(b.support));
    show($('xs-support'), b.support > 0);

    // A new ask for OUR stock rings once, as it always did.
    const fresh = b.action.filter((c) => !inboxSeen.has(c.id));
    for (const c of b.action) inboxSeen.add(c.id);
    for (const id of [...inboxSeen]) if (!b.action.some((c) => c.id === id)) inboxSeen.delete(id);
    if (fresh.length) {
      const c = fresh[0];
      notifyArrival(`NEW RESOURCE REQUEST — ${sectorLabel(c.to)} REQUESTS ${c.amount} ${resName(c.resource)}`);
    }

    // The other five sectors, for the request form.
    const sel = $('tf-sector');
    const others = Object.keys(state.sectors).filter((c) => c !== SECTOR);
    if (sel.dataset.keys !== others.join(',')) {
      sel.dataset.keys = others.join(',');
      sel.innerHTML = others.map((c) => `<option value="${c}">${U.SECTOR_GLYPH[c] || ''} ${c}</option>`).join('');
    }
  }

  /** mm:ss since a stamp; hours only when it has come to that. */
  function agoText(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    const mm = String(Math.floor(s / 60) % 60).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  const RX_AGE_WORD = { received: 'Received', waiting: 'Waiting', trn: 'Waiting for TRN', closed: 'Updated' };
  /** Ages tick on the card, not through a rebuild: a pressed button stays put. */
  function rxAges() {
    for (const card of $('rx-queue').children) {
      const since = card.dataset && card.dataset.since;
      if (!since) continue;
      const t = agoText(since);
      const mode = card.dataset.mode;
      const tail = mode === 'received' || mode === 'closed' ? ' ago' : '';
      setText(card.querySelector('.rx-age'), t ? `${RX_AGE_WORD[mode] || 'Waiting'} ${t}${tail}` : '');
    }
  }

  /**
   * INJURED WORKERS — every sector, when it has one. The target is Medical
   * Bay and there is nothing to choose; only Medical can do the healing.
   */
  function renderInjured() {
    const wf = (mine && mine.workforce) || {};
    const injured = Number(wf.injured) || 0;
    const mineHealing = (state.healing || []).filter((h) => h.status === 'WAITING_FOR_MED');
    show($('injured-panel'), injured > 0 || mineHealing.length > 0);
    if (injured <= 0 && !mineHealing.length) return;

    const unclaimed = Number(state.unclaimed_injured) || 0;
    setText($('injured-count'), String(injured));
    setText($('injured-num'), String(injured));
    setText($('injured-unclaimed'), String(unclaimed));

    const recent = (state.healing || []).slice(0, 6);
    const html = recent.map((h) => `<div class="heal-row st-${esc(h.status)}">
        <span class="h-worker">${esc(h.worker_label)}</span>
        <span class="h-target">→ MEDICAL BAY</span>
        <span class="h-status">${esc(TRANSFER_WORD[h.status] || h.status)}</span>
      </div>`).join('');
    const host = $('heal-list');
    if (host.dataset.sig !== html) { host.dataset.sig = html; host.innerHTML = html; }

    const btn = $('btn-heal-request');
    btn.disabled = unclaimed <= 0;
    btn.title = unclaimed <= 0 ? 'Every injured worker is already with Medical' : 'Ask Medical Bay to heal one worker';
  }

  /**
   * MED HEALING QUEUE — Medical only. The server sends this to nobody else, so
   * no other screen can render a HEAL control.
   */
  function renderHealing() {
    const q = state.healing_queue;
    show($('healing-panel'), !!q);
    if (!q) return;
    const full = q.used >= q.capacity;
    const left = Math.max(0, q.remaining !== undefined ? q.remaining : q.capacity - q.used);
    setText($('healing-cap'), `${q.used} / ${q.capacity} USED · ${left} LEFT`);
    $('healing-cap').classList.toggle('warn', full);

    const items = q.items || [];
    const html = items.map((h, i) => {
      const gone = h.still_injured === false;
      const blocked = full || !q.can_heal || gone;
      return `<div class="q-row${gone ? ' blocked' : ''}">
          <span class="q-n">${i + 1}.</span>
          <span class="q-text">${esc(sectorLabel(h.sector))} · ${esc(h.worker_label)}${gone ? ' · NO LONGER INJURED' : ''}</span>
          <button type="button" class="q-stamp" data-heal="${esc(h.id)}"${blocked ? ' disabled' : ''}
            title="${gone ? 'This worker is no longer injured' : full ? 'No heals left this round' : !q.can_heal ? 'Medical is dark' : 'Heal this worker'}">HEAL</button>
          <button type="button" class="q-chit" data-hdecline="${esc(h.id)}">DECLINE</button>
        </div>`;
    }).join('') || `<div class="empty">Queue empty.</div>`;
    const host = $('healing');
    if (host.dataset.sig !== html) {
      host.dataset.sig = html;
      host.innerHTML = html;
      for (const b of host.querySelectorAll('[data-heal]')) b.addEventListener('click', () => healWorker(b.dataset.heal));
      for (const b of host.querySelectorAll('[data-hdecline]')) b.addEventListener('click', () => declineHealing(b.dataset.hdecline));
    }

    const fresh = items.filter((h) => !healSeen.has(h.id));
    for (const h of items) healSeen.add(h.id);
    for (const id of [...healSeen]) if (!items.some((h) => h.id === id)) healSeen.delete(id);
    if (fresh.length) notifyArrival(`HEALING REQUEST — ${sectorLabel(fresh[0].sector)} ${fresh[0].worker_label}`);
  }

  // -- the city big screen: COM controls it; everyone else reads it on the wall --
  //
  // A table's console shows local truth. The city's reported board lives on
  // the shared big screen, and only COM gets the editor here: six rows of
  // inputs (a draft the frame must not clobber mid-keystroke), the
  // announcement form, and one line saying what is on the wall right now.
  // Any other sector sees just a nudge that an announcement exists.

  const BOARD_KEYS = ['power', 'water', 'med', 'parts'];
  /*
    The board's CARDS, and only the cards. Two fixed things live here and
    neither touches what is sent: the order the six cards are laid out in
    (POW/WTR, MED/TRN, AGR/COM, two to a row), and the order the four inputs
    are read in inside a card (power, water above parts, medical). The payload
    is still built from BOARD_KEYS, so rearranging a card cannot change a
    single value that reaches the server.
  */
  const BOARD_CARDS = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];
  const BOARD_CELLS = ['power', 'water', 'parts', 'med'];
  let boardBuilt = false;

  function saveBoardRow(code) {
    const values = {};
    for (const k of BOARD_KEYS) {
      const el = $(`bc-${code}-${k}`);
      if (el && el.value !== '') values[k] = Number(el.value);
    }
    pendingTransferAction = 'broadcast';
    // 'row', not 'sector': a sector message naming another table is refused upstream.
    socket.send({ type: 'com_board_set', row: code, values });
  }

  function publishAnnouncement() {
    pendingTransferAction = 'broadcast';
    // FALSE TELEMETRY (2026-10-06): PUBLISH CORRECTION is this same message with the alert's id as
    // hidden metadata. The words are COM's; the id is what withdraws the alert.
    const payload = { type: 'com_announce', headline: $('bc-head').value, message: $('bc-msg').value };
    if (correctionFor) payload.correction_for = correctionFor.id;
    socket.send(payload);
  }

  function clearAnnouncement() {
    pendingTransferAction = 'broadcast';
    correctionFor = null;
    renderCorrectionMode();
    socket.send({ type: 'com_announce_clear' });
  }

  /** COM pressed PREPARE CORRECTION on a private card: the server marks it and hands over the words to edit. */
  function handlePrepareResult(msg) {
    if (!msg.ok) {
      transientMsg('broadcast-msg', msg.reason === 'com_telemetry_unavailable' ? 'CORRECTION UNAVAILABLE — TELEMETRY OFFLINE' : 'CORRECTION UNAVAILABLE', 'bad', 5000);
      return;
    }
    correctionFor = { id: msg.id, code: msg.fault_code, sector: msg.target_sector };
    $('bc-head').value = msg.headline || '';
    $('bc-msg').value = msg.message || '';
    goto('bigscreen');
    renderCorrectionMode();
    $('bc-msg').focus();
  }

  /** The editor says what it is doing: a plain broadcast, or a correction that will withdraw an alert. */
  function renderCorrectionMode() {
    const on = !!correctionFor;
    const btn = $('bc-publish');
    if (btn) btn.textContent = on ? 'PUBLISH CORRECTION' : 'PUBLISH';
    const line = $('bc-correction');
    if (line) {
      setText(line, on ? `CORRECTION FOR ${correctionFor.code} — publishing tells the city; the alert stays on ${correctionFor.sector}'s console until the round ends` : '');
      show(line, on);
    }
  }

  function freshWord(f) { return f || 'NOT UPDATED'; }

  /** The six cards in the order the Big Screen spec lays them out, plus any the scenario adds. */
  function boardOrder(rows) {
    const have = Object.keys(rows);
    return BOARD_CARDS.filter((c) => have.includes(c)).concat(have.filter((c) => !BOARD_CARDS.includes(c)));
  }

  function renderBroadcast() {
    const b = state.broadcast;
    const editable = !!(b && b.editable && b.rows);
    // Everyone but COM: a nudge towards the wall, never the words.
    show($('banner-city'), !!(b && !editable && b.announcement_active));
    // The page belongs to Comms, and the deck only offers it to Comms.
    show($('deck-bigscreen'), editable);
    if (!editable) return;

    // The round the ROOM is in, which is the sector frame's own number and not
    // the board's round stamp. The counter is the wall's rule verbatim: a
    // sector counts as published once its row carries a round stamp.
    setText($('bc-round'), state.round_number === undefined ? '—' : `R${state.round_number}`);
    const codes = boardOrder(b.rows);
    setText($('bc-reports'), `REPORTS ${codes.filter((c) => b.rows[c].round !== null).length}/${codes.length}`);

    const host = $('bc-rows');
    if (!boardBuilt || host.children.length !== codes.length) {
      boardBuilt = true;
      host.innerHTML = codes.map((code) => {
        const row = b.rows[code];
        // Two by two, so four figures read as four figures rather than a strip
        // to scan. Nothing else is on the card: no health, no bar, no name.
        const cells = BOARD_CELLS.map((k) => `<label class="bc-cell"><span class="bc-glyph">${U.GLYPH[k]}</span><input type="number" min="0" step="1" id="bc-${code}-${k}" value="${row[k] ?? ''}" placeholder="—" aria-label="${code} ${k}"></label>`).join('');
        return `<div class="bc-card" data-code="${code}">
            <span class="bc-code">${U.SECTOR_GLYPH[code] || ''} ${code}</span>
            <span class="bc-cells">${cells}</span>
            <span class="bc-foot">
              <b class="bc-tag">--</b>
              <button type="button" class="bc-save" data-save="${code}">PUBLISH</button>
            </span>
          </div>`;
      }).join('');
      for (const btn of host.querySelectorAll('[data-save]')) btn.addEventListener('click', () => saveBoardRow(btn.dataset.save));
    }
    for (const code of codes) {
      const row = b.rows[code];
      const el = host.querySelector(`[data-code="${code}"]`);
      if (!el) continue;
      /*
        The round this card's report was filed in — R1 — or -- when COMM has
        never filed one. It is the row's own stamp, so it holds still while the
        room moves on: a POW report filed in Round 1 reads R1 in Round 2 until
        COMM publishes a newer one. How stale it has become is the tag's
        colour, and its title for anyone who wants the word.
      */
      const tag = el.querySelector('.bc-tag');
      const n = row.report_round_number;
      setText(tag, n === null || n === undefined ? '--' : `R${n}`);
      tag.dataset.fresh = row.freshness;
      tag.title = freshWord(row.freshness);
    }

    // What the wall says right now — the compact preview.
    const a = b.announcement;
    show($('bc-ann'), !!a);
    if (a) {
      setText($('bc-ann-head'), a.headline);
      setText($('bc-ann-msg'), a.message);
      setText($('bc-ann-meta'), `ON THE WALL · ROUND ${a.round_number} · ${freshWord(a.freshness)}`);
      $('bc-ann').dataset.fresh = a.freshness;
    }
    show($('bc-ann-none'), !a);
    $('bc-clear').disabled = !a;
    renderFocus(b);
  }

  /**
   * SECTOR FOCUS. Six buttons and a countdown. The countdown is the server's
   * — the page never starts a timer of its own, so a reconnect mid-focus
   * shows what is really left and an expired focus is simply not there.
   */
  function renderFocus(b) {
    const host = $('bc-focus');
    if (!host) return;
    const codes = Object.keys(b.rows || {});
    if (!focusBuilt && codes.length) {
      focusBuilt = true;
      host.innerHTML = codes.map((code) =>
        `<button type="button" class="bc-focus-btn" data-focus="${code}">${U.SECTOR_GLYPH[code] || ''} ${code}</button>`).join('');
      for (const btn of host.querySelectorAll('[data-focus]')) {
        btn.addEventListener('click', () => {
          pendingTransferAction = 'focus';
          // 'focus', not 'sector': naming another table in a sector message
          // is refused upstream, exactly as the board save works around.
          socket.send({ type: 'com_sector_focus', focus: btn.dataset.focus });
        });
      }
    }
    const f = b.focus || null;
    show($('bc-focus-now'), !!f);
    if (f) {
      setText($('bc-focus-sector'), f.sector);
      setText($('bc-focus-left'), `${Math.max(0, Math.ceil(f.remaining_s))}s`);
    }
    for (const btn of host.querySelectorAll('[data-focus]')) {
      btn.classList.toggle('on', !!f && f.sector === btn.dataset.focus);
    }
  }

  // -- AGR: the round's three interventions -------------------------------------
  //
  // Three cards, dealt by the server once per round, to AGR alone.
  // This screen never rolls anything: a refresh shows the same three. One
  // SELECT opens a target choice where the card needs one, then CONFIRM.

  let focusBuilt = false;   // the six focus buttons are built once

  let agrPick = null;       // { card, target } while AGR is confirming

  /*
    AGR CARD UI v3 (2026-10-04). A decision card is read in three seconds:
    the title, the pick if one is needed, then ONE block of two columns —
    GAIN and TRADE-OFF — each line leading with the sector and the number,
    its timing under it in the standard words. The lines come from the server
    already derived from the card's effect data (lib/agr-copy.js); this side
    only writes the table's current pick into them.
  */
  const TIMING_LABEL = { NOW: 'NOW', IMMEDIATE: 'NOW', THIS_ROUND: 'THIS ROUND', UNTIL_ROUND_END: 'UNTIL ROUND END', NEXT_UPKEEP: 'NEXT UPKEEP', NEXT_2_UPKEEPS: 'NEXT 2 UPKEEPS', NEXT_ROUND: 'NEXT ROUND', MIXED: 'NOW + NEXT UPKEEP' };
  const WHO_LABEL = { CHOSEN: 'CHOSEN SECTOR', LOWEST: 'LOWEST SECTOR', ALL: 'ALL SECTORS', RANDOM2: '2 RANDOM SECTORS' };
  const RES_SHORT = { power: 'POWER', water: 'WATER', med: 'MED', parts: 'PARTS' };
  /** The timing of a line, in the standard short words. */
  function timingWord(t) { return TIMING_LABEL[t] || String(t || '').replace(/_/g, ' '); }
  const signedN = (n) => `${Number(n) < 0 ? '−' : '+'}${Math.abs(Number(n) || 0)}`;
  const resShort = (k) => RES_SHORT[k] || String(k || '').toUpperCase();

  /** One summary line with the table's current pick written into it. */
  function agrLineText(card, line, pick) {
    const sector = pick && pick.sector ? pick.sector : (card.ties && card.ties.length === 1 ? card.ties[0] : null);
    const resource = pick && pick.resource ? pick.resource : null;
    const who = line.who === 'CHOSEN' ? (sector || WHO_LABEL.CHOSEN)
      : line.who === 'LOWEST' ? (sector || WHO_LABEL.LOWEST)
        : (WHO_LABEL[line.who] || line.who);
    let what = String(line.what || '');
    if (what.includes('{CACHE}')) {
      const list = card.choices || {};
      what = what.replace('{CACHE}', resource && list[resource] !== undefined
        ? `${signedN(list[resource])} ${resShort(resource)}`
        : `ONE OF ${Object.entries(list).map(([k, v]) => `${signedN(v)} ${resShort(k)}`).join(' · ')}`);
    }
    if (what.includes('{RES}')) what = what.replace('{RES}', resource ? resShort(resource) : 'CHOSEN RESOURCE');
    return `${who} ${what}`;
  }

  /** Who a half of the card AFFECTS, as the label says it: "POW · MED", "ALL SECTORS", the pick once made. */
  function agrAffectsText(tokens, card, pick) {
    const sector = pick && pick.sector ? pick.sector : (card && card.ties && card.ties.length === 1 ? card.ties[0] : null);
    return (tokens || []).map((t) => (t === 'CHOSEN' || t === 'LOWEST') ? (sector || WHO_LABEL[t]) : (WHO_LABEL[t] || t)).join(' · ');
  }

  /** One column of the block: its label and who it affects, then each line as number-first text over its timing. */
  function agrLinesHtml(cls, label, lines, textOf, affects) {
    const rows = (lines || []).map((l) => `<div class="agr-sum-line"><span class="agr-sum-what">${esc(textOf(l))}</span>${l.when ? `<span class="agr-sum-when">${esc(timingWord(l.when))}</span>` : ''}</div>`).join('');
    return `<div class="agr-sum-col ${cls}"><span class="agr-sum-label">${label}${affects ? `<span class="agr-sum-affects"> — AFFECTS ${esc(affects)}</span>` : ''}</span>${rows || '<div class="agr-sum-line"><span class="agr-sum-what">—</span></div>'}</div>`;
  }

  /** The card's one GAIN / TRADE-OFF block. Rendered once per card, after any selector. */
  function agrSummary(card, pick) {
    const aff = card.affects || {};
    return `<div class="agr-sum">${agrLinesHtml('gain', 'GAIN', card.gain, (l) => agrLineText(card, l, pick), agrAffectsText(aff.gain, card, pick))}${agrLinesHtml('trade', 'TRADE-OFF', card.trade_off, (l) => agrLineText(card, l, pick), agrAffectsText(aff.tradeoff, card, pick))}</div>`;
  }

  /** What the decision did, per sector — AGR's own result, kept until the next round deals. */
  function renderAgrResult(a) {
    const host = $('agr-result');
    if (!host) return;
    const r = a && a.last_result;
    if (!r || !r.sectors) { show(host, false); host.innerHTML = ''; return; }
    const html = `<div class="agr-result-title">DECISION RESULT — ${esc(r.title)}</div>${Object.entries(r.sectors).map(([code, lines]) =>
      `<div class="agr-result-row"><span class="agr-result-sector">${esc(code)}</span><span class="agr-result-lines">${lines.map((l) => esc(l)).join(' · ')}</span></div>`).join('')}`;
    if (host.dataset.sig !== html) { host.dataset.sig = html; host.innerHTML = html; }
    show(host, true);
  }

  /** The selector's first option, so the block names a real pick from the first frame of the review. */
  function agrDefaultTarget(card) {
    if (card.target === 'sector' && card.sectors && card.sectors.length) return { sector: card.sectors[0] };
    if (card.ties && card.ties.length > 1) return { sector: card.ties[0] };
    if (card.target === 'resource_type') { const k = Object.keys(card.choices || {})[0]; return k ? { resource: k } : {}; }
    return {};
  }

  const noticeAck = $('agr-notice-ack');
  if (noticeAck) noticeAck.addEventListener('click', () => socket.send({ type: 'agr_acknowledge_notice' }));

  function agrStart(card) {
    agrPick = { card, target: agrDefaultTarget(card) };
    socket.send({ type: 'agr_select', card: card.id });
    renderAgr();
  }

  function agrConfirm() {
    if (!agrPick) return;
    pendingTransferAction = 'agr';
    const target = Object.keys(agrPick.target).length ? agrPick.target : null;
    socket.send({ type: 'agr_activate', card: agrPick.card.id, target });
  }

  function agrCancel() { agrPick = null; renderAgr(); }

  /** The one compact row a card with a choice gets, labelled with the card's own word (SEND TO, STABILISE, SUPPORT, RESOURCE). */
  function agrTargetPicker(card) {
    const pick = agrPick && agrPick.card.id === card.id ? agrPick.target : {};
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${label}</option>`;
    if (card.target === 'sector' || (card.ties && card.ties.length > 1)) {
      const list = card.target === 'sector' ? (card.sectors || []) : card.ties;
      const label = card.target_label || (card.target === 'sector' ? 'SELECT TARGET' : 'SUPPORT');
      return `<div class="agr-target"><span class="tf-label">${esc(label)}</span>
        <select id="agr-target">${list.map((c) => opt(c, `${U.SECTOR_GLYPH[c] || ''} ${c}`, pick.sector)).join('')}</select></div>`;
    }
    if (card.target === 'resource_type') {
      return `<div class="agr-target"><span class="tf-label">${esc(card.target_label || 'RESOURCE')}</span>
        <select id="agr-target">${Object.entries(card.choices || {}).map(([k, v]) => opt(k, `+${v} ${resName(k)}`, pick.resource)).join('')}</select></div>`;
    }
    if (card.target === 'worker') {
      return `<div class="agr-target warn">No eligible non-injured worker. Injured workers are healed by Medical Bay.</div>`;
    }
    return '';
  }

  function renderAgr() {
    const a = state.agr_cards;
    show($('agr-panel'), !!a);
    if (!a) return;
    setText($('agr-round'), `ROUND ${a.round_number}`);
    setText($('agr-cap'), a.used ? (a.consequences_active ? 'DECISION CONFIRMED — LOCKED UNTIL NEXT ROUND' : 'INTERVENTION USED — LOCKED UNTIL NEXT ROUND') : '3 RANDOM CARDS · CHOOSE 1');
    $('agr-cap').classList.toggle('warn', !!a.used);
    setText($('agr-instruction'), a.message);
    $('agr-panel').classList.toggle('used', !!a.used);

    // THE ONE-TIME NOTICE. Modal, AGR only, until acknowledged.
    // The one-time notice never stacks over the DARK curtain (UI-18): it waits for the lights.
    show($('agr-notice'), !!a.notice && statusWord(mine) !== 'DARK');
    renderAgrResult(a);

    /*
      AGR DECISIONS (2026-10-04). Before the mechanic's round the card is the
      teaching card: title, summary, SELECT. From that round it is an
      operational decision, laid out to be read in three seconds: the header,
      the title, two sentences, the selector when the card needs one, then ONE
      GAIN / TRADE-OFF block that follows the pick — never repeated. The
      confirmation step adds one line, BOTH EFFECTS APPLY IF CONFIRMED, and
      the card's own verb on the button. A proposal waiting on Transport locks
      the other two cards and says so; the server refuses them regardless,
      this just stops the table pressing a button that cannot work.
    */
    const live = !!a.consequences_active;
    const pending = a.pending || null;
    const host = $('agr-cards');
    const html = (a.offered || []).map((card) => {
      const isUsed = a.used && a.selected === card.id;
      const isPending = pending && pending.card === card.id;
      const locked = (a.used && a.selected !== card.id) || (pending && !isPending);
      const confirming = agrPick && agrPick.card.id === card.id && !a.used && !pending;
      const needs = !live && card.target ? `<span class="agr-needs">${card.target === 'sector' ? 'CHOOSE A SECTOR' : card.target === 'resource_type' ? 'CHOOSE A RESOURCE' : 'CHOOSE A WORKER'}</span>` : '';
      const head = live
        ? `<div class="agr-head"><span class="agr-kicker">AGR · OPERATIONAL DECISION</span><span class="agr-risk risk-${esc(String(card.risk || 'LOW').toLowerCase())}">${esc(card.risk || 'LOW')} TRADE-OFF</span></div>`
        : '';
      // The one summary: the same block in every state of the card, placed
      // after the selector when there is one, so it can name the pick.
      const summary = live ? agrSummary(card, confirming ? agrPick.target : null) : '';
      const cond = live && card.requires === 'TRN' ? '<div class="agr-cond">NEEDS TRANSPORT\'S AGREEMENT — ANSWERED ON ITS CONSOLE</div>' : '';
      const body = isPending
        ? `${summary}${cond}<div class="agr-pending"><b>PENDING TRN APPROVAL</b><span>Transport is reviewing the freight-slot arrangement.</span></div>`
        : confirming
          ? `${agrTargetPicker(card)}${summary}${cond}
            ${live ? '<div class="agr-rule">BOTH EFFECTS APPLY IF CONFIRMED.</div>' : ''}
            <div class="agr-btns"><button type="button" class="primary" data-confirm>${esc(live ? (card.action_label || 'CONFIRM DECISION') : 'CONFIRM — ACTIVATE')}</button><button type="button" class="ghost" data-cancel>${live ? 'BACK' : 'CANCEL'}</button></div>`
          : `${summary}${cond}<button type="button" class="agr-select${isUsed ? ' on' : ''}" data-pick="${card.id}"${a.used || pending ? ' disabled' : ''}>${isUsed ? (live ? 'CONFIRMED' : 'USED') : locked ? 'LOCKED' : (live ? 'REVIEW' : 'SELECT')}</button>`;
      return `<div class="agr-card cat-${card.category}${isUsed ? ' used' : locked ? ' locked' : ''}${confirming ? ' confirming' : ''}${isPending ? ' pending' : ''}${live ? ' decision' : ''}">
          ${head}
          <div class="agr-title">${esc(card.title)}</div>
          <div class="agr-summary">${esc(live ? (card.short_description || card.summary) : card.summary)}</div>
          ${needs}
          ${body}
        </div>`;
    }).join('') || '<div class="empty">No cards dealt for this round yet.</div>';
    if (host.dataset.sig !== html) {
      host.dataset.sig = html;
      host.innerHTML = html;
      for (const btn of host.querySelectorAll('[data-pick]')) {
        btn.addEventListener('click', () => agrStart(a.offered.find((c) => c.id === btn.dataset.pick)));
      }
      // The GAIN line follows the pick as it is made.
      const sel = host.querySelector('#agr-target');
      if (sel) {
        sel.addEventListener('change', () => {
          if (!agrPick) return;
          agrPick.target = agrPick.card.target === 'resource_type' ? { resource: sel.value } : { sector: sel.value };
          renderAgr();
        });
      }
      const confirm = host.querySelector('[data-confirm]');
      if (confirm) {
        confirm.addEventListener('click', () => {
          const sel = $('agr-target');
          if (sel && agrPick) {
            const card = agrPick.card;
            agrPick.target = card.target === 'resource_type' ? { resource: sel.value } : { sector: sel.value };
          }
          agrConfirm();
        });
      }
      const cancel = host.querySelector('[data-cancel]');
      if (cancel) cancel.addEventListener('click', agrCancel);
    }
  }

  // -- faults -----------------------------------------------------------------

  function makeFaultRow(f) {
    const row = document.createElement('div');
    row.className = `fault-row sev-${f.severity}`;
    row.dataset.code = f.code;
    row.innerHTML =
      `<span class="fr-code">${esc(f.code)}</span>` +
      `<span class="fr-sev"><i>${U.severityPips(f.severity)}</i> ${U.severityName(f.severity)}</span>` +
      (f.time_critical ? '<span class="fr-tc">TIME-CRITICAL</span>' : '') +
      `<span class="fr-name">${esc(f.name)}</span>`;
    row.addEventListener('click', () => selectFault(f.code));
    return row;
  }

  function renderFaultList() {
    const host = $('fault-list');
    const faults = mine.faults || [];
    const previouslySelected = selected;
    // Where the open fault sat BEFORE this frame reorders the rows, so that
    // when it vanishes (resolved/cleared) the card moves to its neighbour.
    const removedIndex = selected
      ? Array.prototype.findIndex.call(host.children, (r) => r.dataset.code === selected) : -1;
    const seen = new Set();

    faults.forEach((f, i) => {
      seen.add(f.code);
      localLock.delete(f.code); // server truth for the lockout arrived with this frame
      let row = faultRows.get(f.code);
      if (!row) { row = makeFaultRow(f); faultRows.set(f.code, row); }
      if (host.children[i] !== row) host.insertBefore(row, host.children[i] || null);
      const cls = `fault-row sev-${f.severity}${f.code === selected ? ' selected' : ''}${f.paused ? ' paused' : ''}`;
      if (row.className !== cls) row.className = cls;
      setText(row.querySelector('.fr-name'), f.name);
    });
    for (const [code, row] of faultRows) {
      if (!seen.has(code)) {
        row.remove();
        faultRows.delete(code);
        draft.delete(code);
        consecutive.delete(code);
        localLock.delete(code);
        opened.delete(code);
      }
    }

    setText($('fault-count'), String(faults.length));
    show($('fault-empty'), faults.length === 0);

    // Selection: keep it; if it vanished (resolved/cleared) move to the next one;
    // a lone fault opens itself. Several faults with nothing open: the team picks.
    if (selected && !seen.has(selected)) {
      selected = null;
      if (faults.length) {
        const idx = Math.min(Math.max(removedIndex, 0), faults.length - 1);
        selectFault(faults[idx].code);
      }
    } else if (!selected && faults.length === 1) {
      selectFault(faults[0].code);
    }
    if (previouslySelected !== selected) {
      for (const [c, row] of faultRows) row.classList.toggle('selected', c === selected);
    }
    show($('fault-pick'), !selected && faults.length > 1);
  }

  function renderCard() {
    const card = $('card');
    const f = selectedFault();
    if (!f) {
      show(card, false);
      consoleFor = null;
      return;
    }
    show(card, true);
    const sev = `sev-${f.severity}`;
    if (card.dataset.sev !== sev) {
      card.classList.remove('sev-1', 'sev-2', 'sev-3');
      card.classList.add(sev);
      card.dataset.sev = sev;
    }
    setText($('card-sev'), `${U.severityPips(f.severity)} ${U.severityName(f.severity)}${f.time_critical ? ' · TIME-CRITICAL' : ''}`);
    setText($('card-code'), f.code);
    setText($('card-name'), String(f.name || '').toUpperCase());
    setText($('card-flavour'), f.flavour || '');
    // How urgent: the bleed, in the room's words. A fault the facilitator paused says so.
    const rate = Number(f.decay_per_min) || 0;
    setText($('card-decay'), f.paused ? 'DECAY PAUSED' : rate > 0 ? `DECAY −${rate} HEALTH / MIN` : 'NO DECAY');
    $('card-decay').classList.toggle('paused', !!f.paused);
    // What it pays, before the team commits. Never the units.
    show($('card-reward'), !!(f.reward && f.reward.text) && !f.resolved);
    if (f.reward && f.reward.text) setText($('card-reward-text'), f.reward.text);
    // FAULT REWARDS v2: what this table has armed on the card, and a STABILISER holding its decay.
    const armedWords = (f.armed || []).map((a) => (a === 'reserve_crew' ? 'RESERVE CREW ARMED' : 'REPAIR KIT ARMED'));
    if (f.stabilised) armedWords.push('STABILISED');
    show($('card-armed'), armedWords.length > 0 && !f.resolved);
    setText($('card-armed'), armedWords.join(' · '));
    // The wrong-code count (v17.3): what counts towards the lock, never a short tray or crew.
    setText($('card-attempts'), `ATTEMPTS ${Number(f.wrong_code_attempts ?? f.attempts) || 0}`);
    renderReadiness(f);

    // Console: switch drafts only when the selected fault changes.
    const input = $('code-input');
    const select = $('workers-select');
    const avail = Math.max(0, Number((mine.workforce || {}).available) || 0);
    if (consoleFor !== f.code) {
      consoleFor = f.code;
      const d = draft.get(f.code) || {};
      input.value = d.code || '';
      draft.set(f.code, d);
      select.dataset.avail = '';
    }
    const d = draft.get(f.code) || {};
    if (select.dataset.avail !== String(avail)) {
      select.dataset.avail = String(avail);
      const opts = [];
      for (let n = 0; n <= avail; n += 1) opts.push(`<option value="${n}">${n}</option>`);
      select.innerHTML = opts.join('');
      const want = d.workers !== undefined ? Number(d.workers) : 1;
      select.value = String(Math.min(avail, Math.max(0, want)));
      d.workers = select.value;
      draft.set(f.code, d);
    }
    updateConsole(f);
  }

  /**
   * REPAIR READINESS — the tray is ready or it is not; crew is on the card or
   * not. The exact materials and minimum crew stay in the binder, unless the
   * scenario is in training mode and the frame carries them.
   */
  function renderReadiness(f) {
    const ready = f.materials_ready !== false;
    const m = $('rd-materials');
    m.dataset.ok = ready ? 'yes' : 'no';
    setText($('rd-materials-word'), ready ? '✓ READY' : '⚠ NOT READY');
    const assigned = Number($('workers-select').value || 0) > 0;
    const w = $('rd-workers');
    w.dataset.ok = assigned ? 'yes' : 'no';
    setText($('rd-workers-word'), assigned ? '✓ ASSIGNED' : '⚠ NONE ASSIGNED');
    show($('rd-hint'), !ready);
    const tr = $('rd-training');
    if (f.requirements) {
      const mats = Object.entries(f.requirements.materials || {}).map(([k, v]) => `${v} ${resName(k)}`).join(', ') || 'none';
      setText(tr, `TRAINING MODE · CREW ${f.requirements.crew} · MATERIALS ${mats}`);
    }
    show(tr, !!f.requirements);
  }

  // -- TACTICAL OPPORTUNITIES (fault rewards v2): stored tokens, spent when it makes sense --
  // A token's USE button is live only when the open card can take it: RESERVE
  // CREW and the REPAIR KIT arm an unresolved card for its next attempt, SECOND
  // CHANCE needs a rejected code on it, the STABILISER a decaying one.

  const TOKEN_USE = {
    RESERVE_CREW: (f) => (f && !f.resolved && !(f.armed || []).includes('reserve_crew') ? null : 'OPEN A FAULT CARD FIRST'),
    EMERGENCY_REPAIR_KIT: (f) => (f && !f.resolved && !(f.armed || []).includes('repair_kit') ? null : 'OPEN A FAULT CARD FIRST'),
    SECOND_CHANCE: (f) => (f && f.second_chance_available ? null : 'NEEDS A REJECTED CODE ON THE OPEN CARD'),
    STABILISER: (f) => (f && !f.resolved && Number(f.decay_per_min) > 0 && !f.stabilised ? null : 'OPEN A DECAYING FAULT CARD FIRST'),
  };

  function renderTokens() {
    const o = mine.opportunities || { tokens: [], used: [] };
    const tokens = o.tokens || [];
    show($('tokens-block'), tokens.length > 0);
    setText($('tokens-count'), String(tokens.length));
    if (!tokens.length) { $('tokens').dataset.sig = ''; $('tokens').innerHTML = ''; return; }
    const f = selectedFault();
    const groups = new Map();
    for (const t of tokens) { const g = groups.get(t.token) || { ...t, n: 0 }; g.n += 1; groups.set(t.token, g); }
    const html = [...groups.values()].map((g) => {
      const why = (TOKEN_USE[g.token] || (() => 'NOT USABLE'))(f);
      return `<div class="token"><div class="token-head"><b>${esc(g.label)}</b>${g.n > 1 ? ` <span class="token-n">×${g.n}</span>` : ''}</div>` +
        `<div class="token-effect">${esc(g.effect || '')}</div>` +
        `<button type="button" data-use="${esc(g.token)}"${why ? ' disabled' : ''} title="${esc(why || g.timing || '')}">${esc(g.use || 'USE')}</button>` +
        `${why ? `<div class="token-why">${esc(why)}</div>` : ''}</div>`;
    }).join('');
    const host = $('tokens');
    if (host.dataset.sig !== html) {
      host.dataset.sig = html;
      host.innerHTML = html;
      for (const b of host.querySelectorAll('[data-use]')) b.addEventListener('click', () => useToken(b.dataset.use));
    }
  }

  function useToken(token) {
    const f = selectedFault();
    socket.send({ type: 'opportunity_use', token, fault_code: f ? f.code : null });
  }

  function handleOpportunityResult(msg) {
    if (msg.ok) {
      const word = { armed: 'ARMED FOR THIS REPAIR', rejection_forgiven: 'REJECTION FORGIVEN — IT DOES NOT COUNT TOWARD THE LOCK', decay_blocked: 'DECAY BLOCKED FOR ONE MINUTE' }[msg.effect] || 'USED';
      transientMsg('tokens-msg', `${String(msg.token || '').replace(/_/g, ' ')} — ${word}`, 'ok', 6000);
      return;
    }
    const why = {
      no_token: 'NO SUCH TOKEN', fault_required: 'OPEN A FAULT CARD FIRST', already_armed: 'ALREADY ARMED ON THIS FAULT',
      nothing_to_forgive: 'NO REJECTED CODE TO FORGIVE', no_decay: 'THIS FAULT IS NOT DECAYING', already_stabilised: 'ALREADY STABILISED',
      no_parts_to_reduce: 'THIS REPAIR NEEDS NO PARTS',
    };
    transientMsg('tokens-msg', why[msg.reason] || String(msg.reason || 'REFUSED').toUpperCase().replace(/_/g, ' '), 'bad');
  }

  function updateConsole(f) {
    if ($('rd-workers').dataset.ok !== (Number($('workers-select').value || 0) > 0 ? 'yes' : 'no')) renderReadiness(f);
    const lock = lockRemaining(f);
    const dark = statusWord(mine) === 'DARK';
    const disabled = lock > 0 || dark || !!state.paused || state.mode === 'ENDED';
    const input = $('code-input');
    const select = $('workers-select');
    const btn = $('submit-btn');
    if (lastDisabled !== disabled) {
      input.disabled = disabled;
      select.disabled = disabled;
      btn.disabled = disabled;
      const wasLocked = lastDisabled === true;
      lastDisabled = disabled;
      if (!disabled && wasLocked) input.focus();
    }
    $('console').classList.toggle('locked', lock > 0);

    const msgEl = $('console-msg');
    let cls = '';
    let text = '';
    if (state.mode === 'ENDED') {
      cls = 'bad'; text = 'SIMULATION ENDED — THE FINAL STATE STANDS';
    } else if (consoleNote && performance.now() < consoleNote.until) {
      cls = 'bad'; text = consoleNote.text;
    } else if (dark) {
      cls = 'bad'; text = 'SECTOR IS DARK — CONSOLE DISABLED';
    } else if (lock > 0) {
      cls = 'locked'; text = `CONSOLE LOCKED ${U.mmss(lock)}`;
    } else {
      let v = verdict.get(f.code);
      // The verdict that caused a lockout is spent once the lock clears.
      if (v && v.locked_until_s) { verdict.delete(f.code); v = null; }
      if (v && !v.accepted) {
        cls = 'bad';
        switch (v.reason) {
          case 'invalid_code':           text = 'RESOLUTION REJECTED'; break;
          case 'insufficient_crew':      text = 'INSUFFICIENT CREW'; break;
          case 'invalid_workers':        text = 'WORKER ASSIGNMENT INVALID'; break;
          case 'insufficient_resources': text = 'MATERIALS NOT READY — CHECK YOUR BINDER'; break;
          // Driven by an empty valid_codes array, never by the fault code (§3).
          case 'no_procedure':  text = 'NO MATCHING PROCEDURE — VERIFY THIS ALERT · Stop entering codes. Log it, tell COM, then work the faults you can repair.'; break;
          case 'sector_dark':   text = 'SECTOR IS DARK'; break;
          case 'locked':        text = 'CONSOLE LOCKED'; break;
          case 'unknown_fault': text = 'FAULT NO LONGER ACTIVE'; break;
          default:              text = 'RESOLUTION REJECTED';
        }
      }
    }
    if (msgEl.textContent !== text) msgEl.textContent = text;
    const mcls = `console-msg ${cls}`;
    if (msgEl.className !== mcls) msgEl.className = mcls;
  }

  // -- right column -----------------------------------------------------------

  function renderCity() {
    if (SECTOR !== 'COM') return;
    setText($('delay-note'), state.full_telemetry ? 'FULL TELEMETRY' : '60s DELAY');
    const host = $('city');
    for (const [code, s] of Object.entries(state.sectors)) {
      if (code === SECTOR) continue;
      let row = cityRows.get(code);
      if (!row) {
        row = document.createElement('div');
        row.className = 'city-row';
        row.innerHTML =
          `<div class="c-top"><span class="c-name">${U.SECTOR_GLYPH[code] || ''} ${esc(s.name)}</span>` +
          `<span class="c-val"><b class="c-int"></b> <span class="c-status"></span></span></div>` +
          `<div class="bar"><i></i></div><div class="c-faults" hidden></div>`;
        cityRows.set(code, row);
        host.appendChild(row);
      }
      const value = Math.round(s.integrity);
      setText(row.querySelector('.c-int'), `${value}%`);
      const word = statusWord(s);
      const st = row.querySelector('.c-status');
      setText(st, word);
      st.dataset.status = word;
      const bar = row.querySelector('.bar');
      const cls = `bar ${U.integrityClass(value)}`;
      if (bar.className !== cls) bar.className = cls;
      bar.firstElementChild.style.width = `${Math.max(0, Math.min(100, value))}%`;
      // COM alone sees which faults are live elsewhere — the asymmetry engine.
      const fh = row.querySelector('.c-faults');
      const faults = (s.faults || []).map((f) =>
        `<span class="c-fault sev-${f.severity}" title="${esc(f.name)}">${esc(f.code)} ${U.severityPips(f.severity)}</span>`).join('');
      if (fh.innerHTML !== faults) fh.innerHTML = faults;
      show(fh, !!faults);
    }
  }

  /**
   * A facilitator notice addressed to THIS table shows as a banner. City-wide
   * announcements are the wall's; a table reads them there.
   */
  function renderNotice() {
    const a = (state.announcements || []).find((n) => n.sector === SECTOR);
    const el = $('banner-notice');
    setText(el, a ? `NOTICE TO ${SECTOR}: ${a.text}` : '');
    show(el, !!a);
  }

  function effectLabel(e) {
    // A City Event names its own effect for the table (2026-10-06), in the standard short timing words.
    if (e.player_label) return e.player_label;
    switch (e.kind) {
      case 'no_production': return 'NO ROUND OUTPUT';
      case 'trn_capacity':  return 'TRANSPORT CAPACITY REDUCED';
      case 'com_blind':     return 'TELEMETRY OFFLINE';
      // a worker lent to another table (an AGR decision) reads as the loan it is, not as a bonus
      case 'extra_workers': return Number(e.delta) < 0 ? 'WORKER ON LOAN' : 'EXTRA WORKER';
      default:              return String(e.kind || 'EFFECT').toUpperCase().replace(/_/g, ' ');
    }
  }

  function renderEffects() {
    const list = (state.effects || []).filter((e) => e.target === SECTOR || e.target === 'ALL');
    const host = $('effects');
    const html = list.map((e) =>
      `<div class="effect" data-id="${esc(e.id)}"><span>${effectLabel(e)}</span>` +
      `<b class="clock ef-clock">${e.cycles_remaining !== undefined && e.remaining_s == null ? esc(`${e.cycles_remaining} ROUND${e.cycles_remaining === 1 ? '' : 'S'}`) : ''}</b></div>`).join('');
    if (host.dataset.sig !== html) { host.dataset.sig = html; host.innerHTML = html; }
    show($('effects-panel'), list.length > 0);
  }

  /**
   * RESOURCE APPROVAL QUEUE — Transport only. The server sends this to nobody
   * else, so no other screen can render an APPROVE control. Transfers waiting
   * on us, the approvals left this round, and the two gates before approval:
   * the paper chit in our hand, and the supplier still holding the goods.
   */
  /** "Waiting 27s" / "Waiting 1m 12s": elapsed, in words — never a clock. */
  function elapsedText(since) {
    const t = Date.parse(since);
    if (!Number.isFinite(t)) return '';
    const secs = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (secs < 60) return `Waiting ${secs}s`;
    const m = Math.floor(secs / 60); const r = secs % 60;
    return m < 60 ? `Waiting ${m}m ${r}s` : `Waiting ${Math.floor(m / 60)}h ${m % 60}m`;
  }

  /** "💧 1 WATER", "👤 1 WORKER" — the icon always with its word. */
  function itemText(t) {
    const r = RES[t.resource] || { glyph: '', name: String(t.resource || '').toUpperCase() };
    const n = Number(t.amount) || 0;
    const name = t.resource === 'workers' ? (n === 1 ? 'WORKER' : 'WORKERS') : r.name;
    return `${r.glyph} ${n} ${name}`;
  }

  /** What the tray can honestly say about the paper chit. */
  function chitWord(q, t) {
    if (q.requires_chit === false) return { word: 'CHIT: NOT REQUIRED', state: 'off' };
    return t.chit_confirmed ? { word: 'CHIT: READY', state: 'ready' } : { word: 'CHIT: CHECK REQUIRED', state: 'check' };
  }

  function renderQueue() {
    const q = state.transfer_queue;
    // Transport's queue is a view of the exchange page, not a second panel.
    show($('queue-panel'), !!q && exchangeFilter === 'APPROVALS');
    if (!q) return;
    const cap = Math.max(0, Number(q.capacity) || 0);
    const used = Math.max(0, Number(q.used) || 0);
    const full = used >= cap;
    const left = Math.max(0, (q.remaining !== undefined ? q.remaining : cap - used));
    const period = String(q.basis || 'round').toUpperCase();

    // The allowance: dots you can count, then the words.
    const dots = Array.from({ length: cap }, (_, i) => (i < used ? '●' : '○')).join(' ');
    setText($('queue-dots'), dots);
    setText($('queue-cap'), `${used} OF ${cap} USED`);
    setText($('queue-left'), full ? 'APPROVAL CAPACITY REACHED' : `${left} LEFT THIS ${period}`);
    $('queue-cap').classList.toggle('warn', full);
    $('queue-left').classList.toggle('warn', full);
    $('queue-dots').classList.toggle('warn', full);
    // The allowance again in the page's own header, so it is readable from
    // every view of TRANSFER CONTROL.
    setText($('rx-cap-used'), `${used} / ${cap} USED`);
    setText($('rx-cap-left'), full ? 'CAPACITY REACHED' : `${left} LEFT THIS ${period}`);
    $('rx-cap').classList.toggle('warn', full);
    show($('rx-cap'), true);

    const items = q.items || [];
    setText($('queue-count'), String(items.length));
    if (queueConfirm && !items.some((t) => t.id === queueConfirm.id)) queueConfirm = null;

    const host = $('queue');
    const seen = new Set();
    const needsChit = q.requires_chit !== false;
    items.forEach((t, i) => {
      seen.add(t.id);
      let card = queueRows.get(t.id);
      if (!card) {
        card = document.createElement('article');
        card.className = 'q-card';
        card.innerHTML =
          `<div class="q-top"><span class="q-n"></span><span class="q-route"></span><span class="q-ref"></span><span class="q-wait"></span></div>` +
          `<div class="q-item"></div>` +
          `<div class="q-chit-line"><span class="q-chitword"></span><span class="q-why" hidden></span></div>` +
          `<div class="q-actions">` +
          `<button type="button" class="q-chit tertiary">CONFIRM CHIT</button>` +
          `<button type="button" class="q-no secondary">DECLINE</button>` +
          `<button type="button" class="q-stamp primary">APPROVE</button></div>` +
          `<div class="q-confirm" hidden></div>` +
          `<div class="q-msg" hidden></div>`;
        card.querySelector('.q-chit').addEventListener('click', () => confirmChit(t.id, card.dataset.chit !== 'yes'));
        card.querySelector('.q-stamp').addEventListener('click', () => { queueConfirm = { id: t.id, kind: 'approve' }; renderQueue(); });
        card.querySelector('.q-no').addEventListener('click', () => { queueConfirm = { id: t.id, kind: 'decline' }; renderQueue(); });
        queueRows.set(t.id, card);
      }
      if (host.children[i] !== card) host.insertBefore(card, host.children[i] || null);
      card.dataset.since = t.created_at || t.requested_at || '';
      card.dataset.chit = t.chit_confirmed ? 'yes' : 'no';
      card.dataset.id = t.id;
      // Consecutive cards on one route read as a group; each stays its own request.
      const prev = items[i - 1];
      const sameRoute = !!(prev && prev.from === t.from && prev.to === t.to);
      card.classList.toggle('grouped', sameRoute);

      setText(card.querySelector('.q-n'), `#${String(i + 1).padStart(2, '0')}`);
      setText(card.querySelector('.q-route'), `${t.from} → ${t.to}`);
      // The reference the two tables are holding: the request, not this transfer's own id.
      setText(card.querySelector('.q-ref'), t.journey_id || t.id);
      setText(card.querySelector('.q-wait'), elapsedText(card.dataset.since));
      setText(card.querySelector('.q-item'), itemText(t));
      card.classList.toggle('workers', t.resource === 'workers');

      const chit = chitWord(q, t);
      const chitEl = card.querySelector('.q-chitword');
      setText(chitEl, chit.word);
      chitEl.dataset.state = chit.state;

      const chitBtn = card.querySelector('.q-chit');
      show(chitBtn, needsChit);
      chitBtn.classList.toggle('on', !!t.chit_confirmed);
      setText(chitBtn, t.chit_confirmed ? 'CHIT ✓ IN HAND' : 'CONFIRM CHIT');
      chitBtn.title = t.chit_confirmed ? 'The signed paper chit is in your hand — click to withdraw' : 'Confirm the signed paper chit is in your hand';

      // APPROVE, and the one reason it is off.
      const btn = card.querySelector('.q-stamp');
      const chitMissing = needsChit && !t.chit_confirmed;
      const shortStock = t.supplier_ok === false;
      const why = !q.can_stamp ? 'TRANSPORT DARK'
        : full ? 'APPROVAL CAPACITY REACHED'
          : chitMissing ? 'CHIT REQUIRED'
            : shortStock ? 'SUPPLIER SHORT OF STOCK' : '';
      btn.disabled = !!why;
      btn.title = why || 'Approve this transfer — stock moves now';
      btn.setAttribute('aria-disabled', why ? 'true' : 'false');
      const whyEl = card.querySelector('.q-why');
      setText(whyEl, why);
      show(whyEl, !!why);
      card.classList.toggle('blocked', shortStock);

      // The inline "are you sure?" — short, on the card, one at a time.
      const confirming = queueConfirm && queueConfirm.id === t.id ? queueConfirm.kind : null;
      const box = card.querySelector('.q-confirm');
      show(card.querySelector('.q-actions'), !confirming);
      show(box, !!confirming);
      if (confirming) {
        const html = confirming === 'approve'
          ? `<div class="q-ask">APPROVE TRANSFER?</div><div class="q-ask-route">${esc(t.from)} → ${esc(t.to)}</div><div class="q-ask-item">${esc(itemText(t))}</div>` +
            `<div class="q-ask-btns"><button type="button" class="secondary" data-cancel>CANCEL</button><button type="button" class="primary" data-go="approve">CONFIRM APPROVAL</button></div>`
          : `<div class="q-ask">DECLINE TRANSFER?</div>` +
            `<div class="q-ask-btns"><button type="button" class="secondary" data-cancel>CANCEL</button><button type="button" class="danger" data-go="decline">CONFIRM DECLINE</button></div>`;
        if (box.dataset.sig !== html) {
          box.dataset.sig = html;
          box.innerHTML = html;
          box.querySelector('[data-cancel]').addEventListener('click', () => { queueConfirm = null; renderQueue(); });
          box.querySelector('[data-go]').addEventListener('click', () => (confirming === 'approve' ? approveTransfer(t.id) : declineTransfer(t.id)));
          box.querySelector('[data-go]').focus();
        }
      } else if (box.dataset.sig) { box.dataset.sig = ''; box.innerHTML = ''; }
    });
    for (const [id, card] of queueRows) {
      if (!seen.has(id)) { card.remove(); queueRows.delete(id); }
    }
    const waiting = Number(q.awaiting_acceptance) || 0;
    const noteHtml = !items.length
      ? `<div class="empty" data-empty><b>NO PENDING APPROVALS</b><br>New transfer requests will appear here.${waiting ? ` ${waiting} request${waiting === 1 ? '' : 's'} not yet answered by a supplier.` : ''}</div>`
      : !q.can_stamp ? '<div class="empty warn" data-empty>TRANSPORT DARK — CANNOT APPROVE</div>' : '';
    let note = host.querySelector('[data-empty]');
    if (noteHtml) {
      if (!note) { host.insertAdjacentHTML('beforeend', noteHtml); }
      else if (note.outerHTML !== noteHtml) { note.outerHTML = noteHtml; }
    } else if (note) note.remove();

    // Transport is told when something new needs it, the same as a supplier is.
    const fresh = items.filter((t) => !queueSeen.has(t.id));
    for (const t of items) queueSeen.add(t.id);
    for (const id of [...queueSeen]) if (!items.some((t) => t.id === id)) queueSeen.delete(id);
    if (fresh.length) {
      const t = fresh[0];
      notifyArrival(`TRANSFER WAITING — ${t.from} → ${t.to}, ${t.amount} ${resName(t.resource)}`);
    }
  }

  function renderIntel() {
    const intel = state.intel;
    // Intelligence reads on the overview, beside the city feed, and nothing
    // here publishes: taking any of it to the city is a decision made on the
    // Big Screen page.
    if (!intel) return;
    show($('intel-degraded'), !!intel.degraded);
    // FALSE TELEMETRY (2026-10-06): COM's private TELEMETRY ANOMALY cards, above the file. PREPARE
    // CORRECTION opens the existing broadcast editor with the words ready; nothing here publishes.
    const when = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');
    const cards = (intel.anomalies || []).map((a) => {
      const done = a.publication_status === 'CITY NOTIFIED';
      return `<div class="intel-anomaly${done ? ' done' : ''}" data-id="${esc(a.id)}">
        <div class="ia-head"><b>${esc(a.title)}</b><span class="ia-status">${esc(a.publication_status)}</span></div>
        <div class="ia-row"><span>AFFECTED SECTOR</span><b>${esc(a.affected_sector)}</b></div>
        <div class="ia-row"><span>FAULT</span><b>${esc(a.fault_code)} · ${esc(a.fault_name)}</b></div>
        <div class="ia-row"><span>VERIFICATION</span><b class="ia-verdict">${esc(a.verification_result)}</b></div>
        <div class="ia-row"><span>TIME DETECTED</span><b>${esc(when(a.detected_at))}</b></div>
        <div class="ia-note">${esc(done ? 'TELEMETRY CORRECTION PUBLISHED — the alert clears when the round ends' : a.instruction)}</div>
        ${done ? '' : `<button type="button" class="primary ia-prepare" data-prepare="${esc(a.id)}">${a.prepared ? 'EDIT CORRECTION' : 'PREPARE CORRECTION'}</button>`}
      </div>`;
    }).join('');
    const rows = (intel.items || []).map((i) => {
      const unknown = String(i.value).toUpperCase() === 'UNKNOWN';
      return `<div class="intel-row${unknown ? ' unknown' : ''}"><span class="i-label">${esc(i.label || i.key)}</span><b class="i-val">${esc(i.value)}</b></div>`;
    }).join('');
    const html = (cards + rows) || '<div class="empty">No intelligence on file.</div>';
    const host = $('intel');
    if (host.innerHTML !== html) {
      host.innerHTML = html;
      for (const b of host.querySelectorAll('[data-prepare]')) {
        b.addEventListener('click', () => { pendingTransferAction = 'broadcast'; socket.send({ type: 'false_alert_prepare', id: b.dataset.prepare }); });
      }
    }
  }

  function renderResolved() {
    const list = (mine.recently_resolved || []).slice().reverse();
    show($('resolved-block'), list.length > 0);
    // RESOLVED by the team; CLEARED by the facilitator.
    const html = list.map((f) => `<div class="resolved-row"><span>${esc(f.code)}</span><span class="r-name">${esc(f.name)}</span><span class="r-st">${esc(f.status === 'RESOLVED' || !f.status ? 'RESOLVED' : f.status)}${f.reward_claimed ? ` · REWARD CLAIMED${f.reward && f.reward.result_text ? `: ${esc(f.reward.result_text)}` : ''}` : ''}</span></div>`).join('');
    const host = $('resolved');
    if (host.innerHTML !== html) host.innerHTML = html;
  }

  // -- local tick: countdown text nodes only ---------------------------------

  function tick() {
    if (!state || !mine) return;
    const frozen = !!state.frozen;

    // THE ROUND TIMER: the admin's clock for this round, read-only here. It is
    // measured from the server's end time, so a refresh changes nothing; at
    // 00:00 it stops and shows it. Upkeep falls due on the round.
    const rc = U.countdown(state.round_clock, frozen);
    const expired = !!state.round_clock && state.round_clock.status === 'expired';
    setText($('hdr-round-clock'), U.mmss(rc));
    setUrgency($('hdr-round-clock'), rc, !!state.round_clock && !!state.round_clock.running && !frozen);
    $('hdr-round-clock').classList.toggle('expired', expired);
    // The Council's clock, counted from the server's end time like the round timer.
    setText($('banner-council-clock'), U.mmss(U.countdown(state.council_clock, frozen)));

    // The open card's console: the lockout count and the verdict.
    const f = selectedFault();
    if (f) updateConsole(f);

    // Alert: full-screen for its first seconds, then a persistent banner.
    if (alertSeen) {
      const age = alertSeen.age + (performance.now() - alertSeen.at) / 1000;
      const full = alertSeen.full && age < (alertSeen.fullS || ALERT_FULL_S);
      show($('alert-full'), full);
      show($('banner-alert'), !full);
    }

    // AI ATTACKS (2026-12-08): the warning counts from the server's end time; the result card retires by itself.
    tickAi(frozen);

    // CITY EVENTS (2026-10-06): the wash collapses by itself; the glow and banner stay with the frame.
    if (cityTakeover && performance.now() >= cityTakeover.until) { cityTakeover = null; show($('city-takeover'), false); }

    // Result banner expiry.
    if (resultBanner && performance.now() > resultBanner.until) {
      resultBanner = null;
      show($('banner-result'), false);
    }

    // The inbound-request banner retires; the card itself stays until answered.
    if (requestBannerUntil && performance.now() > requestBannerUntil) {
      requestBannerUntil = 0;
      show($('banner-request'), false);
    }

    // TRN queue waiting times, and the exchange cards' ages.
    for (const card of queueRows.values()) setText(card.querySelector('.q-wait'), elapsedText(card.dataset.since));
    if (page === 'exchange') rxAges();

    // Effects with a running clock.
    const effects = (state.effects || []);
    for (const el of $('effects').children) {
      const e = effects.find((x) => x.id === el.dataset.id);
      if (!e || e.remaining_s == null) continue;
      setText(el.querySelector('.ef-clock'), U.mmss(U.countdown({ running: true, remaining_s: e.remaining_s }, frozen)));
    }
  }

  init();
})();
