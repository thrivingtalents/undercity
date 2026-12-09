/* HAVEN-9 — the facilitator's command centre (Admin v16).
 *
 * UNDERSTAND → DECIDE → INTERVENE. The frame from the server is the whole
 * truth; this file only decides what to show first. OVERVIEW is the default:
 * session state, NEEDS ATTENTION, six observational sector cards, five
 * system summaries and a short activity feed. EVENTS
 * runs the scenario, CITY SYSTEMS inspects authoritative state, DEBRIEF
 * looks back. A change to authoritative state — a health value, a tray, a
 * worker, a forced approval — goes through askOverride(): current → proposed,
 * a reason, and one ADMIN_OVERRIDE audit event on the server.
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const U = window.Haven9;
  const CTX = U.context();
  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('token') || '';

  const RESOURCES = ['power', 'water', 'parts', 'med'];
  const RES_NAME = { power: 'POWER', water: 'WATER', parts: 'PARTS', med: 'MEDICAL', workers: 'WORKERS' };
  const ANNOUNCE_PRESETS = [
    'Core output dropping. Council convenes in 10 minutes.',
    'Upkeep suspended this round.',
    'Core output dropping to 60 percent.',
    'Continuity Order due in 5 minutes.',
    'Transport capacity reduced — expect transfer delays.',
    'All sectors: report status to Council.',
  ];
  const ALERT_PRESETS = [
    { title: '⚠ CORE INSTABILITY DETECTED', subtitle: 'CORE OUTPUT FALLING' },
    { title: 'CORE OUTPUT', subtitle: '', big: '60%' },
    { title: 'COUNCIL SUMMONED', subtitle: 'CHIEFS + LIAISONS REPORT IMMEDIATELY' },
    { title: 'CONTINUITY ORDER REQUIRED', subtitle: '', big: '05:00' },
    { title: 'ROLLING BLACKOUT INITIATED', subtitle: 'ALL SECTORS AT RISK' },
    { title: 'BIOLOGICAL BREACH DETECTED', subtitle: 'TUNNEL 7' },
  ];
  const LOG_KINDS = {
    FAULTS: ['fault', 'resolve', 'lockout', 'clear', 'open', 'reward'],
    TRANSFERS: ['transfer'],
    RESOURCES: ['cycle', 'output', 'core'],
    WORKERS: ['injury'],
    ADMIN: ['override', 'announce', 'pause', 'status', 'event', 'council', 'order', 'blackout', 'round', 'phase'],
  };
  const REQ_WORD = { REQUESTED: 'WAITING FOR SUPPLIER', TRANSFER_CREATED: 'SUPPLIER ACCEPTED', DECLINED_BY_SUPPLIER: 'DECLINED', CANCELLED: 'CANCELLED', EXPIRED: 'EXPIRED' };
  const TR_WORD = { PENDING_TRN_APPROVAL: 'WAITING FOR TRN', APPROVED: 'APPROVED BY TRN', DELIVERED: 'DELIVERED', DECLINED_BY_TRN: 'TRN DECLINED', CANCELLED: 'CANCELLED', EXPIRED: 'EXPIRED' };
  const HEAL_WORD = { WAITING_FOR_MED: 'WAITING FOR MEDICAL', HEALED: 'HEALED', DECLINED_BY_MED: 'DECLINED BY MEDICAL', CANCELLED: 'CANCELLED', EXPIRED: 'EXPIRED' };

  // -- token gate ---------------------------------------------------------------

  if (!TOKEN) {
    $('token-gate').classList.remove('hidden');
    $('token-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const t = $('token-input').value.trim();
      if (!t) return;
      params.set('token', t);
      location.search = params.toString();
    });
    return;
  }

  let state = null;
  let content = null;
  let urls = null;
  let view = 'overview';
  const sub = { events: 'faults', systems: 'transfers', debrief: 'log' };
  let faultView = 'active';
  let faultDebug = false;
  let drawerSector = null;
  let drawerAdmin = false;
  let logFilter = 'ALL';
  let attnAll = false;
  let lastConfigJson = null;
  let debriefData = null;
  let pendingOverride = null;

  // -- transport ----------------------------------------------------------------

  const qs = () => `session=${encodeURIComponent(CTX.session)}&token=${encodeURIComponent(TOKEN)}`;

  fetch(`/api/content?${qs()}`)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('forbidden'))))
    .then((data) => {
      content = data;
      urls = data.urls;
      buildStatics();
      renderInjects();
      if (state) render(state);
    })
    .catch(() => {
      $('injects').innerHTML = '<div class="hint">Content unavailable — check the token in the URL.</div>';
    });

  const socket = U.connect({
    hello: { type: 'hello', role: 'control', session: CTX.session, token: TOKEN },
    onState: render,
    onStatus: (status) => {
      $('conn').dataset.status = status;
      $('conn-text').textContent = status === 'live' ? 'LIVE' : status === 'stale' ? 'DELAYED'
        : status === 'ended' ? 'SESSION ENDED' : status === 'refused' ? 'NOT AUTHORISED' : 'RECONNECTING';
    },
    onMessage: (msg) => {
      if (msg.type === 'error' && msg.reason === 'bad_token') {
        $('token-gate').classList.remove('hidden');
        $('token-error').classList.remove('hidden');
        const form = $('token-form');
        if (!form.dataset.bound) {
          form.dataset.bound = '1';   // once, not once per refusal (audit UI-09)
          form.addEventListener('submit', (e) => {
            e.preventDefault();
            params.set('token', $('token-input').value.trim());
            location.search = params.toString();
          });
        }
      }
      if (msg.type === 'error' && msg.reason === 'run_ended') toast('THE SIMULATION HAS ENDED — resume its round with ‹ PREV to change anything');
      if (msg.type === 'error' && msg.reason === 'invalid_time') toast('That time is not a number of seconds');
      if (msg.type === 'error' && msg.reason === 'round_already_active') toast('THAT ROUND IS ALREADY ACTIVE — press its button and confirm to restart it');
      if (msg.type === 'export_ready') window.open(msg.url, '_blank');
      if (msg.type === 'welcome' && msg.urls) urls = msg.urls;
      if (msg.type === 'order_result' && !msg.ok) toast(`Order refused: ${msg.reason}`);
      if (msg.type === 'transfer_result' && msg.ok === false) toast(`Transfer: ${msg.reason}`);
      if (msg.type === 'fire_result' && msg.ok === false) toast(`Not fired: ${msg.reason}`);
      if (msg.type === 'event_result' && msg.ok === false) toast(`Event: ${msg.reason}`);
      // CITY EVENTS (2026-10-06): the server's answer to ACTIVATE. The cards follow the next frame.
      // FALSE TELEMETRY (2026-10-06): the server's answer to FIRE / CANCEL / FORCE CLEAR.
      if (msg.type === 'false_alert_result') {
        if (msg.ok) {
          const what = msg.action === 'fire' ? `FALSE ALERT ${msg.alert.fault_code} FIRED AT ${msg.alert.target_sector} — only COM is told`
            : msg.action === 'cancel' ? `FALSE ALERT ${msg.fault_code} CANCELLED — withdrawn quietly` : `FALSE ALERT ${msg.fault_code} FORCE-CLEARED — ${msg.target_sector} told it was withdrawn`;
          toast(what, 'ok');
        } else if (msg.reason === 'com_telemetry_unavailable' && msg.action === 'fire') {
          if (confirm(`${msg.warn || 'COM telemetry is currently unavailable.'}\n\nFire the false alert anyway?`)) send({ ...ftPayload(), override: true });
        } else {
          toast(`False telemetry: ${String(msg.reason || '').toUpperCase().replace(/_/g, ' ')}`);
        }
      }
      if (msg.type === 'city_event_result') {
        // ACTIVATE or DEACTIVATE (2026-10-06): the toast says which; the cards follow the next frame.
        if (msg.ok && msg.action === 'deactivate') toast(`CITY EVENT DEACTIVATED — ${msg.name} · ${(msg.effects_removed || []).length + (msg.pending_effects_cancelled || []).length} ENDED · ${(msg.effects_not_reversed || []).length} KEPT`, 'ok');
        else if (msg.ok) toast(`CITY EVENT ACTIVATED — ${msg.name}${Array.isArray(msg.affected) && msg.affected.length ? ' · ' + msg.affected.join(' ') : ''}`, 'ok');
        else { toast(`City event refused: ${String(msg.reason || '').toUpperCase().replace(/_/g, ' ')}`); for (const h of ['ce-good', 'ce-bad', 'ce-active']) $(h).dataset.sig = ''; if (state) renderCityEvents(); }
      }
      // AI ATTACKS (2026-12-08): the server's answer to AI ATTACK / CALL OFF / RELEASE FREE.
      if (msg.type === 'ai_result') {
        if (msg.ok) {
          toast(msg.action === 'attack' ? `AI ATTACK — COMING FOR ${msg.target}${msg.picked === 'random' ? ' (RANDOM)' : ''} · ${msg.warning_s} s TO HIDE`
            : msg.action === 'cancel' ? `AI ATTACK ON ${msg.target} CALLED OFF — the attack is given back to the round`
              : `${msg.sector} RELEASED FROM HIDING — free`, 'ok');
        } else {
          toast(`AI: ${aiReason(msg.reason)}`);
        }
        const fire = $('ai-fire'); if (fire) { fire.textContent = 'AI ATTACK'; }
        if (state) renderAi();
      }
      if (msg.type === 'output_result' && msg.ok === false) toast(`Output: ${msg.reason}`);
      if (msg.type === 'override_result') {
        if (msg.ok) toast(`OVERRIDE LOGGED — ${String(msg.action || '').toUpperCase().replace(/_/g, ' ')}${msg.target ? ' · ' + msg.target : ''}`, 'ok');
        else toast(`Override refused: ${msg.reason}`);
      }
    },
  });
  const send = (payload) => socket.send(payload);

  function toast(text, cls = 'bad') {
    const el = document.createElement('div');
    el.className = `toast ${cls}`;
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  // -- statics ------------------------------------------------------------------

  function sectorCodes() { return content ? Object.keys(content.sectors.sectors) : Object.keys(state ? state.sectors : {}); }

  function buildStatics() {
    const codes = sectorCodes();
    for (const r of content.faults.meta.rounds) $('f-round').insertAdjacentHTML('beforeend', `<option value="${r}">${r}</option>`);
    // The two generated decks are also their own groups (they are dealt in Rounds 5-7 since 2026-12-09).
    if (content.faults.faults.some((f) => f.reference_chain)) $('f-round').insertAdjacentHTML('beforeend', '<option value="chain">REFERENCE CHAIN</option>');
    if (content.faults.faults.some((f) => f.late_shift)) $('f-round').insertAdjacentHTML('beforeend', '<option value="late">LATE SHIFT</option>');
    for (const p of [...new Set(content.faults.faults.map((f) => f.procedure).filter(Boolean))].sort()) $('f-proc').insertAdjacentHTML('beforeend', `<option value="${p}">${p}</option>`);
    for (const s of codes) {
      $('f-sector').insertAdjacentHTML('beforeend', `<option value="${s}">${s}</option>`);
      $('announce-target').insertAdjacentHTML('beforeend', `<option value="${s}">${s} ONLY</option>`);
      $('tr-from').insertAdjacentHTML('beforeend', `<option value="${s}">${s}</option>`);
      $('tr-to').insertAdjacentHTML('beforeend', `<option value="${s}">${s}</option>`);
    }
    $('tr-to').selectedIndex = 1;
    for (const id of ['f-round', 'f-sector', 'f-sev', 'f-proc']) $(id).addEventListener('change', renderInjects);
    $('f-text').addEventListener('input', renderInjects);

    $('ovr-sectors').innerHTML = codes.map((s) => `<button data-ovr-sector="${s}">${U.SECTOR_GLYPH[s] || ''} ${s}</button>`).join('');
    for (const b of $('ovr-sectors').querySelectorAll('button')) b.addEventListener('click', () => openSector(b.dataset.ovrSector, { admin: true }));

    $('presets').innerHTML = ANNOUNCE_PRESETS.map((p, i) => `<button data-preset="${i}">${esc(p)}</button>`).join('');
    for (const btn of $('presets').querySelectorAll('button')) {
      btn.addEventListener('click', () => send({ type: 'announce', text: ANNOUNCE_PRESETS[Number(btn.dataset.preset)], sector: $('announce-target').value || null }));
    }
    $('alert-presets').innerHTML = ALERT_PRESETS.map((p, i) => `<button data-alert="${i}">${esc(p.title)}${p.big ? ' ' + esc(p.big) : ''}</button>`).join('');
    for (const btn of $('alert-presets').querySelectorAll('button')) {
      btn.addEventListener('click', () => send({ type: 'alert', ...ALERT_PRESETS[Number(btn.dataset.alert)] }));
    }
    for (const f of content.faults.faults) {
      $('fo-fault').insertAdjacentHTML('beforeend', `<option value="${f.code}">${f.code} · ${f.sector} · ${esc(f.name)}</option>`);
    }
  }

  // -- navigation: four destinations, one click back to OVERVIEW ----------------

  /** Every page, in plain words: its name and what it is for. Shown at the top of the page. */
  const PAGES = {
    overview: ['Overview', 'Where the city stands right now. Deal with Needs attention first, then keep an eye on the six sectors.'],
    'events:faults': ['Faults', 'Fire a fault at a sector, watch the live ones, queue a preset wave, or send a false alert.'],
    'events:timeline': ['Timeline', "This round's script. AUTO items fire themselves; MANUAL items wait until you press FIRE."],
    'events:pressure': ['Pressure', 'Turn up the heat: extra faults, supply cuts, blackouts, the emergency overlay and announcements.'],
    'events:city': ['City events', 'Nine city-wide events, good and bad. One press applies the event to every screen.'],
    'events:ai': ['AI attacks', 'Send the AI at one sector. It gets a few seconds to hide, or it loses Health.'],
    'systems:transfers': ['Transport & Tunnels', 'TRN. Transfers: resources moving between sectors, and what Transport still has to approve.'],
    'systems:workforce': ['Medical Bay', 'MED. Workers in every sector, who is injured, and how many heals Medical has left.'],
    'systems:com': ['Comms & Sensors', 'COM. What Comms has told the city, next to the real numbers. Never corrected for them.'],
    'systems:agr': ['Agriculture', "AGR. Agriculture's cards this round, the one it played, and anything it still owes."],
    'systems:core': ['Core', 'Core output, the upkeep bill at round end, and what COM can see.'],
    'systems:overrides': ['Admin overrides', 'Change the game state by hand. Every change shows before and after, asks why, and is logged.'],
    'debrief:log': ['Event log', 'Everything that has happened this run, newest first. Filter it by kind.'],
    'debrief:overrides': ['Override log', 'Every direct change made from this console, with its reason.'],
    'debrief:analysis': ['Analysis & export', 'Fold the run log into numbers for the debrief, and download it.'],
    settings: ['Settings', 'Scenario values for this run. Changes apply live; save them as a scenario to keep them.'],
  };
  const pageKey = () => (sub[view] !== undefined ? `${view}:${sub[view]}` : view);

  function go(next, subName = null) {
    view = next;
    for (const v of document.querySelectorAll('.view')) v.classList.toggle('on', v.id === `view-${view}`);
    if (subName && sub[view] !== undefined) sub[view] = subName;
    const key = pageKey();
    for (const b of $('shell').querySelectorAll('.nav-item[data-go]')) b.classList.toggle('on', b.dataset.go === key);
    const [title, desc] = PAGES[key] || [key, ''];
    $('page-title').textContent = title;
    $('page-desc').textContent = desc;
    $('shell').querySelector('.views').scrollTop = 0;
    showSub(view);
    if (view === 'debrief' && sub.debrief === 'analysis' && !debriefData) loadDebrief();
    if (view === 'settings' && state) renderSettings(true);
  }
  function showSub(v) {
    const nav = document.querySelector(`.subnav[data-for="${v}"]`);
    if (!nav) return;
    const active = sub[v];
    for (const b of nav.querySelectorAll('[data-sub]')) b.classList.toggle('on', b.dataset.sub === active);
    const root = $(`view-${v}`);
    for (const panel of root.querySelectorAll('.sub')) panel.classList.toggle('on', panel.id === `sub-${active}` || (v === 'debrief' && active === 'overrides' && panel.id === 'sub-overrides-log'));
  }
  for (const nav of document.querySelectorAll('.subnav')) {
    for (const b of nav.querySelectorAll('[data-sub]')) b.addEventListener('click', () => go(nav.dataset.for, b.dataset.sub));
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-go]');
    if (!t) return;
    const [v, s] = String(t.dataset.go).split(':');
    go(v, s || null);
  });
  for (const b of $('fault-views').querySelectorAll('[data-fv]')) b.addEventListener('click', () => { faultView = b.dataset.fv; renderFaults(); });
  for (const b of $('log-filters').querySelectorAll('[data-lf]')) b.addEventListener('click', () => { logFilter = b.dataset.lf; renderLog(); });
  $('btn-expand-log').addEventListener('click', () => go('debrief', 'log'));
  $('attn-more').addEventListener('click', () => { attnAll = !attnAll; renderAttention(); });

  // -- top bar ------------------------------------------------------------------

  // START runs the round timer, or resumes it: the server treats both as one action and never runs two countdowns.
  $('btn-start').addEventListener('click', () => send({ type: 'clock', which: 'round', action: 'start' }));
  $('btn-pause').addEventListener('click', togglePause);
  function togglePause() { send({ type: state && state.paused ? 'resume' : 'pause' }); }

  // -- P0: the round timer by the minute, right beside the clock ----------------
  // One click is one minute, applied at once and never below 00:00. The clock
  // keeps whatever it was doing — running stays running, paused stays paused —
  // and nothing else in the run moves. It still writes its own audit line, so
  // the reason is the button itself rather than a dialog in the way.
  for (const b of document.querySelectorAll('[data-clock-delta]')) {
    b.addEventListener('click', () => {
      if (!state) return;
      const d = Number(b.dataset.clockDelta);
      const now = Math.ceil(U.countdown(state.round_clock, state.frozen));
      if (d < 0 && now <= 0) return;
      send({
        type: 'admin_override',
        action: 'timer_adjust',
        payload: { delta_s: d },
        reason: `ROUND TIME ${d > 0 ? '+' : '−'}1 MIN (top bar)`,
        run_id: state.run_id,
      });
    });
  }
  $('btn-end-phase').addEventListener('click', () => {
    if (!confirm('STOP the round timer at 00:00? The round stays where it is — NEXT ROUND moves it on.')) return;
    send({ type: 'clock', which: 'round', action: 'end' });
  });
  $('btn-end-sim').addEventListener('click', () => {
    if (!confirm('END THE SIMULATION?\n\nEvery live timer stops and the final city state stands as it is. '
      + 'Nothing is cleared, refilled, healed or reset, and no debrief screen is launched at the room.')) return;
    send({ type: 'end_simulation' });
  });
  // ROUND ACTIVATION: a round button is one action — the round and its timer
  // loaded READY at full length. It deals no faults (2026-10-04): every fault
  // is fired by hand from the library, and the round on a fault is the
  // library's grouping, not a trigger. This side asks before moving, and asks
  // again before restarting the round the city is already in.
  function roundFaultCount(roundId) {
    const list = content && content.faults ? (content.faults.faults || content.faults) : null;
    return Array.isArray(list) ? list.filter((f) => f.round === roundId).length : null;
  }
  function roundLengthOf(roundId) {
    const lens = (state && state.config && state.config.round_length_s) || {};
    return Number(lens[roundId] || 0);
  }
  function activateRound(p) {
    if (!p || !p.round || p.number === null || p.number === undefined) return;
    const n = roundFaultCount(p.round);
    const len = roundLengthOf(p.round);
    const faults = n === null ? 'its faults' : n === 1 ? 'its 1 fault' : `its ${n} faults`;
    const timer = len ? `Its timer loads at ${U.mmss(len)}` : 'Its timer loads at full length';
    if (!confirm(`GO TO ${roundLabel(p)}?\n\n${timer}, READY for START. No fault is dealt — fire ${faults} from the library when you choose. Nothing is reset: health, stock, workers, transfers and every fault on the tables carry over.`)) return;
    send({ type: 'activate_round', round: p.round });
  }
  $('btn-next-phase').addEventListener('click', () => {
    const next = nextPhase();
    if (!next) return;
    if (next.number === null || next.number === undefined) {
      // the last step is the end of the simulation, not a round
      if (!confirm('GO TO END?\n\nEvery live timer stops and the final city state stands as it is.')) return;
      send({ type: 'set_phase', phase: next.id });
      return;
    }
    activateRound(next);
  });

  $('btn-prev-round').addEventListener('click', () => {
    const prev = prevPhase();
    if (!prev) return;
    // From the end, ‹ PREV resumes the round the city ended in — it never
    // jumps to Round 7 and bills the round that was live (audit RND-01).
    const resuming = state && state.mode === 'ENDED';
    const ask = resuming
      ? `RESUME ${roundLabel(prev)}?\n\nThe simulation leaves END and the city carries on from where it stood. Its timer stays where it stopped.`
      : `GO BACK TO ${roundLabel(prev)}?\n\nThat round's timer reloads at full length, READY. No fault is dealt or replayed, no allowance is handed back; whatever is on the tables stays.`;
    if (!confirm(ask)) return;
    send({ type: 'activate_round', round: prev.round });
  });
  /** The next round in the visible sequence, or null at the end of it. */
  function nextPhase() {
    if (!state || !state.phases) return null;
    const i = state.phases.findIndex((p) => p.id === state.phase);
    return i >= 0 ? state.phases[i + 1] || null : null;
  }

  /** The one before it. Going back arms that round's injects and resets nothing. */
  function prevPhase() {
    if (!state || !state.phases) return null;
    // After END the way back is the round the city ended in, whatever the phase list says.
    if (state.mode === 'ENDED') return state.phases.find((p) => p.round === state.round && p.number !== null && p.number !== undefined) || null;
    const i = state.phases.findIndex((p) => p.id === state.phase);
    return i > 0 ? state.phases[i - 1] : null;
  }

  /** How a round is written, everywhere, for everyone: ROUND 2. Never a name. */
  const roundLabel = (p) => (p && p.number !== null && p.number !== undefined ? `ROUND ${p.number}` : 'END');
  /** A round id as the debrief prints it: ROUND 7. Never a title. */
  const cmpLabel = (id) => `ROUND ${String(id || '').replace(/^R/, '')}`;

  // the ••• menu
  $('btn-more').addEventListener('click', (e) => { e.stopPropagation(); $('more').classList.toggle('hidden'); });
  document.addEventListener('click', (e) => { if (!e.target.closest('#more') && !e.target.closest('#btn-more')) $('more').classList.add('hidden'); });
  $('btn-sound').addEventListener('click', () => send({ type: 'set_sound', on: !(state && state.sound_enabled) }));
  $('btn-snapshot').addEventListener('click', () => { send({ type: 'snapshot' }); toast('SNAPSHOT WRITTEN', 'ok'); });
  $('btn-export').addEventListener('click', () => send({ type: 'export_log' }));
  $('btn-export-2').addEventListener('click', () => send({ type: 'export_log' }));
  // The map calibration tool, where the six sector regions are measured. It
  // opens in its own tab carrying this console's token — it writes the file
  // every screen draws the city from, so it is gated exactly as this page is.
  $('btn-calibrate').addEventListener('click', () => {
    $('more').classList.add('hidden');
    // Hosted consoles live under /s/CODE, and the tool's save is gated on that
    // session's control token — so the link carries the session with it.
    const url = new URL(`${CTX.base}/calibrate`, location.origin);
    if (TOKEN) url.searchParams.set('token', TOKEN);
    if (!CTX.base && CTX.session && CTX.session !== 'LOCAL') url.searchParams.set('session', CTX.session);
    window.open(url.toString(), '_blank', 'noopener');
  });
  $('btn-settings').addEventListener('click', () => go('settings'));
  $('btn-reset').addEventListener('click', askReset);
  $('ovr-reset-session').addEventListener('click', askReset);
  $('btn-urls').addEventListener('click', () => {
    if (!urls) return;
    const hosts = (urls.hosts || []).length ? urls.hosts : [location.origin];
    $('urls-body').innerHTML = `
      <div class="url-hosts">Laptops join over the same Wi-Fi/LAN. Server address${hosts.length > 1 ? 'es' : ''}: <b>${hosts.map(esc).join(' · ')}</b></div>
      <div class="url-list">
        <b>WALL (projector)</b><code>${esc(hosts[0] + urls.wall)}</code>
        ${Object.entries(urls.sectors).map(([c, u]) => `<b>${c}</b><code>${esc(hosts[0] + u)}</code>`).join('')}
        <b>ADMIN</b><code>${esc(hosts[0] + urls.admin)}?token=…</code>
      </div>`;
    $('urls').classList.remove('hidden');
  });
  $('urls-close').addEventListener('click', () => $('urls').classList.add('hidden'));
  $('btn-side-urls').addEventListener('click', () => $('btn-urls').click());

  // -- SEND TO EVERY SCREEN: the overview's one-line announcement -------------------
  function sayToCity() {
    const t = $('ov-say').value.trim();
    if (!t) { $('ov-say').focus(); return; }
    send({ type: 'announce', text: t });
    $('ov-say').value = '';
    toast('ANNOUNCEMENT SENT TO EVERY SCREEN', 'ok');
  }
  $('ov-say-send').addEventListener('click', sayToCity);
  $('ov-say').addEventListener('keydown', (e) => { if (e.key === 'Enter') sayToCity(); });

  // -- ROUND TIME — this round's clock, adjusted by hand; every change asks why --------
  $('btn-timer').addEventListener('click', () => { $('timer-pop').classList.toggle('hidden'); if (state) renderClocks(); });
  $('timer-close').addEventListener('click', () => $('timer-pop').classList.add('hidden'));
  const mmssToSeconds = (raw) => { const m = /^(\d{1,3}):([0-5]\d)$/.exec(String(raw || '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  for (const b of document.querySelectorAll('[data-timer-delta]')) {
    b.addEventListener('click', () => {
      const d = Number(b.dataset.timerDelta); const now = Math.ceil(U.countdown(state.round_clock, state.frozen)); const after = Math.max(0, now + d);
      askOverride({ title: 'ADJUST ROUND TIME', target: 'ROUND TIME', diff: [['REMAINING', U.mmss(now), U.mmss(after)]], action: 'timer_adjust', payload: { delta_s: d }, confirmLabel: 'APPLY TIMER CHANGE' });
    });
  }
  $('timer-set').addEventListener('click', () => {
    const secs = mmssToSeconds($('timer-set-input').value);
    if (secs === null) { toast('Enter the time as MM:SS (seconds 00–59)'); return; }
    askOverride({ title: 'SET ROUND TIME', target: 'ROUND TIME', diff: [['REMAINING', U.mmss(Math.ceil(U.countdown(state.round_clock, state.frozen))), U.mmss(secs)]], action: 'timer_set', payload: { seconds: secs }, confirmLabel: 'APPLY TIMER CHANGE' });
  });
  $('timer-reset').addEventListener('click', () => {
    askOverride({ title: 'RESET ROUND TIME TO THE ROUND LENGTH', target: 'ROUND TIME', diff: [['REMAINING', U.mmss(Math.ceil(U.countdown(state.round_clock, state.frozen))), U.mmss(roundLength())]], extra: '<div class="hint">Time only, and the timer waits READY for START. The round, the trays, health, faults, workers, allowances and AGR do not change.</div>', action: 'timer_reset', payload: {}, confirmLabel: 'RESET ROUND TIME' });
  });
  $('timer-pause').addEventListener('click', () => {
    send({ type: 'clock', which: 'round', action: state.round_clock.running ? 'pause' : 'start' });
  });

  // -- quick actions + picker -----------------------------------------------------

  for (const btn of document.querySelectorAll('button[data-quick]')) btn.addEventListener('click', () => quick(btn.dataset.quick));
  $('picker-close').addEventListener('click', closePicker);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closePicker(); $('urls').classList.add('hidden'); $('timer-pop').classList.add('hidden'); closeModal(); $('more').classList.add('hidden'); }
  });

  function closePicker() { $('picker').classList.add('hidden'); }
  function openPicker(title, html) {
    $('picker-title').textContent = title;
    $('picker-body').innerHTML = html;
    $('picker').classList.remove('hidden');
    return $('picker-body');
  }

  function quick(action) {
    switch (action) {
      case 'fault': return pickFault();
      case 'injure': return pickSector('INJURE WORKER — which sector?', (s) => send({ type: 'injure_worker', sector: s, count: 1 }),
        (s) => `👤 ${state.sectors[s].workforce.active} active`);
      case 'brownout': return pickSector('BROWNOUT — toggle a sector', (s) => {
        const st = state.sectors[s];
        send({ type: 'set_status', sector: s, value: st.status === 'BROWNOUT' ? 'ACTIVE' : 'BROWNOUT' });
      }, (s) => (state.sectors[s].status === 'BROWNOUT' ? 'RESTORE' : state.sectors[s].status));
      case 'announce': {
        const body = openPicker('ANNOUNCEMENT', `
          <div class="pick-presets">${ANNOUNCE_PRESETS.map((p, i) => `<button data-i="${i}">${esc(p)}</button>`).join('')}</div>
          <div class="row"><input type="text" id="pk-announce" placeholder="custom announcement…" autocomplete="off"><button id="pk-send" class="primary">SEND CITY-WIDE</button></div>`);
        for (const b of body.querySelectorAll('[data-i]')) b.addEventListener('click', () => { send({ type: 'announce', text: ANNOUNCE_PRESETS[Number(b.dataset.i)] }); closePicker(); });
        const goSend = () => { const t = body.querySelector('#pk-announce').value.trim(); if (t) { send({ type: 'announce', text: t }); closePicker(); } };
        body.querySelector('#pk-send').addEventListener('click', goSend);
        body.querySelector('#pk-announce').addEventListener('keydown', (e) => { if (e.key === 'Enter') goSend(); });
        body.querySelector('#pk-announce').focus();
        return;
      }
      case 'alert': {
        const body = openPicker('EMERGENCY OVERLAY', `
          <div class="pick-presets">${ALERT_PRESETS.map((p, i) => `<button data-i="${i}">${esc(p.title)}${p.big ? ' ' + esc(p.big) : ''}</button>`).join('')}</div>
          <div class="row"><button id="pk-dismiss">DISMISS CURRENT</button></div>`);
        for (const b of body.querySelectorAll('[data-i]')) b.addEventListener('click', () => { send({ type: 'alert', ...ALERT_PRESETS[Number(b.dataset.i)] }); closePicker(); });
        body.querySelector('#pk-dismiss').addEventListener('click', () => { send({ type: 'dismiss_alert' }); closePicker(); });
        return;
      }
      default: return null;
    }
  }

  function pickSector(title, onPick, subtitle) {
    const codes = sectorCodes();
    const body = openPicker(title, `<div class="pick-big">${codes.map((s) =>
      `<button data-s="${s}" style="border-color:${state.sectors[s].colour}">${U.SECTOR_GLYPH[s] || ''} ${s}<span class="sub">${esc(subtitle ? subtitle(s) : '')}</span></button>`).join('')}</div>`);
    for (const b of body.querySelectorAll('[data-s]')) b.addEventListener('click', () => { onPick(b.dataset.s); closePicker(); });
  }

  /**
   * THE WHOLE CHAIN, facilitator-only (2026-10-04). A reference-chain fault
   * sends its owner to one sector, which holds a pointer to a second. No
   * player screen is ever given more than the first step — lib/visibility.js
   * builds a sector's fault from an allow-list that has no `reference_chain`
   * in it — so this is the only place in the system the path is written out,
   * and it is behind the control token.
   */
  function chainText(f) {
    return (f.reference_chain || []).map((c, i) => {
      const n = (f.spec_refs || f.reference_chain).length > 1 ? `VALUE ${i + 1}: ` : '';
      const s = c.final_source;
      return `${n}${f.sector} → ${c.first_sector} "${c.first_reference_name}" → ${c.intermediate_result} → ${s.sector} ${s.table} ${s.item}`;
    });
  }

  /**
   * What a fault needs and what it answers, for the facilitator's eyes only
   * (LATE SHIFT, 2026-10-05, for every fault with sources; from `from` on for
   * a chain fault's VALUE 3, 2026-10-06): the picker is behind the control
   * token and nothing here reaches a table.
   */
  function sourceText(f, from = 0) {
    const specs = (content && content.specs && content.specs.specs) || [];
    return (f.spec_refs || []).slice(from).map((r, j) => {
      const s = specs.find((x) => x.spec_id === r.spec_id);
      const where = r.buried ? `${r.binder} Appendix C` : `${r.binder} ${r.table}`;
      const own = r.binder === f.sector ? ' (own binder)' : '';
      return `VALUE ${from + j + 1}: ${where} ${r.row_label}${own} = ${s ? s.value : '?'}`;
    });
  }
  function rewardText(code) {
    const r = content && content.rewards && content.rewards.rewards ? content.rewards.rewards[code] : null;
    if (!r) return '';
    if (r.type === 'RESOURCE') return `REWARD +${r.amount} ${String(r.resource).toUpperCase()}`;
    if (r.type === 'INTEGRITY') return `REWARD +${r.amount} INTEGRITY`;
    return `REWARD ${String(r.token || '').replace(/_/g, ' ')}`;
  }
  function needsText(f) {
    const mats = Object.entries(f.resources_required || {}).map(([k, v]) => `${v} ${k.toUpperCase()}`).join(', ');
    const parts = [`${f.procedure}`, `crew ${f.crew_required}`, mats || 'no materials', `decay ${f.decay_per_min}/min`];
    if (f.time_critical) parts.push(`TIME-CRITICAL${f.facilitator_target_s ? ` — call it at ${U.mmss(f.facilitator_target_s)}` : ''}`);
    const reward = rewardText(f.code);
    if (reward) parts.push(reward);
    return parts.join(' · ');
  }

  /** Triggering a fault is routine, but never a slip: one preview, one press. */
  function confirmTrigger(code, sector) {
    const f = content && content.faults.faults.find((x) => x.code === code);
    const group = f ? `${f.round ? `ROUND ${String(f.round).replace(/^R/, '')}` : 'NO ROUND'}${f.reference_chain ? ' · REFERENCE CHAIN' : f.late_shift ? ' · LATE SHIFT' : ''}` : '';
    const body = openPicker(`TRIGGER FAULT — ${code}`, `
      <div class="confirm-card">
        <div class="cc-title">${esc(code)} · ${esc(f ? f.name : '')}</div>
        <div class="cc-line">→ <b>${esc(sector)}</b> · ${f ? U.severityPips(f.severity) : ''} · ${esc(group)}${f && f.injures_workforce ? ` · injures ${f.injures_workforce}` : ''}</div>
        ${f && f.reference_chain ? `<div class="cc-chain">${[...chainText(f), ...sourceText(f, f.reference_chain.length)].map((l) => `<div>${esc(l)}</div>`).join('')}<em>Facilitator only — no player screen shows past the first sector, or any value.</em></div>` : ''}
        ${f && f.valid_codes && f.reference_chain ? `<div class="cc-chain"><b>ANSWER ${esc(f.valid_codes.join(' / '))}</b></div>` : ''}
        ${f && !f.reference_chain && (f.spec_refs || []).length ? `<div class="cc-chain">${sourceText(f).map((l) => `<div>${esc(l)}</div>`).join('')}<div><b>ANSWER ${esc((f.valid_codes || []).join(' / '))}</b></div><div>${esc(needsText(f))}</div><em>Facilitator only — no player screen shows any of this.</em></div>` : ''}
        <div class="row"><button id="cc-cancel">CANCEL</button><button id="cc-go" class="primary">TRIGGER</button></div>
      </div>`);
    body.querySelector('#cc-cancel').addEventListener('click', closePicker);
    body.querySelector('#cc-go').addEventListener('click', () => { send({ type: 'fire_fault', fault_code: code, sector }); closePicker(); });
  }

  /** A wave shows what it is before it fires. */
  function previewPreset(id) {
    const presets = (state && state.scenario ? state.scenario.fault_presets : []) || [];
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    const sectors = [...new Set(p.items.map((i) => i.sector))];
    const body = openPicker(`PRESET WAVE — ${p.name}`, `
      <div class="confirm-card">
        <div class="cc-title">${esc(p.name)}</div>
        <div class="cc-line">${p.items.length} fault${p.items.length === 1 ? '' : 's'} · sectors ${esc(sectors.join(', '))}</div>
        <div class="cc-list">${p.items.map((i) => `<div>${esc(i.fault_code)} → ${esc(i.sector)} <span class="hint">${i.delay_s ? `+${U.mmss(i.delay_s)}` : 'now'}</span></div>`).join('')}</div>
        <div class="row"><button id="cc-cancel">CANCEL</button><button id="cc-go" class="primary">FIRE WAVE</button></div>
      </div>`);
    body.querySelector('#cc-cancel').addEventListener('click', closePicker);
    body.querySelector('#cc-go').addEventListener('click', () => { send({ type: 'fire_preset', preset_id: id }); closePicker(); });
  }

  function pickFault(only = null) {
    if (!content) return;
    const codes = only ? [only] : sectorCodes();
    const active = activeFaultCodes();
    const presets = (state && state.scenario ? state.scenario.fault_presets : []) || [];
    const body = openPicker(only ? `TRIGGER FAULT — ${only}` : 'TRIGGER FAULT — pick one, then confirm', `
      ${presets.length && !only ? `<div class="pick-presets">${presets.map((p) => `<button data-preset="${esc(p.id)}">▶ ${esc(p.name)} <span class="hint">${p.items.length} faults</span></button>`).join('')}</div>` : ''}
      <div class="pick-sectors">${codes.map((s) => `
        <div class="pick-sector"><h3 style="color:${state.sectors[s].colour}">${U.SECTOR_GLYPH[s] || ''} ${s}</h3>
          ${content.faults.faults.filter((f) => f.sector === s).map((f) => `
            <button class="pf${active.has(f.code) ? ' live' : ''}${f.reference_chain ? ' chain' : ''}" data-fire="${f.code}" data-sector="${s}" title="${esc(f.name)}${f.reference_chain ? `\n${chainText(f).join('\n')}` : ''}">
              <b>${f.code}</b><span class="nm">${esc(f.name)}</span><span class="rd">${esc(String(f.round || ''))}${f.reference_chain ? ' CHAIN' : f.late_shift ? ' LATE' : ''}</span><span class="sv">${U.severityPips(f.severity)}</span>
            </button>`).join('')}
        </div>`).join('')}
      </div>`);
    for (const b of body.querySelectorAll('[data-fire]')) b.addEventListener('click', () => confirmTrigger(b.dataset.fire, b.dataset.sector));
    for (const b of body.querySelectorAll('[data-preset]')) b.addEventListener('click', () => previewPreset(b.dataset.preset));
  }

  function activeFaultCodes() {
    const out = new Set();
    if (!state) return out;
    for (const s of Object.values(state.sectors)) for (const f of s.faults) if (!f.resolved) out.add(f.code);
    return out;
  }

  // -- ADMIN OVERRIDE: current → proposed, a reason, one audit event ----------------

  function askOverride({ title, target, diff = [], extra = '', action, payload = {}, confirmLabel = 'CONFIRM OVERRIDE' }) {
    pendingOverride = { action, payload };
    $('modal-title').textContent = title;
    $('modal-target').textContent = target;
    $('modal-diff').innerHTML = diff.length
      ? `<tr><th></th><th>CURRENT</th><th>PROPOSED</th></tr>${diff.map(([l, b, a]) => `<tr><td>${esc(l)}</td><td>${esc(b)}</td><td class="to">${esc(a)}</td></tr>`).join('')}`
      : '';
    $('modal-extra').innerHTML = extra;
    $('modal-reason').value = '';
    $('modal-confirm').textContent = confirmLabel;
    $('modal').classList.remove('hidden');
    $('modal-reason').focus();
  }
  function closeModal() { $('modal').classList.add('hidden'); pendingOverride = null; }
  $('modal-cancel').addEventListener('click', closeModal);
  $('modal-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!pendingOverride) return;
    const reason = $('modal-reason').value.trim();
    if (reason.length < 3) { $('modal-reason').focus(); toast('A short reason is required'); return; }
    const msg = { type: 'admin_override', action: pendingOverride.action, payload: pendingOverride.payload, reason };
    if (pendingOverride.action === 'clear_fault' && $('ovr-pay')) msg.payload = { ...msg.payload, with_reward: $('ovr-pay').checked };
    if (pendingOverride.action === 'reset_run') {
      const typed = ($('rs-typed') ? $('rs-typed').value : '').trim().toUpperCase();
      if (typed !== 'RESET') { toast('Type RESET to confirm'); $('rs-typed').focus(); return; }
      msg.confirm_text = typed;
      msg.payload = { run_id: $('rs-run').value.trim() || undefined, scenario_id: $('rs-scenario').value || undefined };
      lastConfigJson = null;
    }
    send(msg);
    closeModal();
  });

  function askReset() {
    $('more').classList.add('hidden');
    const scenarios = (content && content.scenarios) || [];
    askOverride({
      title: 'RESET SESSION',
      target: state ? `RUN ${state.run_id} · ${state.scenario_name}` : 'RUN',
      extra: `<div class="hint">Wipes every sector, clock, fault, request, transfer, board and hand and starts a new run. The current log is kept under a dated name. This cannot be undone.</div>
        <label class="modal-field">NEW RUN ID<input type="text" id="rs-run" value="${esc(`${new Date().toISOString().slice(0, 10)}-c2`)}" autocomplete="off"></label>
        <label class="modal-field">SCENARIO<select id="rs-scenario"><option value="">keep ${esc(state ? state.scenario_id : 'current')}</option>${scenarios.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}${s.builtin ? '' : ' (saved)'}</option>`).join('')}</select></label>
        <label class="modal-field">TYPE <b>RESET</b> TO CONFIRM<input type="text" id="rs-typed" placeholder="RESET" autocomplete="off"></label>`,
      action: 'reset_run',
      confirmLabel: 'RESET SESSION',
    });
  }

  const clamp = (v) => Math.max(0, Math.min(100, Math.round(v)));
  const invLine = (inv) => RESOURCES.map((r) => `${U.GLYPH[r]}${inv[r] ?? 0}`).join(' ');

  // -- the top bar + session progress ----------------------------------------------

  function renderTopbar() {
    $('run-id').textContent = state.run_id;
    $('scenario-name').textContent = state.scenario_name;
    $('phase-name').textContent = state.mode === 'ENDED' ? 'ENDED' : `Round ${state.round_number}`;
    $('mode-pill').textContent = state.mode;
    $('paused-pill').classList.toggle('hidden', !state.paused);
    $('btn-pause').textContent = state.paused ? 'RESUME' : 'PAUSE';
    $('btn-pause').classList.toggle('on', !!state.paused);
    const rc = state.round_clock;
    $('btn-start').textContent = rc.running ? 'RUNNING' : rc.status === 'paused' ? 'RESUME' : rc.status === 'expired' ? 'EXPIRED' : 'START';
    $('btn-start').disabled = !!rc.running || rc.status === 'expired';
    $('btn-end-phase').disabled = !rc.running;
    const next = nextPhase();
    const prev = prevPhase();
    $('btn-next-phase').textContent = next ? `NEXT › ${roundLabel(next)}` : 'LAST ROUND';
    $('btn-next-phase').disabled = !next;
    $('btn-prev-round').textContent = prev ? `‹ ${roundLabel(prev)}` : '‹ PREV ROUND';
    $('btn-prev-round').disabled = !prev;
    $('btn-sound').textContent = state.sound_enabled ? 'AUDIO · ON' : 'AUDIO · OFF';
    const core = $('core-value');
    core.textContent = `${state.core_output}%`;
    core.className = state.core_output < 50 ? 'low' : state.core_output < 70 ? 'warn' : '';
    const coreBar = $('core-bar');
    coreBar.style.width = `${clamp(state.core_output)}%`;
    coreBar.className = state.core_output < 50 ? 'bad' : state.core_output < 70 ? 'warn' : '';
  }

  function renderProgress() {
    const phases = state.phases || [];
    const i = phases.findIndex((p) => p.id === state.phase);
    const html = phases.map((p, k) => `<button class="ph${k < i ? ' done' : k === i ? ' on' : ''}" data-phase="${esc(p.id)}" title="Go to ${esc(roundLabel(p))}"><span class="ph-name">${esc(roundLabel(p))}</span></button>`).join('<span class="ph-arrow">›</span>');
    if ($('progress').dataset.sig !== html) {
      $('progress').dataset.sig = html;
      $('progress').innerHTML = html;
      for (const b of $('progress').querySelectorAll('[data-phase]')) {
        b.addEventListener('click', () => {
          const p = phases.find((x) => x.id === b.dataset.phase);
          if (!p) return;
          if (p.number === null || p.number === undefined) {
            if (p.id !== state.phase && confirm('GO TO END?\n\nEvery live timer stops and the final city state stands as it is.')) send({ type: 'set_phase', phase: p.id });
            return;
          }
          if (p.id === state.phase) {
            // the round the city is already in: a restart, never a second deal
            if (confirm(`Restart ${roundLabel(p)}? The timer reloads, and any of this round's faults you have already fired go back to active. Nothing new is dealt.`)) send({ type: 'activate_round', round: p.round, restart: true });
            return;
          }
          activateRound(p);
        });
      }
    }
  }

  // -- NEEDS ATTENTION ------------------------------------------------------------

  /**
   * THE MAP CALIBRATION WARNING (2026-09-21). A sector with no saved region
   * draws NOTHING on the Big Screen when it browns out — which is the right
   * behaviour, and useless if nobody is told. The console is where the
   * facilitator is, so the console is where it says so.
   */
  let mapMissing = [];
  (function checkMapCalibration() {
    fetch('/config/haven9-map-regions.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : { sectors: {} }))
      .then((doc) => {
        const ok = (r) => !!(r && Array.isArray(r.polygon) && r.polygon.length >= 3);
        mapMissing = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'].filter((c) => !ok((doc.sectors || {})[c]));
        if (state) renderAttention();
      })
      .catch(() => {});
  }());

  function renderAttention() {
    const items = (state.needs_attention || []).slice();
    if (mapMissing.length) {
      items.unshift({
        priority: 2,
        text: `MAP NOT CALIBRATED — ${mapMissing.join(', ')}: the Big Screen draws no state overlay for ${mapMissing.length === 1 ? 'it' : 'them'}. Calibrate at /calibrate`,
        target: null,
      });
    }
    $('attn-count').textContent = String(items.length);
    navBadge('overview', items.length, items.some((a) => a.priority <= 1) ? 'hot' : 'warn');
    $('attention-panel').classList.toggle('quiet', items.length === 0);
    $('attention-panel').classList.toggle('hot', items.some((a) => a.priority <= 1));
    const shown = attnAll ? items : items.slice(0, 6);
    const html = items.length
      ? shown.map((a, i) => `<button class="attn p${a.priority}" data-attn="${i}">⚠ ${esc(a.text)}</button>`).join('')
      : '<div class="attn-none">✓ NO CRITICAL ISSUES</div>';
    if ($('attention').dataset.sig !== html) {
      $('attention').dataset.sig = html;
      $('attention').innerHTML = html;
      for (const b of $('attention').querySelectorAll('[data-attn]')) {
        b.addEventListener('click', () => {
          const a = shown[Number(b.dataset.attn)];
          if (!a) return;
          if (a.target && a.target.sector) { go('overview'); openSector(a.target.sector); return; }
          if (a.target) go(a.target.view, a.target.tab || null);
        });
      }
    }
    const more = $('attn-more');
    more.classList.toggle('hidden', items.length <= 6);
    more.textContent = attnAll ? 'SHOW FEWER' : `SHOW ALL ${items.length}`;
  }

  // -- the six sector cards: observational --------------------------------------------

  function comFreshness() {
    const rows = Object.values((state.broadcast || {}).rows || {});
    const f = { CURRENT: 0, STALE: 0, OUTDATED: 0, 'NOT UPDATED': 0 };
    for (const r of rows) f[r.freshness] = (f[r.freshness] || 0) + 1;
    return f;
  }

  function capability(code, s) {
    switch (code) {
      case 'MED': { const h = state.healing_capacity || {}; return ['HEALING', `${h.used}/${h.capacity} USED · ${h.remaining} LEFT`, h.remaining ? '' : 'warn']; }
      case 'TRN': { const c = state.transfer_capacity || {}; return ['APPROVALS', `${c.used}/${c.capacity} USED · ${c.remaining} LEFT`, c.remaining ? '' : 'warn']; }
      case 'AGR': { const a = state.agr || {}; return ['INTERVENTION', a.used ? `USED · ${a.selected}` : 'READY', a.used ? 'ok' : '']; }
      case 'COM': { const f = comFreshness(); const bad = f.OUTDATED + f['NOT UPDATED']; return ['REPORTS', `${f.CURRENT} CURRENT · ${f.STALE} STALE · ${bad} OUTDATED/NOT UPDATED`, bad ? 'warn' : '']; }
      default: {
        const ro = s.round_output;
        if (!ro) return ['ROUND OUTPUT', 'NO OUTPUT LINE', ''];
        return ['ROUND OUTPUT', ro.used ? `USED · ${invLine(ro.added || {})}` : ro.available ? 'READY' : 'NOT AVAILABLE', ro.used ? 'ok' : ro.available ? '' : 'warn'];
      }
    }
  }

  // Health over the run, per sector, sampled on this screen only: a new point
  // whenever Health moves, and at least every 10 s, so the line keeps time.
  const healthHistory = {};
  let historyRun = null;
  function sampleHealth() {
    if (historyRun !== state.run_id) { historyRun = state.run_id; for (const k of Object.keys(healthHistory)) delete healthHistory[k]; }
    const now = Date.now();
    for (const [code, s] of Object.entries(state.sectors)) {
      const h = healthHistory[code] || (healthHistory[code] = []);
      const v = Math.max(0, Math.round(s.integrity));
      const last = h[h.length - 1];
      if (!last || last.v !== v || now - last.t >= 10000) h.push({ t: now, v });
      if (h.length > 48) h.splice(0, h.length - 48);
    }
  }

  /** A small line of Health over time, 0–100 on the vertical. */
  function sparkline(points) {
    const W = 140; const H = 40;
    const pts = points.length > 1 ? points : [{ v: points.length ? points[0].v : 0 }, { v: points.length ? points[0].v : 0 }];
    const step = W / (pts.length - 1);
    const y = (v) => (H - 3 - (Math.max(0, Math.min(100, v)) / 100) * (H - 6)).toFixed(1);
    const line = pts.map((p, i) => `${(i * step).toFixed(1)},${y(p.v)}`).join(' ');
    const last = pts[pts.length - 1].v;
    const cls = last < 30 ? 'bad' : last < 60 ? 'warn' : '';
    return `<svg class="spark ${cls}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <line class="spark-ref" x1="0" x2="${W}" y1="${y(30)}" y2="${y(30)}"/>
      <polyline points="${line}"/></svg>`;
  }

  const STATUS_TEXT = { STABLE: 'Stable', ACTIVE: 'Stable', DEGRADED: 'Degraded', CRITICAL: 'Critical', BROWNOUT: 'Brownout', DARK: 'Dark', HIDDEN: 'Hidden' };

  function renderSectors() {
    sampleHealth();
    const maxStock = Math.max(6, ...Object.values(state.sectors).flatMap((s) => RESOURCES.map((r) => Number(s.inventory[r]) || 0)));
    const html = Object.entries(state.sectors).map(([code, s]) => {
      const live = s.faults.filter((f) => !f.resolved);
      const word = s.status_word || s.status;
      const [capLabel, capText, capCls] = capability(code, s);
      const short = s.upkeep_status === 'SHORTFALL';
      const hp = Math.max(0, Math.round(s.integrity));
      return `<article class="sec ${word}" data-sector="${code}">
        <div class="sec-head">
          <span class="sec-dot ${word}"></span>
          <div class="sec-title">
            <span class="sec-code"><i class="sec-swatch" style="background:${s.colour}"></i>${code}<span class="sec-name">${esc(s.name)}</span></span>
            <span class="sec-sub">${s.workforce.available}/${s.workforce.total} workers available · ${live.length} fault${live.length === 1 ? '' : 's'} active</span>
          </div>
          <span class="sec-status ${word}">${esc(STATUS_TEXT[word] || word)}</span>
        </div>
        <div class="sec-mid">
          <div class="sec-int"><b class="${U.integrityClass(s.integrity)}">${hp}<small>%</small></b><span class="sec-int-label">HEALTH</span></div>
          ${sparkline(healthHistory[code] || [])}
        </div>
        <div class="bar ${U.integrityClass(s.integrity)}"><i style="width:${hp}%"></i></div>
        <span class="sec-label">REAL INVENTORY</span>
        <div class="sec-inv">${RESOURCES.map((r) => {
          const n = Number(s.inventory[r]) || 0;
          return `<div class="inv${s.low[r] ? ' low' : ''}"><span>${RES_NAME[r]}</span><b>${n}</b><div class="meter thin"><i style="width:${Math.min(100, (n / maxStock) * 100)}%"></i></div></div>`;
        }).join('')}</div>
        <div class="sec-rows">
          <div class="sec-row"><span class="k">WORKERS</span><span class="v">${s.workforce.available}/${s.workforce.total} AVAILABLE${s.workforce.injured ? ` · <b class="warn">${s.workforce.injured} INJURED</b>` : ''}${s.workforce.loaned ? ` · ${s.workforce.loaned} LOANED` : ''}</span></div>
          <div class="sec-row"><span class="k">FAULTS</span><span class="v ${live.length ? 'warn' : ''}">${live.length} ACTIVE${live.length ? ` · ${live.map((f) => f.code).join(' ')}` : ''}</span></div>
          <div class="sec-row"><span class="k">NEXT UPKEEP</span><span class="v ${short ? 'bad' : 'ok'}">${short ? `SHORTFALL · MISSING ${esc(Object.entries(s.upkeep_short || {}).map(([k, v]) => `${v} ${RES_NAME[k] || k}`).join(', '))}` : 'READY'}</span></div>
          <div class="sec-row"><span class="k">LAST UPKEEP</span><span class="v ${s.last_upkeep ? (s.last_upkeep.status === 'UNPAID' ? 'bad' : 'ok') : 'dim'}">${s.last_upkeep ? `R${s.last_upkeep.round_number} · ${s.last_upkeep.status}${s.last_upkeep.status === 'UNPAID' ? ` · −${s.last_upkeep.health_penalty} HEALTH → ${s.last_upkeep.health_after}%` : ''}` : 'none charged yet'}</span></div>
          <div class="sec-row"><span class="k">${capLabel}</span><span class="v ${capCls}">${esc(capText)}</span></div>
        </div>
        <div class="sec-btns">
          <button class="primary sec-open" data-open="${code}">OPEN SECTOR</button>
          <button data-sec-fault="${code}">FIRE FAULT…</button>
        </div>
      </article>`;
    }).join('');
    if ($('sectors').dataset.sig !== html) {
      $('sectors').dataset.sig = html;
      $('sectors').innerHTML = html;
      for (const b of $('sectors').querySelectorAll('[data-open]')) b.addEventListener('click', () => openSector(b.dataset.open));
      for (const b of $('sectors').querySelectorAll('[data-sec-fault]')) b.addEventListener('click', () => pickFault(b.dataset.secFault));
    }
  }

  // -- the overview's one-line summary and the sidebar's badges --------------------------

  function renderOverviewSummary() {
    const secs = Object.values(state.sectors);
    const words = secs.map((s) => s.status_word || s.status);
    const critical = words.filter((w) => w === 'CRITICAL').length;
    const dark = words.filter((w) => w === 'DARK').length;
    const faults = secs.reduce((n, s) => n + s.faults.filter((f) => !f.resolved).length, 0);
    const avail = secs.reduce((n, s) => n + s.workforce.available, 0);
    const total = secs.reduce((n, s) => n + s.workforce.total, 0);
    const avg = secs.length ? Math.round(secs.reduce((n, s) => n + Math.max(0, s.integrity), 0) / secs.length) : 0;
    $('ov-summary').innerHTML = `
      <span><b>${secs.length}</b> sectors</span>
      <span class="${critical ? 'bad' : ''}"><b>${critical}</b> critical</span>
      ${dark ? `<span class="bad"><b>${dark}</b> dark</span>` : ''}
      <span class="${faults ? 'warn' : ''}"><b>${faults}</b> fault${faults === 1 ? '' : 's'} active</span>
      <span><b>${avail}/${total}</b> workers available</span>
      <span>average Health <b>${avg}%</b></span>`;
  }

  /** A count beside a sidebar item; 'hot' paints it red, otherwise it is quiet grey. */
  function navBadge(key, n, tone = '') {
    const el = document.querySelector(`[data-nb="${key}"]`);
    if (!el) return;
    el.textContent = n > 0 ? String(n) : '';
    el.className = `nb${n > 0 ? ' on' : ''}${n > 0 && tone ? ` ${tone}` : ''}`;
  }

  function renderNavBadges() {
    const secs = Object.values(state.sectors);
    const faults = secs.reduce((n, s) => n + s.faults.filter((f) => !f.resolved).length, 0);
    navBadge('faults', faults, faults ? 'warn' : '');
    const pend = (state.transfers || []).filter((t) => t.status === 'PENDING_TRN_APPROVAL').length;
    navBadge('transfers', pend);
    const injured = secs.reduce((n, s) => n + s.workforce.injured, 0);
    navBadge('workforce', injured, 'warn');
    const ai = state.ai_attacks || {};
    navBadge('ai', ai.pending ? 1 : (ai.hidden || []).length, ai.pending ? 'hot' : '');
    const ce = ((state.city_events && state.city_events.events) || []).filter((e) => e.active);
    navBadge('city', ce.length, ce.some((e) => e.type === 'BAD') ? 'hot' : 'good');
  }

  // -- the sector drawer: one level deeper ----------------------------------------------

  function openSector(code, { admin = false } = {}) {
    drawerSector = code;
    drawerAdmin = admin;
    $('drawer').classList.remove('hidden');
    renderDrawer();
    $('drawer-body').scrollTop = 0;
  }
  $('drawer-close').addEventListener('click', () => { drawerSector = null; $('drawer').classList.add('hidden'); });

  // -- v18: RESOURCE CONTROL — a staged draft of one sector's real tray ------------------
  //
  // +1 / −1 and SET EXACT VALUES change a draft on this screen only. Nothing
  // moves until APPLY RESOURCE OVERRIDE, which asks why, then sets every
  // changed resource in one authoritative update. An inactive sector is shown
  // as such and stays locked until the facilitator says EDIT ANYWAY.
  let resourceDraft = null;   // { sector, values, exact, unlock }
  function draftFor(code, s) {
    if (!resourceDraft || resourceDraft.sector !== code) resourceDraft = { sector: code, values: { ...s.inventory }, exact: false, unlock: false };
    return resourceDraft;
  }
  function resourceControlHtml(code, s) {
    const d = draftFor(code, s);
    const inactive = Array.isArray(state.active_sectors) && state.active_sectors.length > 0 && !state.active_sectors.includes(code);
    const locked = inactive && !d.unlock;
    const changed = RESOURCES.filter((r) => d.values[r] !== s.inventory[r]);
    const rows = RESOURCES.map((r) => {
      const cur = s.inventory[r]; const v = d.values[r]; const diff = v !== cur;
      const ctl = d.exact
        ? `<input type="number" class="rc-exact short" data-rc-exact="${r}" min="0" step="1" value="${v}"${locked ? ' disabled' : ''}>`
        : `<span class="rc-btns"><button type="button" data-rc="${r}" data-d="-1"${locked || v <= 0 ? ' disabled' : ''}>−1</button><button type="button" data-rc="${r}" data-d="1"${locked ? ' disabled' : ''}>+1</button></span>`;
      return `<div class="rc-row${diff ? ' changed' : ''}"><span class="rc-name">${U.GLYPH[r]} ${RES_NAME[r]}</span><b class="rc-cur">${cur}</b>${ctl}<span class="rc-proposed">${diff ? `→ <b>${v}</b> <em>(${v - cur > 0 ? '+' : ''}${v - cur})</em>` : ''}</span></div>`;
    }).join('');
    return `<div class="rc" id="rc">
        <div class="rc-head"><em>RESOURCE CONTROL · ${esc(code)}</em>${inactive ? `<span class="pill warn">INACTIVE</span><label class="rc-unlock"><input type="checkbox" id="rc-unlock"${d.unlock ? ' checked' : ''}> EDIT ANYWAY</label>` : ''}</div>
        ${rows}
        <div class="rc-foot">
          <button type="button" id="rc-exact"${locked ? ' disabled' : ''}>${d.exact ? 'USE −1 / +1' : 'SET EXACT VALUES'}</button>
          <button type="button" id="rc-cancel"${changed.length ? '' : ' disabled'}>CANCEL</button>
          <button type="button" id="rc-apply" class="danger"${changed.length && !locked ? '' : ' disabled'}>APPLY RESOURCE OVERRIDE</button>
          <span class="hint">staged — nothing moves until APPLY · the real tray only · no request, no transfer, no Transport stamp, no COM update</span>
        </div>
      </div>`;
  }
  function wireResourceControl(body, code, s, target) {
    const d = draftFor(code, s);
    const rerender = () => renderDrawer();
    for (const b of body.querySelectorAll('[data-rc]')) b.addEventListener('click', () => { const r = b.dataset.rc; d.values[r] = Math.max(0, Number(d.values[r]) + Number(b.dataset.d)); rerender(); });
    for (const i of body.querySelectorAll('[data-rc-exact]')) i.addEventListener('change', () => {
      const r = i.dataset.rcExact; const raw = i.value.trim();
      if (!/^\d+$/.test(raw)) { i.value = d.values[r]; toast(`${RES_NAME[r]}: a whole number of 0 or more`); return; }   // no blank-as-zero, no coercion
      d.values[r] = Number(raw); rerender();
    });
    const unlock = body.querySelector('#rc-unlock');
    if (unlock) unlock.addEventListener('change', () => { d.unlock = unlock.checked; rerender(); });
    body.querySelector('#rc-exact').addEventListener('click', () => { d.exact = !d.exact; rerender(); });
    body.querySelector('#rc-cancel').addEventListener('click', () => { d.values = { ...s.inventory }; rerender(); });
    body.querySelector('#rc-apply').addEventListener('click', () => {
      const values = {}; const diff = []; let total = 0; let zero = false;
      for (const r of RESOURCES) {
        const v = Number(d.values[r]);
        if (!Number.isInteger(v) || v < 0) { toast(`${RES_NAME[r]}: whole numbers of 0 or more only`); return; }
        if (v !== s.inventory[r]) { values[r] = v; diff.push([RES_NAME[r], s.inventory[r], v]); total += Math.abs(v - s.inventory[r]); if (v === 0) zero = true; }
      }
      if (!diff.length) return;
      if ((zero || total >= 5) && !confirm(`${zero ? 'A resource is being set to 0. ' : ''}${total >= 5 ? `This changes ${total} units at once. ` : ''}Continue to the override?`)) return;
      askOverride({ title: 'RESOURCE OVERRIDE', target, diff, extra: '<div class="hint">Sets the REAL tray. No request, no transfer, no Transport stamp; COM\'s board stays as reported; paid upkeep and repair costs stay paid.</div>', action: 'resource_override', payload: { sector: code, values }, confirmLabel: 'APPLY RESOURCE OVERRIDE' });
    });
  }

  function renderDrawer() {
    if (!drawerSector || !state.sectors[drawerSector]) return;
    const code = drawerSector;
    const s = state.sectors[code];
    const word = s.status_word || s.status;
    const live = s.faults.filter((f) => !f.resolved);
    const b = state.broadcast || { rows: {} };
    const rep = b.rows[code] || {};
    const [capLabel, capText] = capability(code, s);
    const waiting = (state.healing || []).filter((h) => h.sector === code && h.status === 'WAITING_FOR_MED');
    $('drawer-title').textContent = `${U.SECTOR_GLYPH[code] || ''} ${code} · ${s.name.toUpperCase()}`;
    $('drawer-sub').textContent = `${Math.round(s.integrity)}% HEALTH · ${word}`;

    const faultRow = (f) => `<div class="dr-fault${f.locked_until_s > 0 ? ' locked' : ''}">
        <div class="dr-fault-top"><b>${esc(f.code)}</b> ${esc(f.name)} <span class="hint">${U.severityPips(f.severity)} · −${f.decay_per_min}/min · ${f.locked_until_s > 0 ? `LOCKED ${f.locked_until_s}s` : esc(f.status)}${f.paused ? ' · DECAY PAUSED' : ''} · ${f.attempts} attempt${f.attempts === 1 ? '' : 's'}</span></div>
        <div class="hint">${f.reward ? `REPAIR REWARD: ${esc(typeof f.reward === 'string' ? f.reward : f.reward.text || '')}${f.reward_claimed ? ' (paid)' : ''}` : 'No reward'}${(f.armed || []).length ? ` · armed: ${esc(f.armed.join(', '))}` : ''}</div>
        ${faultDebug ? `<div class="dr-debug">answer ${esc(f.valid_codes.length ? f.valid_codes.join(' / ') : 'NONE — ghost, clear by hand')} · crew ${f.crew_required ?? '—'} · materials ${esc(Object.entries(f.resources_required || {}).map(([k, v]) => `${v} ${k}`).join(', ') || 'none')}${f.flavour ? `<br>${esc(f.flavour)}` : ''}</div>` : ''}
        <div class="row">
          <button data-ovr-clear="${esc(f.code)}" class="danger">FORCE RESOLVE</button>
          <button data-ovr-fast="${esc(f.code)}">DOUBLE DECAY</button>
          <button data-ovr-pause="${esc(f.code)}">${f.paused ? 'RESUME DECAY' : 'PAUSE DECAY'}</button>
        </div>
      </div>`;

    const html = `
      <section class="dr-sec"><h4>CURRENT STATE</h4>
        <div class="dr-state"><b class="${U.integrityClass(s.integrity)}">${Math.round(s.integrity)}%</b><span>${word}${s.brownout_by ? ` · brownout by ${esc(s.brownout_by)}` : ''}</span></div>
        <div class="bar ${U.integrityClass(s.integrity)}"><i style="width:${Math.max(0, s.integrity)}%"></i></div>
      </section>
      <section class="dr-sec"><h4>INVENTORY <span class="hint">real vs COM-reported — never substituted</span></h4>
        <table class="dr-table"><tr><th></th><th>REAL</th><th>COM REPORTED</th></tr>
        ${RESOURCES.map((r) => `<tr><td>${U.GLYPH[r]} ${RES_NAME[r]}</td><td class="${s.low[r] ? 'bad' : ''}">${s.inventory[r]}</td><td class="dim">${rep[r] ?? '—'}</td></tr>`).join('')}
        </table>
        <div class="hint">LAST COM UPDATE: ${rep.round_number != null ? `ROUND ${rep.round_number}` : 'NEVER'} · ${esc(rep.freshness || 'NOT UPDATED')}</div>
      </section>
      <section class="dr-sec"><h4>WORKERS</h4>
        <div class="dr-kv">${[['AVAILABLE', s.workforce.available], ['TOTAL', s.workforce.total], ['ACTIVE', s.workforce.active], ['INJURED', s.workforce.injured], ['LOANED OUT', s.workforce.loaned], ['BORROWED', s.workforce.borrowed]].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join('')}</div>
        ${waiting.length ? `<div class="hint">${waiting.length} injured waiting for Medical: ${esc(waiting.map((h) => h.worker_label).join(', '))}</div>` : ''}
      </section>
      <section class="dr-sec"><h4>ACTIVE FAULTS <span class="count">${live.length}</span> <button class="ghost tiny" id="dr-debug">${faultDebug ? 'HIDE DEBUG DETAILS' : 'VIEW DEBUG DETAILS'}</button></h4>
        ${live.map(faultRow).join('') || '<div class="hint">None active.</div>'}
        <div class="row"><button id="dr-trigger">TRIGGER FAULT HERE…</button></div>
      </section>
      <section class="dr-sec"><h4>TACTICAL OPPORTUNITIES <span class="count">${((s.opportunities || {}).tokens || []).length}</span></h4>
        ${((s.opportunities || {}).tokens || []).length ? `<div class="dr-kv">${(s.opportunities.tokens || []).map((t) => `<span><em>${esc(t.label)}</em>${esc(t.effect || '')}${t.fault_code ? ` · from ${esc(t.fault_code)}` : ' · granted by hand'}</span>`).join('')}</div>` : '<div class="hint">No tokens held.</div>'}
        ${((s.opportunities || {}).used || []).length ? `<div class="hint">Used: ${esc(s.opportunities.used.map((u) => `${u.label}${u.fault ? ` on ${u.fault}` : ''}`).join(' · '))}</div>` : ''}
      </section>
      <section class="dr-sec"><h4>ROUND CAPABILITY</h4>
        <div class="dr-kv"><span><em>${capLabel}</em>${esc(capText)}</span><span><em>NEXT UPKEEP</em>${s.upkeep_status === 'SHORTFALL' ? `⚠ SHORTFALL · missing ${esc(Object.entries(s.upkeep_short || {}).map(([k, v]) => `${v} ${k}`).join(', '))}` : 'READY'} (${esc(Object.entries(s.upkeep_delivery || {}).map(([k, v]) => `${v} ${k}`).join(', ') || 'none')})</span></div>
      </section>
      <details class="override-box dr-admin"${drawerAdmin ? ' open' : ''}><summary>ADMIN ACTIONS <span class="hint">direct state changes — each asks why and is logged</span></summary>
        <div class="dr-ovr">
          <div class="dr-ovr-row"><em>HEALTH</em>
            <button data-ovr-int="-10">−10 HEALTH</button><button data-ovr-int="-5">−5</button><button data-ovr-int="5">+5</button><button data-ovr-int="10">+10 HEALTH</button>
            <input type="number" id="dr-int-set" min="0" max="100" value="${Math.round(s.integrity)}" class="short"><button id="dr-int-go">SET</button>
          </div>
          ${resourceControlHtml(code, s)}
          <div class="dr-ovr-row"><em>WORKERS</em>
            <span class="stepper"><span class="n">active</span><button data-ovr-wf="-1">−</button><b>${s.workforce.active}</b><button data-ovr-wf="1">+</button></span>
            <span class="stepper"><span class="n">injured</span><button data-ovr-inj="-1">−</button><b>${s.workforce.injured}</b><button data-ovr-inj="1">+</button></span>
            <button id="dr-recover" ${s.workforce.injured ? '' : 'disabled'}>RECOVER 1</button>
          </div>
          <div class="dr-ovr-row"><em>TOKENS</em>
            <select id="dr-token" class="short">${['RESERVE_CREW', 'SECOND_CHANCE', 'EMERGENCY_REPAIR_KIT', 'STABILISER'].map((t) => `<option value="${t}">${t.replace(/_/g, ' ')}</option>`).join('')}</select>
            <button id="dr-token-grant">GRANT</button>
            ${Object.entries(((s.opportunities || {}).counts) || {}).map(([t, n]) => `<button data-ovr-revoke="${esc(t)}">REVOKE ${esc(t.replace(/_/g, ' '))}${n > 1 ? ` (×${n})` : ''}</button>`).join('')}
          </div>
          <div class="dr-ovr-row"><em>STATUS</em>
            <button id="dr-brown">${s.status === 'BROWNOUT' ? 'RESTORE FROM BROWNOUT' : 'BROWNOUT'}</button>
            <button id="dr-dark" class="${s.status === 'DARK' ? '' : 'danger'}">${s.status === 'DARK' ? 'RESTORE FROM DARK' : 'FORCE DARK'}</button>
            ${s.round_output && !s.round_output.used ? '<button id="dr-output">GENERATE OUTPUT FOR TABLE</button>' : ''}
          </div>
        </div>
      </details>`;
    const body = $('drawer-body');
    if (body.dataset.sig === html) return;
    body.dataset.sig = html;
    body.innerHTML = html;

    const on = (sel, fn) => { for (const b of body.querySelectorAll(sel)) b.addEventListener('click', () => fn(b)); };
    const target = `${code} · ${s.name.toUpperCase()}`;
    body.querySelector('#dr-debug').addEventListener('click', () => { faultDebug = !faultDebug; renderDrawer(); renderFaults(); });
    body.querySelector('#dr-trigger').addEventListener('click', () => pickFault(code));
    const admin = body.querySelector('.dr-admin');
    admin.addEventListener('toggle', () => { drawerAdmin = admin.open; });
    body.querySelector('#dr-token-grant').addEventListener('click', () => {
      const token = body.querySelector('#dr-token').value;
      askOverride({ title: 'GRANT OPPORTUNITY TOKEN', target, diff: [['TOKEN', '—', token.replace(/_/g, ' ')]], action: 'grant_opportunity', payload: { sector: code, token } });
    });
    on('[data-ovr-revoke]', (b) => {
      const token = b.dataset.ovrRevoke;
      askOverride({ title: 'REVOKE OPPORTUNITY TOKEN', target, diff: [['TOKEN', token.replace(/_/g, ' '), '—']], action: 'revoke_opportunity', payload: { sector: code, token } });
    });
    on('[data-ovr-int]', (b) => {
      const d = Number(b.dataset.ovrInt);
      askOverride({ title: 'ADJUST HEALTH', target, diff: [['HEALTH', `${Math.round(s.integrity)}%`, `${clamp(s.integrity + d)}%`]], action: 'adjust_integrity', payload: { sector: code, delta: d } });
    });
    body.querySelector('#dr-int-go').addEventListener('click', () => {
      const v = clamp(Number(body.querySelector('#dr-int-set').value));
      askOverride({ title: 'SET HEALTH', target, diff: [['HEALTH', `${Math.round(s.integrity)}%`, `${v}%`]], action: 'set_integrity', payload: { sector: code, value: v } });
    });
    wireResourceControl(body, code, s, target);
    on('[data-ovr-wf]', (b) => {
      const d = Number(b.dataset.ovrWf);
      askOverride({ title: 'CHANGE WORKER STATE', target, diff: [['ACTIVE WORKERS', s.workforce.active, Math.max(0, s.workforce.active + d)]], action: 'adjust_workforce', payload: { sector: code, active: d, injured: 0 } });
    });
    on('[data-ovr-inj]', (b) => {
      const d = Number(b.dataset.ovrInj);
      askOverride({ title: 'CHANGE WORKER STATE', target, diff: [['INJURED WORKERS', s.workforce.injured, Math.max(0, s.workforce.injured + d)]], action: 'adjust_workforce', payload: { sector: code, active: 0, injured: d } });
    });
    body.querySelector('#dr-recover').addEventListener('click', () => {
      askOverride({ title: 'RECOVER A WORKER BY HAND', target, diff: [['INJURED', s.workforce.injured, s.workforce.injured - 1], ['ACTIVE', s.workforce.active, s.workforce.active + 1]], extra: '<div class="hint">Medical Bay normally does this. Recovering by hand bypasses MED and its allowance.</div>', action: 'recover_worker', payload: { sector: code, count: 1 } });
    });
    body.querySelector('#dr-brown').addEventListener('click', () => {
      const to = s.status === 'BROWNOUT' ? 'ACTIVE' : 'BROWNOUT';
      if (confirm(`${to === 'BROWNOUT' ? 'BROWNOUT' : 'RESTORE'} ${code}? A brownout halves output and upkeep and holds workers back.`)) send({ type: 'set_status', sector: code, value: to });
    });
    body.querySelector('#dr-dark').addEventListener('click', () => {
      const to = s.status === 'DARK' ? 'ACTIVE' : 'DARK';
      askOverride({ title: to === 'DARK' ? 'FORCE DARK' : 'RESTORE FROM DARK', target, diff: [['STATUS', s.status, to]], extra: to === 'DARK' ? '<div class="hint">Its console locks and its people become refugees.</div>' : '', action: 'set_status', payload: { sector: code, value: to } });
    });
    const out = body.querySelector('#dr-output');
    if (out) out.addEventListener('click', () => askOverride({ title: 'GENERATE OUTPUT FOR TABLE', target, diff: [['ROUND OUTPUT', 'NOT GENERATED', `+${esc(invLine(s.round_output.amount))}`]], action: 'generate_output', payload: { sector: code } }));
    on('[data-ovr-clear]', (b) => {
      const f = live.find((x) => x.code === b.dataset.ovrClear);
      askOverride({ title: 'FORCE RESOLVE FAULT', target: `${f.code} · ${f.name} @ ${code}`, diff: [['FAULT', 'ACTIVE', 'CLEARED'], ['MATERIALS', 'in the tray', 'not consumed'], ['REWARD', f.reward ? f.reward.text : '—', 'NONE unless ticked']], extra: '<label class="modal-field"><input type="checkbox" id="ovr-pay"> ALSO PAY THE FAULT\'S REWARD (logged as an override)</label>', action: 'clear_fault', payload: { sector: code, fault_code: f.code, reason: 'facilitator cleared' } });
    });
    on('[data-ovr-fast]', (b) => {
      const f = live.find((x) => x.code === b.dataset.ovrFast);
      askOverride({ title: 'DOUBLE FAULT DECAY', target: `${f.code} @ ${code}`, diff: [['DECAY / MIN', f.decay_per_min, Math.round(f.decay_per_min * 2 * 10) / 10]], action: 'accelerate_fault', payload: { sector: code, fault_code: f.code, decay_per_min: Math.round(f.decay_per_min * 2 * 10) / 10 } });
    });
    on('[data-ovr-pause]', (b) => {
      const f = live.find((x) => x.code === b.dataset.ovrPause);
      askOverride({ title: f.paused ? 'RESUME FAULT DECAY' : 'PAUSE FAULT DECAY', target: `${f.code} @ ${code}`, diff: [['DECAY', f.paused ? 'PAUSED' : 'RUNNING', f.paused ? 'RUNNING' : 'PAUSED']], action: 'pause_fault', payload: { sector: code, fault_code: f.code, paused: !f.paused } });
    });
  }

  // -- system summaries on the overview --------------------------------------------------

  /** A labelled bar: value of max, filled in the accent unless a tone is given. */
  const meter = (value, max, tone = '') => `<div class="meter"><i class="${tone}" style="width:${max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0}%"></i></div>`;

  function renderSummaries() {
    const live = [];
    for (const s of Object.values(state.sectors)) for (const f of s.faults) if (!f.resolved) live.push({ ...f, sector: s.code });
    $('sum-faults').innerHTML = live.length
      ? `<b>${live.length} ACTIVE</b>${live.slice(0, 4).map((f) => `<div>${esc(f.sector)} ${esc(f.code)} <span class="hint">−${f.decay_per_min}/min</span></div>`).join('')}${live.length > 4 ? `<div class="hint">+${live.length - 4} more</div>` : ''}`
      : '<b class="ok">NONE ACTIVE</b>';
    const tc = state.transfer_capacity || {};
    const pend = (state.transfers || []).filter((t) => t.status === 'PENDING_TRN_APPROVAL').length;
    const open = (state.requests || []).filter((r) => r.status === 'REQUESTED').length;
    $('sum-transfers').innerHTML = `<b class="${tc.remaining ? '' : 'warn'}">${tc.used}/${tc.capacity} APPROVALS USED</b>${meter(tc.used, tc.capacity, tc.remaining ? '' : 'warn')}<div>${pend} waiting for TRN</div><div>${open} waiting for a supplier</div>`;
    const wf = Object.values(state.sectors).reduce((a, s) => ({ avail: a.avail + s.workforce.available, total: a.total + s.workforce.total, injured: a.injured + s.workforce.injured }), { avail: 0, total: 0, injured: 0 });
    const hc = state.healing_capacity || {};
    $('sum-workforce').innerHTML = `<b>${wf.avail}/${wf.total} AVAILABLE</b>${meter(wf.avail, wf.total, 'ok')}<div class="${wf.injured ? 'warn' : ''}">${wf.injured} injured</div><div>MED ${hc.used}/${hc.capacity} heals used</div>${meter(hc.used, hc.capacity, hc.remaining ? '' : 'warn')}`;
    const f = comFreshness();
    const a = (state.broadcast || {}).announcement;
    const fTotal = f.CURRENT + f.STALE + f.OUTDATED + f['NOT UPDATED'];
    const seg = (n, cls) => (fTotal && n ? `<i class="${cls}" style="width:${(n / fTotal) * 100}%"></i>` : '');
    $('sum-com').innerHTML = `<b class="${f.OUTDATED + f['NOT UPDATED'] ? 'warn' : ''}">${f.CURRENT} CURRENT · ${f.STALE} STALE · ${f.OUTDATED + f['NOT UPDATED']} OUTDATED/NOT UPDATED</b><div class="meter stack">${seg(f.CURRENT, 'ok')}${seg(f.STALE, 'warn')}${seg(f.OUTDATED + f['NOT UPDATED'], 'bad')}</div><div>${a ? `Broadcast: ${esc(a.headline)}` : 'No broadcast on the wall'}</div>`;
    const agr = state.agr || {};
    $('sum-agr').innerHTML = `<b class="${agr.used ? 'ok' : ''}">${agr.used ? 'INTERVENTION USED' : 'INTERVENTION READY'}</b><div>${agr.round || '—'} · ${(agr.offered || []).length} cards dealt${agr.used ? ` · ${esc(agr.selected)}` : ''}</div>`;
  }

  // -- EVENTS: faults (ACTIVE · SCHEDULED · LIBRARY) ---------------------------------------

  function renderFaults() {
    for (const b of $('fault-views').querySelectorAll('[data-fv]')) b.classList.toggle('on', b.dataset.fv === faultView);
    for (const p of document.querySelectorAll('#sub-faults .fv')) p.classList.toggle('on', p.id === `fv-${faultView}`);
    const live = [];
    for (const s of Object.values(state.sectors)) for (const f of s.faults) if (!f.resolved) live.push({ ...f, sector: s.code });
    $('fv-active-n').textContent = String(live.length);
    $('fv-sched-n').textContent = String((state.scheduled || []).length);
    const paid = Object.keys(state.rewards_claimed || {}).length;
    const held = Object.values(state.sectors).reduce((n, s) => n + (((s.opportunities || {}).tokens) || []).length, 0);
    $('fault-budget').textContent = `REWARDS PAID ${paid} · TOKENS HELD ${held} · ACTIVE SECTORS ${(state.active_sectors || []).join(' ')}`;
    const html = live.length ? `<div class="fa-head"><span></span><span>SECTOR</span><span>FAULT</span><span>DECAY</span><span>STATUS</span><span>REWARD</span><span><button class="ghost tiny" id="fa-debug">${faultDebug ? 'HIDE DEBUG DETAILS' : 'VIEW DEBUG DETAILS'}</button></span></div>`
      + live.map((f) => `<div class="fa-row${f.locked_until_s > 0 ? ' locked' : ''}" data-id="${esc(f.id)}">
          <span class="hint">${esc(f.id)}</span><span><b>${esc(f.sector)}</b></span><span><b>${esc(f.code)}</b> ${esc(f.name)}</span>
          <span>−${f.decay_per_min}/min${f.paused ? ' · PAUSED' : ''}</span>
          <span>${f.locked_until_s > 0 ? `LOCKED ${f.locked_until_s}s` : esc(f.status)} · ${f.attempts} att</span>
          <span class="hint">${f.reward ? esc(typeof f.reward === 'string' ? f.reward : f.reward.text || '') : '—'}${f.reward_claimed ? ' ✓' : ''}</span>
          <span class="fa-acts"><button data-fa-open="${esc(f.sector)}">OPEN SECTOR</button></span>
          ${faultDebug ? `<div class="dr-debug fa-debug">answer ${esc(f.valid_codes.length ? f.valid_codes.join(' / ') : 'NONE — ghost')} · crew ${f.crew_required ?? '—'} · materials ${esc(Object.entries(f.resources_required || {}).map(([k, v]) => `${v} ${k}`).join(', ') || 'none')}${f.procedure ? ` · ${esc(String(f.procedure).slice(0, 120))}` : ''}${f.flavour ? `<br>${esc(f.flavour)}` : ''}</div>` : ''}
        </div>`).join('')
      : '<div class="hint">No active faults. Trigger one from the LIBRARY, a preset wave, or the pressure dial.</div>';
    if ($('faults-active').dataset.sig !== html) {
      $('faults-active').dataset.sig = html;
      $('faults-active').innerHTML = html;
      const dbg = $('faults-active').querySelector('#fa-debug');
      if (dbg) dbg.addEventListener('click', () => { faultDebug = !faultDebug; renderFaults(); renderDrawer(); });
      for (const b of $('faults-active').querySelectorAll('[data-fa-open]')) b.addEventListener('click', () => openSector(b.dataset.faOpen));
    }
  }

  function renderPresets() {
    const presets = (state.scenario && state.scenario.fault_presets) || [];
    const html = presets.map((p) => `<button data-preset="${esc(p.id)}">▶ ${esc(p.name)} <span class="hint">${p.items.length} faults · ${esc([...new Set(p.items.map((i) => i.sector))].join(' '))}</span></button>`).join('') || '<div class="hint">None in this scenario.</div>';
    if ($('fault-presets').dataset.sig !== html) {
      $('fault-presets').dataset.sig = html;
      $('fault-presets').innerHTML = html;
      for (const b of $('fault-presets').querySelectorAll('button')) b.addEventListener('click', () => previewPreset(b.dataset.preset));
    }
    const sc = state.scheduled || [];
    const sh = sc.map((s) => `<div class="sc"><b>${U.mmss(s.in_s)}</b> ${s.kind === 'fault' ? `${esc(s.fault_code)} → ${esc(s.sector)}` : `event ${esc(s.event_id)}${s.target ? ' → ' + esc(s.target) : ''}`} <span class="hint">${esc(s.source || '')}</span><button data-cancel="${esc(s.id)}">CANCEL</button></div>`).join('') || '<div class="hint">Nothing queued.</div>';
    if ($('scheduled').dataset.sig !== sh) {
      $('scheduled').dataset.sig = sh;
      $('scheduled').innerHTML = sh;
      for (const b of $('scheduled').querySelectorAll('[data-cancel]')) b.addEventListener('click', () => send({ type: 'cancel_scheduled', id: b.dataset.cancel }));
    }
  }

  function renderInjects() {
    if (!content) return;
    const round = $('f-round').value;
    const sector = $('f-sector').value;
    const sev = $('f-sev').value;
    const proc = $('f-proc').value;
    const text = $('f-text').value.trim().toUpperCase();
    const active = activeFaultCodes();
    const inGroup = (f) => !round || (round === 'late' ? !!f.late_shift : round === 'chain' ? !!f.reference_chain : f.round === round);
    const rows = content.faults.faults.filter((f) =>
      inGroup(f) && (!sector || f.sector === sector) && (!proc || f.procedure === proc) &&
      (!sev || String(f.severity) === sev) && (!text || f.code.includes(text) || f.name.toUpperCase().includes(text)));
    $('injects').innerHTML = rows.map((f) => {
      const tags = [];
      if (f.valid_codes.length === 0) tags.push('<span class="tag ghost">GHOST</span>');
      if (f.valid_codes.length > 1) tags.push('<span class="tag multi">2 CODES</span>');
      if (f.injures_workforce > 0) tags.push(`<span class="tag injury">−${f.injures_workforce}👤</span>`);
      if ((f.spec_refs || []).some((r) => r.binder !== f.sector)) tags.push('<span class="tag cross">X-SECTOR</span>');
      // THREE VALUES (2026-10-06): every sector's P-08 and P-09. Pace them in from Round 5; never all at once.
      if ((f.spec_refs || []).length >= 3) tags.push('<span class="tag values">3 VALUES</span>');
      // LATE SHIFT (2026-10-05): its procedure, and the word a P-10 carries.
      if (f.late_shift) tags.push(`<span class="tag late">${esc(f.procedure)}</span>`);
      if (f.time_critical) tags.push('<span class="tag timed">TIME-CRITICAL</span>');
      return `<div class="inject${active.has(f.code) ? ' active' : ''}">
          <span class="code">${f.code}</span><span class="sec">${f.sector} ${esc(String(f.round || ''))}${f.reference_chain ? ' CHAIN' : f.late_shift ? ' LATE' : ''}</span>
          <span class="nm" title="${esc(f.name)}">${U.severityPips(f.severity)} ${esc(f.name)}</span>
          <span class="tags">${tags.join('')}<button data-fire="${f.code}" data-sector="${f.sector}"${active.has(f.code) ? ' disabled' : ''}>${active.has(f.code) ? 'LIVE' : 'TRIGGER'}</button></span>
        </div>`;
    }).join('') || '<div class="hint">No faults match.</div>';
    for (const btn of $('injects').querySelectorAll('button[data-fire]')) {
      btn.addEventListener('click', () => confirmTrigger(btn.dataset.fire, btn.dataset.sector));
    }
  }

  // -- EVENTS: false telemetry (FALSE_TELEMETRY_V1, 2026-10-06) ------------------------------
  /*
    A fault that is not one. The admin aims a template at a sector; the target
    sees an alert with no procedure, COM alone is told it is false, and COM
    withdraws it with a correction on the City Broadcast. The templates and the
    alerts come off the control frame (state.false_telemetry); nothing here is
    typed twice. Health, stock, workers and real faults are never touched.
  */
  let ftBuilt = false;
  function ftPayload() {
    return {
      type: 'false_alert_fire', sector: $('ft-sector').value, template: $('ft-template').value,
      severity: Number($('ft-sev').value), decay: Number($('ft-decay').value),
    };
  }
  function ftTemplates() {
    const ft = (state && state.false_telemetry) || { templates: [] };
    const sector = $('ft-sector').value;
    // the sector's own templates first, then the rest (a template may be aimed anywhere)
    return [...ft.templates.filter((x) => x.sector === sector), ...ft.templates.filter((x) => x.sector !== sector)];
  }
  function ftFillTemplates() {
    const sel = $('ft-template');
    const keep = sel.value;
    const list = ftTemplates();
    sel.innerHTML = list.map((x) => `<option value="${esc(x.code)}">${esc(x.code)} · ${esc(x.name)}${x.sector !== $('ft-sector').value ? ` (${esc(x.sector)})` : ''}</option>`).join('');
    if (list.some((x) => x.code === keep)) sel.value = keep;
    const tpl = list.find((x) => x.code === sel.value);
    if (tpl && !$('ft-sev').dataset.touched) $('ft-sev').value = String(tpl.default_severity);
    if (tpl && !$('ft-decay').dataset.touched) $('ft-decay').value = String(tpl.default_display_decay_rate);
  }
  function ftFire() {
    const ft = state.false_telemetry || {};
    if (!$('ft-template').value) return;
    if (ft.com_blind && !confirm(`${ft.warn_com_blind || 'COM telemetry is currently unavailable.'}\n\nFire the false alert anyway?`)) return;
    send({ ...ftPayload(), override: !!ft.com_blind });
  }
  function ftView(id) {
    const a = ((state.false_telemetry || {}).alerts || []).find((x) => x.id === id);
    if (!a) return;
    const when = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');
    openPicker(`FALSE TELEMETRY — ${a.fault_code} → ${a.target_sector}`, `
      <div class="confirm-card">
        <div class="cc-title">${esc(a.fault_code)} · ${esc(a.name)}</div>
        <div class="cc-line">${esc(a.description)}</div>
        <div class="cc-line">displayed ${U.severityPips(a.display_severity)} · decay shown −${a.display_decay_rate}/min · real decay 0 · ${esc(a.status_word || a.status)}${a.live ? ' · expires at round end' : ''}${a.round_ended ? ` · round ${esc(String(a.round_ended).replace(/^R/, ''))} ended` : ''}${a.com_published_before_expiry ? ` · COM communicated before expiry: ${esc(a.com_published_before_expiry)}` : ''}</div>
        <div class="cc-chain">
          <div>FIRED ${esc(when(a.created_at))} · ROUND ${esc(String(a.created_round).replace(/^R/, ''))} · by ${esc(a.created_by)}${a.com_telemetry_blind_at_fire ? ' · COM BLIND AT FIRE' : ''}</div>
          <div>TARGET OPENED ${esc(when(a.target_opened_at))} · REPAIR ATTEMPTS ${a.repair_attempts}${a.first_repair_attempt_at ? ` (first ${esc(when(a.first_repair_attempt_at))})` : ''} · REQUESTS RAISED WHILE LIVE ${a.related_requests}</div>
          <div>COM NOTIFIED ${esc(when(a.com_notified_at))} · CORRECTION PREPARED ${esc(when(a.prepared_at))} · PUBLISHED ${esc(when(a.com_published_at))}${a.resolved_at ? ` · ENDED ${esc(when(a.resolved_at))} after ${U.mmss(a.elapsed_s)}` : ''}</div>
          ${a.correction ? `<div>CORRECTION: "${esc(a.correction.headline)}" — ${esc(a.correction.message)}</div>` : ''}
          <em>Facilitator only — the target sees a fault with no procedure; COM sees FALSE POSITIVE CONFIRMED.</em>
        </div>
      </div>`);
  }
  function renderFalseTelemetry() {
    const ft = state.false_telemetry;
    if (!ft) return;
    if (!ftBuilt) {
      ftBuilt = true;
      $('ft-sector').innerHTML = sectorCodes().map((c) => `<option value="${c}">${c}</option>`).join('');
      $('ft-sector').addEventListener('change', () => { delete $('ft-sev').dataset.touched; delete $('ft-decay').dataset.touched; ftFillTemplates(); renderFalseTelemetry(); });
      $('ft-template').addEventListener('change', () => { delete $('ft-sev').dataset.touched; delete $('ft-decay').dataset.touched; ftFillTemplates(); });
      $('ft-sev').addEventListener('change', () => { $('ft-sev').dataset.touched = '1'; });
      $('ft-decay').addEventListener('change', () => { $('ft-decay').dataset.touched = '1'; });
      $('ft-fire').addEventListener('click', ftFire);
      ftFillTemplates();
    }
    const live = (ft.alerts || []).filter((a) => a.live);
    $('fv-ft-n').textContent = String(live.length);
    const warn = [];
    if ($('ft-sector').value === 'COM') warn.push('Targeting COM is allowed, but the learning value is lower because COM is also the sector that receives private verification.');
    if (ft.com_blind) warn.push(`${ft.warn_com_blind} (COM is ${ft.com_status}.)`);
    if (live.length >= 1) warn.push(`${live.length} false alert${live.length === 1 ? '' : 's'} live — one at a time is the recommendation.`);
    $('ft-warn').textContent = warn.join(' ');
    const when = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');
    const flag = (on, word) => `<span class="ft-flag${on ? ' on' : ''}">${on ? '✓' : '·'} ${word}</span>`;
    // what is left of the round: the alert goes when it ends, by the existing round change
    const clk = state.round_clock || {};
    const left = Number.isFinite(Number(clk.remaining_s)) ? U.mmss(Math.max(0, Number(clk.remaining_s))) : null;
    const rows = [...live, ...(ft.alerts || []).filter((a) => !a.live).slice(0, 8)];
    const html = rows.length ? rows.map((a) => `<div class="ft-row${a.live ? ' live' : ''}" data-id="${esc(a.id)}">
        <span><b>${esc(a.fault_code)}</b> → <b>${esc(a.target_sector)}</b></span>
        <span>${esc(when(a.created_at))} · R${esc(String(a.created_round).replace(/^R/, ''))}</span>
        <span class="ft-status ${esc(a.status)}">${esc(a.status_word || a.status)}${a.live ? `<em>EXPIRES AT ROUND END${left ? ` · ${left} LEFT` : ''}</em>` : ''}</span>
        <span class="ft-flags">${flag(a.target_opened, 'OPENED')}${flag(a.target_attempted, 'TRIED A CODE')}${flag(a.com_notified, 'COM TOLD')}${flag(!!a.prepared_at, 'PREPARED')}${flag(a.com_published, 'PUBLISHED')}</span>
        <span class="ft-elapsed" data-ft-elapsed="${a.live ? esc(a.created_at) : ''}">${U.mmss(a.elapsed_s)}</span>
        <span class="fa-acts"><button data-ft-view="${esc(a.id)}">VIEW</button>${a.live ? `<button data-ft-cancel="${esc(a.id)}" title="recovery only: withdraws the alert quietly">CANCEL ALERT</button><button data-ft-clear="${esc(a.id)}" class="danger" title="recovery only: the alert leaves on its own when the round ends">FORCE CLEAR</button>` : ''}</span>
      </div>`).join('') : '<div class="hint">None. Fire one above — Round 4 onward is the recommendation, and one at a time. An alert lives until its round ends; COM\'s correction informs the city and does not remove it.</div>';
    if ($('ft-list').dataset.sig !== html) {
      $('ft-list').dataset.sig = html;
      $('ft-list').innerHTML = html;
      for (const b of $('ft-list').querySelectorAll('[data-ft-view]')) b.addEventListener('click', () => ftView(b.dataset.ftView));
      for (const b of $('ft-list').querySelectorAll('[data-ft-cancel]')) b.addEventListener('click', () => send({ type: 'false_alert_cancel', id: b.dataset.ftCancel }));
      for (const b of $('ft-list').querySelectorAll('[data-ft-clear]')) b.addEventListener('click', () => send({ type: 'false_alert_force_clear', id: b.dataset.ftClear }));
    }
  }
  setInterval(() => {
    for (const el of document.querySelectorAll('[data-ft-elapsed]')) {
      if (!el.dataset.ftElapsed) continue;
      el.textContent = U.mmss(Math.max(0, Math.round((Date.now() - Date.parse(el.dataset.ftElapsed)) / 1000)));
    }
  }, 1000);

  // -- EVENTS: timeline ----------------------------------------------------------------

  function describe(item) {
    switch (item.kind) {
      case 'fault': return `${item.fault_code} → ${item.sector}`;
      case 'event': return `EVENT ${item.event_id}${item.sector ? ' → ' + item.sector : ''}`;
      case 'council': return 'CALL COUNCIL';
      case 'core': return `CORE OUTPUT → ${item.value}%`;
      case 'announce': return `ANNOUNCE: ${item.text}`;
      case 'alert': return `ALERT: ${item.text}`;
      case 'cycle': return 'PROCESS UPKEEP';
      default: return item.kind;
    }
  }

  function renderTimeline() {
    $('tl-round').textContent = `Round ${state.round_number}`;
    const items = state.timeline || [];
    let ready = 0;
    const html = items.map((it) => {
      if (it.status === 'READY') ready += 1;
      return `<div class="tl ${it.status}">
        <span class="off">${U.mmss(it.offset_s)}</span>
        <span class="what"><b>${esc(describe(it))}</b>${it.note ? `<span class="nt">${esc(it.note)}</span>` : ''}<span class="md">${it.mode} · ${it.status === 'READY' ? 'READY TO FIRE' : it.status}${it.result ? ' · ' + esc(it.result) : ''}${it.transition && it.status !== 'FIRED' && it.status !== 'SKIPPED' ? ' · NOTHING PLAYS ON START — YOURS TO FIRE' : ''}</span></span>
        <span class="acts">${it.status === 'PENDING' || it.status === 'READY'
          ? `<button class="fire" data-fire="${it.id}">${it.status === 'READY' ? 'FIRE NOW' : 'FIRE'}</button><button data-delay="${it.id}">+2:00</button><button data-skip="${it.id}">SKIP</button>` : ''}</span>
      </div>`;
    }).join('') || '<div class="hint">No script for this round. Author one in the scenario file under timelines.</div>';
    if ($('timeline').dataset.sig !== html) {
      $('timeline').dataset.sig = html;
      $('timeline').innerHTML = html;
      for (const b of $('timeline').querySelectorAll('[data-fire]')) b.addEventListener('click', () => send({ type: 'timeline_fire', id: b.dataset.fire }));
      for (const b of $('timeline').querySelectorAll('[data-skip]')) b.addEventListener('click', () => send({ type: 'timeline_skip', id: b.dataset.skip }));
      for (const b of $('timeline').querySelectorAll('[data-delay]')) b.addEventListener('click', () => send({ type: 'timeline_delay', id: b.dataset.delay, seconds: 120 }));
    }
    const tab = document.querySelector('.subnav[data-for="events"] [data-sub="timeline"]');
    tab.classList.toggle('attn', ready > 0);
    tab.textContent = ready ? `TIMELINE (${ready})` : 'TIMELINE';
    navBadge('timeline', ready, 'hot');
  }

  // -- EVENTS: pressure ------------------------------------------------------------------

  for (const btn of $('dial').querySelectorAll('button')) {
    btn.addEventListener('click', () => {
      const k = btn.dataset.dial;
      if (k === 'fault' || k === 'second') return pickFault();
      if (k === 'injure') return quick('injure');
      if (k === 'blackout') return startBlackout();
      if (k === 'cancel_supply') return pickSector('CANCEL SUPPLY — which sector?', (s) => send({ type: 'fire_event', event_id: 'cancel_supply', target: s }));
      return send({ type: 'fire_event', event_id: k });
    });
  }
  function startBlackout() {
    if (!confirm('INITIATE ROLLING BLACKOUT — brownout rotates through every sector until you end it. Continue?')) return;
    send({ type: 'rolling_blackout', confirm: true });
  }
  $('btn-end-blackout').addEventListener('click', () => send({ type: 'end_blackout' }));

  function renderEvents() {
    const events = (state.scenario && state.scenario.events) || [];
    const codes = sectorCodes();
    const html = events.map((e) => `<div class="ev">
        <span class="nm">${esc(e.name)}</span>
        ${e.targets === 'PICK' ? `<select data-target="${esc(e.id)}">${codes.map((c) => `<option value="${c}">${c}</option>`).join('')}</select>` : `<span class="hint">${Array.isArray(e.targets) ? e.targets.join('+') : e.targets}</span>`}
        <button data-event="${esc(e.id)}">FIRE</button>
        <span class="ds">${esc(e.description || '')} · ${esc(e.visibility || 'ADMIN_ONLY')}</span>
      </div>`).join('');
    if ($('events').dataset.sig !== html) {
      $('events').dataset.sig = html;
      $('events').innerHTML = html;
      for (const b of $('events').querySelectorAll('[data-event]')) {
        b.addEventListener('click', () => {
          const sel = $('events').querySelector(`[data-target="${b.dataset.event}"]`);
          send({ type: 'fire_event', event_id: b.dataset.event, target: sel ? sel.value : null });
        });
      }
    }
    const eff = state.effects || [];
    $('effects').innerHTML = eff.map((e) => `<div class="ef"><b>${esc(e.kind)}</b> ${esc(e.target)} ${e.remaining_s != null ? `<span data-cd-effect="${e.id}">${U.mmss(e.remaining_s)}</span>` : ''}${e.cycles_remaining != null ? `${e.cycles_remaining} round(s)` : ''} <span class="hint">${esc(e.source || '')}</span></div>`).join('') || '<div class="hint">None.</div>';
  }

  // -- EVENTS: city events (CITY_EVENTS_V1, 2026-10-06) ----------------------------------------
  /*
    Ten facilitator-triggered, city-wide events — five GOOD, five BAD — from
    lib/city-events.json, read off the control frame (state.city_events) so
    no number is typed here. ACTIVATE is one press: no modal, no second
    button. The server is authoritative: the press sends activate_city_event
    and the card changes only when the next frame says so (USED THIS ROUND /
    PENDING). The button is disabled the moment it is pressed, and the server
    refuses a repeat anyway, so a double-click applies the event once.
  */
  function renderCityEvents() {
    const ce = state.city_events;
    if (!ce) return;
    const when = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');
    const rn = (r) => String(r || '').replace(/^R/, '');
    // ACTIVE / INACTIVE (2026-10-06): an inactive card offers ACTIVATE, an active one DEACTIVATE,
    // with a GREEN or RED ACTIVE indicator; a card used this round and no longer active waits.
    const cardHtml = (e) => `<div class="ce-card ${e.type === 'GOOD' ? 'good' : 'bad'}${e.active ? ' active' : ''}">
        <div class="ce-head"><span class="ce-type">${esc(e.type)}</span><b class="ce-name">${esc(e.name)}</b><span class="ce-state">${e.active ? 'ACTIVE' : 'INACTIVE'}</span></div>
        <p class="ce-desc">${esc(e.description)}</p>
        <div class="ce-fx">${esc(e.effect_summary)}</div>
        ${e.active ? `<div class="ce-live">ROUND ${esc(rn(e.activated_round))} · ${esc(when(e.activated_at))} · ${esc(e.remaining || '')}</div>` : ''}
        <div class="ce-foot"><span class="ce-dur">${esc(String(e.duration || '').replace(/_/g, ' '))}</span><button data-ce="${esc(e.id)}" data-act="${e.active ? 'deactivate' : 'activate'}" class="${e.status === 'available' ? 'primary' : e.active ? 'ce-off' : ''}"${e.status === 'available' || e.active ? '' : ' disabled'}>${esc(e.button)}</button></div>
      </div>`;
    const press = (b) => {
      if (b.disabled) return;
      b.disabled = true;
      b.textContent = 'SENDING…';
      send({ type: b.dataset.act === 'deactivate' ? 'deactivate_city_event' : 'activate_city_event', event_id: b.dataset.ce });
    };
    for (const [host, type] of [['ce-good', 'GOOD'], ['ce-bad', 'BAD']]) {
      const html = (ce.events || []).filter((e) => e.type === type).map(cardHtml).join('');
      if ($(host).dataset.sig !== html) {
        $(host).dataset.sig = html;
        $(host).innerHTML = html;
        for (const b of $(host).querySelectorAll('[data-ce]')) b.addEventListener('click', () => press(b));
      }
    }
    // ACTIVE CITY EVENTS: one row per activation, newest last, with what still runs and DEACTIVATE.
    const act = ce.active_events || [];
    const ah = act.length
      ? act.map((a) => `<div class="ce-row ${a.type === 'GOOD' ? 'good' : 'bad'}"><span class="tag ${a.type === 'GOOD' ? 'good' : 'bad'}">${esc(a.type)}</span><b>${esc(a.name)}</b><span class="hint">ROUND ${esc(rn(a.activated_round))} · ${esc(when(a.activated_at))}</span><span class="ce-rem">${esc(a.remaining || '')}</span><span class="ce-state on">ACTIVE</span><button data-ce="${esc(a.event_id)}" data-act="deactivate" class="ce-off">DEACTIVATE</button></div>`).join('')
      : '<div class="hint">None active. An event stays here until DEACTIVATE or until its lasting effects end by themselves; the history below keeps what happened.</div>';
    if ($('ce-active').dataset.sig !== ah) {
      $('ce-active').dataset.sig = ah;
      $('ce-active').innerHTML = ah;
      for (const b of $('ce-active').querySelectorAll('[data-ce]')) b.addEventListener('click', () => press(b));
    }
    const hist = ce.history || [];
    const ended = (h) => (h.ended_at ? ` · ${h.ended_by === 'deactivate' ? 'DEACTIVATED' : 'ENDED'} ${when(h.ended_at)}` : '');
    const hh = hist.length
      ? hist.map((h) => `<div class="ce-hist"><span class="ft">${when(h.t)}</span><span class="tag ${h.type === 'GOOD' ? 'good' : 'bad'}">${esc(h.type)}</span><b>${esc(h.name)}</b><span class="hint">ROUND ${esc(rn(h.round))} · ${esc(h.by || 'facilitator')}${esc(ended(h))}</span></div>`).join('')
      : '<div class="hint">None this run.</div>';
    if ($('ce-history').dataset.sig !== hh) { $('ce-history').dataset.sig = hh; $('ce-history').innerHTML = hh; }
  }

  $('btn-alert').addEventListener('click', () => {
    const title = $('alert-title').value.trim();
    if (!title) return;
    send({ type: 'alert', title, subtitle: $('alert-sub').value.trim(), big: $('alert-big').value.trim() });
    $('alert-title').value = ''; $('alert-sub').value = ''; $('alert-big').value = '';
  });
  $('btn-dismiss-alert').addEventListener('click', () => send({ type: 'dismiss_alert' }));
  $('btn-announce').addEventListener('click', () => {
    const text = $('announce-text').value.trim();
    if (!text) return;
    send({ type: 'announce', text, sector: $('announce-target').value || null });
    $('announce-text').value = '';
  });
  $('announce-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-announce').click(); });
  for (const btn of document.querySelectorAll('[data-sting]')) btn.addEventListener('click', () => send({ type: 'sting', sound: btn.dataset.sting }));

  // -- EVENTS: AI ATTACKS (2026-12-08) ---------------------------------------------------
  /*
    The facilitator sends the AI at one sector (or RANDOM). The server owns the
    countdown, the HIDE window and the damage; this panel only shows the frame:
    attacks left this round, the warning running now (with CALL OFF), who is
    hiding and what it would cost them to come out (with RELEASE FREE), and the
    run's history. Nothing here fires by itself.
  */
  const AI_REASON = {
    ai_disabled: 'AI ATTACKS ARE SWITCHED OFF IN THIS SCENARIO',
    run_ended: 'THE SIMULATION HAS ENDED',
    ai_not_this_round: 'NOT IN THIS ROUND',
    ai_attack_running: 'AN ATTACK IS ALREADY COUNTING DOWN',
    ai_no_attacks_left: 'NO ATTACKS LEFT THIS ROUND',
    ai_target_hidden: 'THAT SECTOR IS ALREADY HIDING',
    ai_target_unavailable: 'THAT SECTOR CANNOT BE TARGETED (DARK OR OUT OF PLAY)',
    ai_no_target: 'NO SECTOR CAN BE TARGETED',
    ai_no_attack_running: 'NO ATTACK IS RUNNING',
    ai_not_hidden: 'THAT SECTOR IS NOT HIDING',
    ai_still_coming: 'THE AI IS STILL COMING FOR THAT SECTOR',
    unknown_sector: 'UNKNOWN SECTOR',
  };
  const aiReason = (r) => AI_REASON[r] || String(r || 'refused').toUpperCase().replace(/_/g, ' ');
  const AI_HIST = {
    attack: (h) => (h.outcome === 'HIT' ? `<span class="tag injury">HIT</span><b>${esc(h.target)}</b><span class="hint">−${esc(h.damage)} HEALTH · ${esc(h.health_before)}% → ${esc(h.health_after)}%</span>`
      : h.outcome === 'HID' ? `<span class="tag ok-tag">HID</span><b>${esc(h.target)}</b><span class="hint">hid with ${esc(h.hid_with_s)} s to spare · no damage</span>`
        : `<span class="tag">MISSED</span><b>${esc(h.target)}</b><span class="hint">already DARK</span>`),
    cancelled: (h) => `<span class="tag">CALLED OFF</span><b>${esc(h.target)}</b><span class="hint">${h.reason === 'round_change' ? 'the round changed' : 'by the facilitator'}</span>`,
    unhide: (h) => `<span class="tag">UNHIDE</span><b>${esc(h.sector)}</b><span class="hint">paid ${esc(aiPrice(h.paid))} · hidden ${esc(U.mmss(h.hidden_s))}</span>`,
    release: (h) => `<span class="tag cross">RESCUE</span><b>${esc(h.sector)}</b><span class="hint">released by ${esc(h.payer)} for ${esc(aiPrice(h.paid))} · hidden ${esc(U.mmss(h.hidden_s))}</span>`,
    facilitator_release: (h) => `<span class="tag">FREED</span><b>${esc(h.sector)}</b><span class="hint">released by the facilitator · hidden ${esc(U.mmss(h.hidden_s))}</span>`,
    round_release: (h) => `<span class="tag">NEW ROUND</span><b>${esc(h.sector)}</b><span class="hint">came out free · hidden ${esc(U.mmss(h.hidden_s))}</span>`,
    dark: (h) => `<span class="tag injury">DARK</span><b>${esc(h.sector)}</b><span class="hint">went DARK while hiding</span>`,
  };
  const aiPrice = (p) => Object.entries(p || {}).map(([k, v]) => `${v} ${k.toUpperCase()}`).join(' + ') || '—';

  function renderAi() {
    const ai = state.ai_attacks;
    if (!ai) return;
    const left = $('ai-quick-left');
    if (!ai.enabled) {
      $('ai-rule').textContent = 'switched off in this scenario (ai_attacks.enabled)';
      $('ai-left').textContent = 'OFF';
      $('ai-fire').disabled = true;
      $('btn-ai-quick').disabled = true;
      left.textContent = 'OFF';
      return;
    }
    const c = ai.config;
    $('ai-rule').textContent = `from Round ${ai.from_round_number} · ${ai.per_round} a round · ${c.warning_s} s to hide · −${c.health_damage} HEALTH if not hidden · UNHIDE ${c.unhide_text.join(', else ')} · RELEASE ${c.release_text}`;
    const blocked = state.mode === 'ENDED' ? 'run_ended' : !ai.round_allowed ? 'ai_not_this_round' : ai.pending ? 'ai_attack_running' : ai.left <= 0 ? 'ai_no_attacks_left' : !ai.targetable.length ? 'ai_no_target' : null;
    $('ai-left').textContent = ai.round_allowed ? `${ai.left} OF ${ai.per_round} LEFT THIS ROUND` : `STARTS IN ROUND ${ai.from_round_number}`;
    left.textContent = ai.round_allowed ? `${ai.left}/${ai.per_round} LEFT` : `FROM ROUND ${ai.from_round_number}`;
    $('ai-why').textContent = blocked ? aiReason(blocked) : 'RANDOM picks among the sectors that are not hiding and not DARK.';
    $('ai-fire').disabled = !!blocked;
    // The target list: RANDOM, then every sector — the ones the AI cannot reach are greyed out.
    const sel = $('ai-target');
    const opts = `<option value="">RANDOM</option>` + Object.keys(state.sectors).map((code) => {
      const ok = ai.targetable.includes(code);
      const why = ok ? '' : (ai.hidden.some((h) => h.code === code) ? ' — HIDING' : ' — DARK');
      return `<option value="${esc(code)}"${ok ? '' : ' disabled'}>${esc(code)}${why}</option>`;
    }).join('');
    if (sel.dataset.sig !== opts) {
      const keep = sel.value;
      sel.dataset.sig = opts;
      sel.innerHTML = opts;
      if (keep && ai.targetable.includes(keep)) sel.value = keep;
    }
    // INCOMING: the warning running now.
    const p = ai.pending;
    const live = p
      ? `<div class="ai-row incoming${p.hidden ? ' hid' : ''}"><span class="tag injury">INCOMING</span><b>${esc(p.target)}</b><span class="ai-count" data-ai-count>${esc(p.remaining_s)} s</span><span class="hint">${p.hidden ? 'HIDDEN — the AI will find nothing' : `NOT HIDDEN — will lose ${esc(p.damage)} HEALTH`}</span><button id="ai-cancel" class="ghost">CALL OFF</button></div>`
      : (ai.last && ai.last.outcome ? `<div class="hint">No attack running. Last: ${esc(ai.last.target)} — ${esc(ai.last.outcome === 'HIT' ? `HIT, −${ai.last.damage} HEALTH` : ai.last.outcome === 'HID' ? 'HID IN TIME' : ai.last.outcome)}.</div>` : '<div class="hint">No attack running.</div>');
    if ($('ai-live').dataset.sig !== live) {
      $('ai-live').dataset.sig = live;
      $('ai-live').innerHTML = live;
      const cancel = $('ai-cancel');
      if (cancel) cancel.addEventListener('click', () => { cancel.disabled = true; send({ type: 'ai_attack_cancel' }); });
    }
    // HIDING: who, for how long, what their way out costs.
    const hid = ai.hidden.length
      ? ai.hidden.map((h) => `<div class="ai-row"><span class="tag">HIDING</span><b>${esc(h.code)}</b><span class="hint">since round ${esc(String(h.round || '').replace(/^R/, ''))} · ${esc(U.mmss(h.hidden_s))} hidden · UNHIDE: ${esc(h.unhide)}</span><button data-ai-release="${esc(h.code)}" class="ghost">RELEASE FREE</button></div>`).join('')
      : '<div class="hint">Nobody is hiding.</div>';
    if ($('ai-hidden').dataset.sig !== hid) {
      $('ai-hidden').dataset.sig = hid;
      $('ai-hidden').innerHTML = hid;
      for (const b of $('ai-hidden').querySelectorAll('[data-ai-release]')) {
        b.addEventListener('click', () => {
          if (!confirm(`Release ${b.dataset.aiRelease} from hiding for free?\n\nNobody pays. The table's console unlocks at once.`)) return;
          b.disabled = true;
          send({ type: 'ai_release_sector', sector: b.dataset.aiRelease });
        });
      }
    }
    const when = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');
    const hh = (ai.history || []).length
      ? ai.history.map((h) => `<div class="ce-hist"><span class="ft">${when(h.at)}</span>${(AI_HIST[h.kind] || (() => `<b>${esc(h.kind)}</b>`))(h)}<span class="hint">ROUND ${esc(String(h.round || '').replace(/^R/, ''))}</span></div>`).join('')
      : '<div class="hint">None this run.</div>';
    if ($('ai-history').dataset.sig !== hh) { $('ai-history').dataset.sig = hh; $('ai-history').innerHTML = hh; }
  }
  $('ai-fire').addEventListener('click', () => {
    const b = $('ai-fire');
    if (b.disabled) return;
    b.disabled = true;
    b.textContent = 'SENDING…';
    send({ type: 'ai_attack', target: $('ai-target').value || null });
  });
  $('btn-ai-quick').addEventListener('click', () => go('events', 'ai'));

  // -- EVENTS: rolling blackout status (its dial and END are on the PRESSURE tab) -------

  function renderBlackout() {
    const b = state.blackout || {};
    $('blackout-status').textContent = b.active ? `ROLLING BLACKOUT ACTIVE — ${(b.current || []).join(' + ')} browned out now` : 'Rolling blackout: not active.';
    $('btn-end-blackout').classList.toggle('hidden', !b.active);
  }

  // -- OVERVIEW: THE COUNCIL, a discussion timer (2026-09-29) ------------------------------
  // CALL COUNCIL opens one sitting and the minute starts by itself; PAUSE / RUN,
  // −0:30, +0:30, RESET 01:00 and CLOSE COUNCIL drive the server's clock. The
  // panel renders from the frame and counts from the server's end time, so a
  // refresh, a reconnect or a re-render never starts a second clock. It never
  // touches the round timer, and it never touches brownout.

  $('btn-call-council').addEventListener('click', () => {
    if (state && state.council && state.council.active) return;
    send({ type: 'call_council' });
  });
  $('council-pause').addEventListener('click', () => {
    const clk = (state && state.council_clock) || {};
    send({ type: 'clock', which: 'council', action: clk.status === 'running' ? 'pause' : 'start' });
  });
  for (const btn of document.querySelectorAll('[data-council]')) {
    btn.addEventListener('click', () => send({ type: 'clock', which: 'council', action: btn.dataset.council, seconds: Number(btn.dataset.sec || 0) }));
  }
  $('btn-end-council').addEventListener('click', () => send({ type: 'end_council', reason: 'facilitator' }));

  function renderCouncil() {
    const c = state.council || {};
    const clk = state.council_clock || {};
    const active = !!c.active;
    $('btn-call-council').classList.toggle('hidden', active);
    $('btn-call-council').disabled = state.mode === 'ENDED';   // the end is final (audit RND-02)
    $('council-live').classList.toggle('hidden', !active);
    $('council-qg').classList.toggle('on', active);
    if (!active) return;
    const expired = clk.status === 'expired';
    $('council-title').textContent = expired ? 'COUNCIL TIME EXPIRED' : 'COUNCIL IN SESSION';
    $('council-live').classList.toggle('expired', expired);
    $('council-pause').textContent = clk.status === 'running' ? 'PAUSE' : 'RUN';
    $('council-pause').disabled = expired;
    // Extend before 00:00 or not at all: once the sitting has closed, the only
    // live control is CLOSE COUNCIL.
    for (const b of document.querySelectorAll('[data-council]')) b.disabled = expired;
    $('council-reset').textContent = `RESET ${U.mmss(Number((state.config && state.config.council_clock_s) || clk.duration_s || 60))}`;
    renderCouncilClock();
  }

  function renderCouncilClock() {
    const clk = state.council_clock || {};
    const secs = U.countdown(clk, state.frozen);
    const el = $('council-time');
    el.textContent = U.mmss(secs);
    el.classList.toggle('low', secs <= 10 && clk.status === 'running');
  }

  // -- CITY SYSTEMS: transfers -------------------------------------------------------------

  const paper = (t) => `${U.GLYPH[t.resource] || ''} ${t.amount} ${t.resource === 'workers' ? (t.amount === 1 ? 'WORKER' : 'WORKERS') : (RES_NAME[t.resource] || t.resource)}`;
  const stamp = (t) => new Date(t.requested_at || t.created_at).toLocaleTimeString([], { hour12: false });

  function renderTransfersView() {
    const tc = state.transfer_capacity || {};
    const transfers = state.transfers || [];
    const requests = state.requests || [];
    const pending = transfers.filter((t) => t.status === 'PENDING_TRN_APPROVAL');
    const open = requests.filter((r) => r.status === 'REQUESTED');
    const declined = transfers.filter((t) => ['DECLINED_BY_TRN', 'EXPIRED'].includes(t.status)).length + requests.filter((r) => ['DECLINED_BY_SUPPLIER', 'EXPIRED'].includes(r.status)).length;
    $('tr-summary').innerHTML = [
      [pending.length, 'PENDING TRN APPROVALS', pending.length && !tc.remaining ? 'warn' : ''],
      [`${tc.used}/${tc.capacity}`, `APPROVED THIS ${String(tc.basis || 'round').toUpperCase()}`, ''],
      [open.length, 'WAITING FOR SUPPLIER', ''],
      [declined, 'DECLINED / EXPIRED', ''],
    ].map(([v, l, c]) => `<div class="stat ${c}"><b>${v}</b><span>${l}</span></div>`).join('');

    const row = (t, title, meta, acts = []) => `<div class="tr"><div class="who"><b>${title}</b><br><span class="st">${meta}</span></div><div class="acts">${acts.join('')}</div></div>`;
    $('transfers').innerHTML = pending.map((t) => row(t, `${esc(t.id)} · ${esc(t.from)} → ${esc(t.to)} · ${paper(t)}`,
      `${TR_WORD[t.status] || t.status}${t.chit_confirmed ? ' · CHIT ✓' : ' · CHIT NOT CONFIRMED'} · ${stamp(t)}${t.request_id ? ` · from ${esc(t.request_id)}` : ''}`)).join('') || '<div class="hint">Nothing waiting for Transport.</div>';
    $('requests').innerHTML = open.map((r) => row(r, `${esc(r.id)} · ${esc(r.requester)} asked ${esc(r.supplier)} · ${paper(r)}`, `${REQ_WORD[r.status] || r.status} · ${stamp(r)}`)).join('') || '<div class="hint">No open requests.</div>';

    // The override lists: every open item, with the facilitator's hand on it.
    const ovrT = transfers.filter((t) => ['PENDING_TRN_APPROVAL', 'APPROVED'].includes(t.status)).map((t) => row(t, `${esc(t.id)} · ${esc(t.from)} → ${esc(t.to)} · ${paper(t)}`, `${TR_WORD[t.status] || t.status}${t.chit_confirmed ? ' · CHIT ✓' : ''}`, [
      `<button data-ovr-chit="${esc(t.id)}" data-on="${t.chit_confirmed ? '0' : '1'}">CHIT ${t.chit_confirmed ? '✗ WITHDRAW' : '✓ CONFIRM'}</button>`,
      t.status === 'PENDING_TRN_APPROVAL' ? `<button data-ovr-approve="${esc(t.id)}" class="danger">FORCE APPROVE</button>` : `<button data-ovr-deliver="${esc(t.id)}">MARK DELIVERED</button>`,
      `<button data-ovr-decline="${esc(t.id)}">DECLINE</button>`,
      `<button data-ovr-cancel="${esc(t.id)}">CANCEL</button>`,
    ])).join('') || '<div class="hint">No open transfers.</div>';
    const ovrR = open.map((r) => row(r, `${esc(r.id)} · ${esc(r.requester)} asked ${esc(r.supplier)} · ${paper(r)}`, REQ_WORD[r.status], [
      `<button data-ovr-fulfil="${esc(r.id)}" class="danger">FULFIL FOR ${esc(r.supplier)}</button>`,
      `<button data-ovr-decreq="${esc(r.id)}">DECLINE</button>`,
      `<button data-ovr-cancelreq="${esc(r.id)}">CANCEL</button>`,
    ])).join('') || '<div class="hint">No open requests.</div>';
    if ($('transfers-ovr').dataset.sig !== ovrT + ovrR) {
      $('transfers-ovr').dataset.sig = ovrT + ovrR;
      $('transfers-ovr').innerHTML = ovrT;
      $('requests-ovr').innerHTML = ovrR;
      const on = (sel, fn) => { for (const b of $('tr-override').querySelectorAll(sel)) b.addEventListener('click', () => fn(b)); };
      const T = (id) => transfers.find((x) => x.id === id);
      const R = (id) => requests.find((x) => x.id === id);
      on('[data-ovr-chit]', (b) => { const t = T(b.dataset.ovrChit); askOverride({ title: 'CONFIRM CHIT FOR TRANSPORT', target: t.id, diff: [['CHIT', t.chit_confirmed ? 'CONFIRMED' : 'NOT CONFIRMED', b.dataset.on === '1' ? 'CONFIRMED' : 'NOT CONFIRMED']], action: 'transfer_chit', payload: { id: t.id, confirmed: b.dataset.on === '1' } }); });
      on('[data-ovr-approve]', (b) => { const t = T(b.dataset.ovrApprove); askOverride({ title: 'FORCE APPROVE TRANSFER', target: `${t.id} · ${t.from} → ${t.to} · ${paper(t)}`, diff: [['STATUS', 'WAITING FOR TRN', 'APPROVED — STOCK MOVES']], extra: '<div class="hint">Lifts Transport\'s allowance and the chit. Never invents stock: a short supplier still refuses.</div>', action: 'transfer_approve', payload: { id: t.id, force: true } }); });
      on('[data-ovr-deliver]', (b) => { const t = T(b.dataset.ovrDeliver); askOverride({ title: 'MARK DELIVERED', target: t.id, diff: [['STATUS', 'APPROVED', 'DELIVERED']], action: 'transfer_update', payload: { id: t.id, status: 'DELIVERED' } }); });
      on('[data-ovr-decline]', (b) => { const t = T(b.dataset.ovrDecline); askOverride({ title: 'DECLINE TRANSFER FOR TRANSPORT', target: t.id, diff: [['STATUS', TR_WORD[t.status], 'TRN DECLINED']], action: 'transfer_decline', payload: { id: t.id } }); });
      on('[data-ovr-cancel]', (b) => { const t = T(b.dataset.ovrCancel); askOverride({ title: 'CANCEL TRANSFER', target: t.id, diff: [['STATUS', TR_WORD[t.status], 'CANCELLED']], action: 'transfer_update', payload: { id: t.id, status: 'CANCELLED' } }); });
      on('[data-ovr-fulfil]', (b) => { const r = R(b.dataset.ovrFulfil); askOverride({ title: 'FULFIL REQUEST FOR THE SUPPLIER', target: `${r.id} · ${r.supplier} → ${r.requester} · ${paper(r)}`, diff: [['REQUEST', 'WAITING FOR SUPPLIER', 'SUPPLIER ACCEPTED — TRANSFER RAISED']], extra: '<div class="hint">Raises the transfer for Transport. Moves nothing; TRN still approves.</div>', action: 'request_fulfill', payload: { id: r.id } }); });
      on('[data-ovr-decreq]', (b) => { const r = R(b.dataset.ovrDecreq); askOverride({ title: 'DECLINE REQUEST FOR THE SUPPLIER', target: r.id, diff: [['REQUEST', 'WAITING FOR SUPPLIER', 'DECLINED']], action: 'request_decline', payload: { id: r.id } }); });
      on('[data-ovr-cancelreq]', (b) => { const r = R(b.dataset.ovrCancelreq); askOverride({ title: 'CANCEL REQUEST', target: r.id, diff: [['REQUEST', 'WAITING FOR SUPPLIER', 'CANCELLED']], action: 'request_cancel', payload: { id: r.id } }); });
    }
  }
  $('btn-tr-add').addEventListener('click', () => {
    const p = { from: $('tr-from').value, to: $('tr-to').value, resource: $('tr-res').value, amount: Number($('tr-amt').value) };
    askOverride({ title: 'RAISE A REQUEST FOR A TABLE', target: `${p.to} asks ${p.from}`, diff: [['REQUEST', 'none', `${p.amount} ${p.resource}`]], action: 'transfer_request', payload: p });
  });
  $('btn-tr-direct').addEventListener('click', () => {
    const p = { from: $('tr-from').value, to: $('tr-to').value, resource: $('tr-res').value, amount: Number($('tr-amt').value) };
    askOverride({ title: 'RAISE A TRANSFER FOR A TABLE', target: `${p.from} → ${p.to}`, diff: [['TRANSFER', 'none', `${p.amount} ${p.resource} · WAITING FOR TRN`]], action: 'transfer_create', payload: p });
  });
  const askResetStamps = () => { const c = state.transfer_capacity || {}; askOverride({ title: 'RESET TRN APPROVALS', target: 'CAPACITY', diff: [['APPROVALS USED', `${c.used}/${c.capacity}`, `0/${c.capacity}`]], action: 'reset_stamps', payload: { which: 'all' } }); };
  const askResetHeals = () => { const h = state.healing_capacity || {}; askOverride({ title: 'RESET MED HEALS', target: 'CAPACITY', diff: [['HEALS USED', `${h.used}/${h.capacity}`, `0/${h.capacity}`]], action: 'reset_heals', payload: {} }); };
  $('btn-reset-stamps').addEventListener('click', askResetStamps);
  $('ovr-reset-stamps').addEventListener('click', askResetStamps);
  $('btn-reset-heals').addEventListener('click', askResetHeals);
  $('ovr-reset-heals').addEventListener('click', askResetHeals);
  $('btn-expire-transfers').addEventListener('click', () => {
    const n = (state.transfers || []).filter((t) => t.status === 'PENDING_TRN_APPROVAL').length;
    askOverride({ title: 'EXPIRE ALL PENDING', target: 'CAPACITY', diff: [['PENDING TRANSFERS', n, 0]], extra: '<div class="hint">Voids every transfer that has not been approved. Delivered ones are untouched.</div>', action: 'expire_transfers', payload: {} });
  });

  // -- CITY SYSTEMS: workforce · MED ---------------------------------------------------------

  function renderWorkforce() {
    const sectors = Object.values(state.sectors);
    const sum = sectors.reduce((a, s) => ({ avail: a.avail + s.workforce.available, total: a.total + s.workforce.total, injured: a.injured + s.workforce.injured, loaned: a.loaned + s.workforce.loaned }), { avail: 0, total: 0, injured: 0, loaned: 0 });
    const hc = state.healing_capacity || {};
    $('wf-summary').innerHTML = [
      [`${sum.avail}/${sum.total}`, 'AVAILABLE', ''], [sum.injured, 'INJURED', sum.injured ? 'warn' : ''], [sum.loaned, 'ON LOAN', ''],
      [`${hc.used}/${hc.capacity}`, `MED HEALS USED · ${hc.remaining} LEFT`, hc.remaining ? '' : 'warn'],
    ].map(([v, l, c]) => `<div class="stat ${c}"><b>${v}</b><span>${l}</span></div>`).join('');
    $('wf-table').innerHTML = `<table class="dr-table"><tr><th>SECTOR</th><th>AVAILABLE</th><th>ACTIVE</th><th>INJURED</th><th>LOANED</th><th>BORROWED</th><th>STATUS</th></tr>
      ${sectors.map((s) => `<tr><td><b>${s.code}</b></td><td>${s.workforce.available}/${s.workforce.total}</td><td>${s.workforce.active}</td><td class="${s.workforce.injured ? 'bad' : ''}">${s.workforce.injured}</td><td>${s.workforce.loaned}</td><td>${s.workforce.borrowed}</td><td>${s.status_word || s.status}</td></tr>`).join('')}</table>`;
    const healing = state.healing || [];
    const waiting = healing.filter((h) => h.status === 'WAITING_FOR_MED');
    const notYet = sectors.filter((s) => s.workforce.injured > waiting.filter((h) => h.sector === s.code).length).map((s) => `${s.code} ${s.workforce.injured - waiting.filter((h) => h.sector === s.code).length}`);
    const row = (h, acts = []) => `<div class="tr${h.status !== 'WAITING_FOR_MED' ? ' closed' : ''}"><div class="who"><b>${esc(h.worker_label)}</b> · home ${esc(h.sector)}<br><span class="st">${HEAL_WORD[h.status] || h.status}${h.still_injured === false ? ' · NO LONGER INJURED' : ''} · ${stamp(h)}</span></div><div class="acts">${acts.join('')}</div></div>`;
    $('healing').innerHTML = healing.slice(0, 12).map((h) => row(h)).join('') + (notYet.length ? `<div class="hint">Injured, not yet put forward to Medical: ${esc(notYet.join(' · '))}</div>` : '') || '<div class="hint">No injured workers.</div>';
    const ovr = waiting.map((h) => row(h, [`<button data-ovr-heal="${esc(h.id)}" class="danger">FORCE HEAL</button>`, `<button data-ovr-decheal="${esc(h.id)}">DECLINE</button>`, `<button data-ovr-cancelheal="${esc(h.id)}">CANCEL</button>`])).join('') || '<div class="hint">Nobody waiting for Medical.</div>';
    if ($('healing-ovr').dataset.sig !== ovr) {
      $('healing-ovr').dataset.sig = ovr;
      $('healing-ovr').innerHTML = ovr;
      const on = (sel, fn) => { for (const b of $('healing-ovr').querySelectorAll(sel)) b.addEventListener('click', () => fn(b)); };
      const H = (id) => healing.find((x) => x.id === id);
      on('[data-ovr-heal]', (b) => { const h = H(b.dataset.ovrHeal); askOverride({ title: 'FORCE HEAL', target: `${h.id} · ${h.worker_label} (${h.sector})`, diff: [['WORKER', 'INJURED · WAITING FOR MEDICAL', 'HEALED']], extra: '<div class="hint">Bypasses Medical\'s allowance. Medical alone heals in normal play.</div>', action: 'heal_worker', payload: { id: h.id, force: true } }); });
      on('[data-ovr-decheal]', (b) => { const h = H(b.dataset.ovrDecheal); askOverride({ title: 'DECLINE HEALING FOR MEDICAL', target: h.id, diff: [['REQUEST', 'WAITING FOR MEDICAL', 'DECLINED']], action: 'heal_decline', payload: { id: h.id } }); });
      on('[data-ovr-cancelheal]', (b) => { const h = H(b.dataset.ovrCancelheal); askOverride({ title: 'CANCEL HEALING REQUEST', target: h.id, diff: [['REQUEST', 'WAITING FOR MEDICAL', 'CANCELLED']], action: 'heal_cancel', payload: { id: h.id } }); });
    }
  }
  $('btn-recover-pick').addEventListener('click', () => pickSector('RECOVER 1 WORKER BY HAND — which sector?', (code) => {
    const s = state.sectors[code];
    askOverride({ title: 'RECOVER A WORKER BY HAND', target: code, diff: [['INJURED', s.workforce.injured, Math.max(0, s.workforce.injured - 1)]], extra: '<div class="hint">Medical Bay normally does this.</div>', action: 'recover_worker', payload: { sector: code, count: 1 } });
  }, (code) => `👤 ${state.sectors[code].workforce.injured} injured`));

  // -- CITY SYSTEMS: COM ----------------------------------------------------------------------

  const BOARD_KEYS = ['power', 'water', 'med', 'parts'];
  let boardBuilt = false;

  function renderCom() {
    const b = state.broadcast;
    if (!b) return;
    const f = comFreshness();
    $('com-summary').innerHTML = [[f.CURRENT, 'CURRENT', 'ok'], [f.STALE, 'STALE', ''], [f.OUTDATED, 'OUTDATED', f.OUTDATED ? 'warn' : ''], [f['NOT UPDATED'], 'NOT UPDATED', f['NOT UPDATED'] ? 'warn' : '']]
      .map(([v, l, c]) => `<div class="stat ${c}"><b>${v}</b><span>${l}</span></div>`).join('');
    $('com-table').innerHTML = `<table class="dr-table com"><tr><th>SECTOR</th><th>REAL INVENTORY</th><th>COM REPORTED</th><th>LAST UPDATE</th><th>FRESHNESS</th></tr>
      ${Object.entries(state.sectors).map(([code, s]) => { const r = b.rows[code] || {}; const rep = r.round_number == null ? '—' : BOARD_KEYS.map((k) => `${U.GLYPH[k]}${r[k] ?? '—'}`).join(' '); return `<tr><td><b>${code}</b></td><td>${invLine(s.inventory)}</td><td class="dim">${rep}</td><td>${r.round_number == null ? '—' : `ROUND ${r.round_number}`}</td><td class="fr-${esc((r.freshness || '').replace(' ', '-'))}">${esc(r.freshness || 'NOT UPDATED')}</td></tr>`; }).join('')}</table>`;
    const a = b.announcement;
    $('ca-ann-now').textContent = a ? `ON THE WALL: ${a.headline} — ${a.message} (ROUND ${a.round_number} · ${a.freshness})` : 'No announcement on the wall.';
    $('ca-round').textContent = `CURRENT ROUND: ${b.round_number}`;
    const host = $('ca-rows');
    const codes = Object.keys(b.rows);
    if (!boardBuilt || host.children.length !== codes.length) {
      boardBuilt = true;
      host.innerHTML = codes.map((code) => `<div class="ca-row" data-code="${code}">
          <b>${code}</b>
          ${BOARD_KEYS.map((k) => `<input type="number" min="0" id="ca-${code}-${k}" value="${b.rows[code][k] ?? ''}" placeholder="${k}" title="${k}">`).join('')}
          <button data-casave="${code}">SAVE AS COM</button>
          <span class="ca-meta"></span>
        </div>`).join('');
      for (const btn of host.querySelectorAll('[data-casave]')) {
        btn.addEventListener('click', () => {
          const code = btn.dataset.casave;
          const values = {};
          for (const k of BOARD_KEYS) { const el = $(`ca-${code}-${k}`); if (el.value !== '') values[k] = Number(el.value); }
          askOverride({ title: "WRITE COM'S BOARD", target: `COM BOARD · ${code}`, diff: BOARD_KEYS.map((k) => [k.toUpperCase(), b.rows[code][k] ?? '—', values[k] ?? '—']), action: 'com_board_set', payload: { row: code, values } });
        });
      }
    }
    for (const code of codes) {
      const row = b.rows[code];
      const meta = host.querySelector(`[data-code="${code}"] .ca-meta`);
      if (meta) meta.textContent = row.round_number === null ? 'NOT UPDATED' : `R${row.round_number} · ${row.freshness}`;
    }
  }
  $('btn-ca-publish').addEventListener('click', () => {
    const headline = $('ca-head').value.trim(); const message = $('ca-msg').value.trim();
    if (!headline && !message) return;
    const a = (state.broadcast || {}).announcement;
    askOverride({ title: 'PUBLISH AN ANNOUNCEMENT AS COM', target: 'COM BOARD', diff: [['HEADLINE', a ? a.headline : '—', headline], ['MESSAGE', a ? a.message : '—', message]], action: 'com_announce', payload: { headline, message } });
  });
  $('btn-ca-clear').addEventListener('click', () => {
    const a = (state.broadcast || {}).announcement;
    askOverride({ title: "CLEAR COM'S ANNOUNCEMENT", target: 'COM BOARD', diff: [['ANNOUNCEMENT', a ? a.headline : '—', 'none']], action: 'com_announce_clear', payload: {} });
  });

  // -- CITY SYSTEMS: AGR ------------------------------------------------------------------------

  function renderAgr() {
    const agr = state.agr;
    if (!agr) return;
    const titles = Object.fromEntries((agr.pool || []).map((c) => [c.id, c]));
    $('agr-summary').innerHTML = [[agr.round || '—', 'ROUND', ''], [agr.used ? 'USED' : 'READY', 'INTERVENTION', agr.used ? 'ok' : ''], [(agr.offered || []).length, 'CARDS DEALT', ''], [agr.reroll_count || 0, 'REROLLS', agr.reroll_count ? 'warn' : '']]
      .map(([v, l, c]) => `<div class="stat ${c}"><b>${v}</b><span>${l}</span></div>`).join('');
    const card = (id, acts = []) => { const c = titles[id] || { title: id, summary: '', target: null }; const isUsed = agr.used && agr.selected === id; return `<div class="tr${agr.used && !isUsed ? ' closed' : ''}"><div class="who"><b>${esc(c.title)}</b> ${isUsed ? '<span class="tag multi">USED</span>' : agr.selected === id ? '<span class="tag">SELECTED</span>' : ''}<br><span class="st">${esc(c.summary)}${c.target ? ` · needs ${c.target.replace('_', ' ')}` : ''}</span></div><div class="acts">${acts.join('')}</div></div>`; };
    $('ca-offer').innerHTML = (agr.offered || []).map((id) => card(id)).join('') || '<div class="hint">No hand dealt.</div>';
    /*
      AGR DECISIONS (2026-10-04). The facilitator never calculates a consequence:
      every obligation AGR has authorised is listed here with the moment it
      lands, straight off state.effects, and a freight-slot proposal Transport
      has not answered shows with the facilitator's own ACCEPT / DECLINE.
    */
    const pend = agr.pending_consequences || [];
    const open = (agr.slot_requests || []).filter((r) => r.status === 'REQUESTED');
    const closed = (agr.slot_requests || []).filter((r) => r.status !== 'REQUESTED').slice(0, 4);
    const pendingHtml = [
      `<div class="hint">${agr.consequences_active ? 'GAIN + CONSEQUENCE ACTIVE' : 'TEACHING ROUND — no consequences applied'}${agr.notice && !agr.notice.acknowledged ? ' · AGR has not acknowledged the operating notice' : ''}</div>`,
      ...open.map((r) => `<div class="tr"><div class="who"><b>PENDING TRN APPROVAL</b> <span class="tag">${esc(r.card)}</span><br><span class="st">${esc(r.title)} · raised ${esc(String(r.requested_at || '').slice(11, 19))}Z · AGR is locked until Transport answers</span></div><div class="acts"><button data-slot="${esc(r.id)}" data-answer="1" class="primary">ACCEPT FOR TRN</button><button data-slot="${esc(r.id)}" data-answer="0" class="danger">DECLINE FOR TRN</button></div></div>`),
      ...pend.map((e) => `<div class="tr"><div class="who"><b>${esc(e.label || e.card || 'AGR DECISION')}</b> <span class="tag multi">${esc(e.fires)}</span><br><span class="st">${esc(e.description || e.kind)}</span></div></div>`),
      ...closed.map((r) => `<div class="tr closed"><div class="who"><b>${esc(r.title)}</b> <span class="tag">${esc(r.status)}${r.expire_reason ? ' · ' + esc(r.expire_reason) : ''}</span><br><span class="st">${esc(r.card)} · ${esc(r.round)}</span></div></div>`),
    ].join('');
    if ($('ca-pending').dataset.sig !== pendingHtml) {
      $('ca-pending').dataset.sig = pendingHtml;
      $('ca-pending').innerHTML = pendingHtml;
      for (const btn of $('ca-pending').querySelectorAll('[data-slot]')) {
        btn.addEventListener('click', () => {
          const accept = btn.dataset.answer === '1';
          askOverride({ title: accept ? 'ACCEPT FREIGHT SLOT FOR TRN' : 'DECLINE FREIGHT SLOT FOR TRN', target: 'AGR → TRN', diff: [['PROPOSAL', 'PENDING', accept ? 'ACCEPTED · +1 approval now, −1 next round' : 'DECLINED · nothing applies']], extra: '<div class="hint">Answers for Transport. In normal play TRN answers from its own console.</div>', action: 'agr_slot_respond', payload: { id: btn.dataset.slot, accept } });
        });
      }
    }
    const ovr = (agr.offered || []).map((id) => card(id, agr.used ? [] : [`<button data-force="${esc(id)}" class="danger">FORCE ACTIVATE</button>`])).join('') || '<div class="hint">No hand dealt.</div>';
    if ($('ca-offer-ovr').dataset.sig !== ovr) {
      $('ca-offer-ovr').dataset.sig = ovr;
      $('ca-offer-ovr').innerHTML = ovr;
      for (const btn of $('ca-offer-ovr').querySelectorAll('[data-force]')) {
        btn.addEventListener('click', () => {
          const c = titles[btn.dataset.force] || {};
          const target = {};
          if (c.target === 'sector' || (c.effect && c.effect.type === 'health_lowest')) target.sector = $('ca-target-sector').value;
          if (c.target === 'resource_type') target.resource = $('ca-target-res').value;
          askOverride({ title: 'FORCE ACTIVATE AGR CARD', target: `AGR · ${c.title || btn.dataset.force}`, diff: [['INTERVENTION', 'READY', `USED · ${c.title || btn.dataset.force}${target.sector ? ' → ' + target.sector : ''}${target.resource ? ' · ' + target.resource : ''}`]], extra: '<div class="hint">Plays the card for Agriculture, with the same live checks. AGR alone plays in normal play.</div>', action: 'agr_activate', payload: { card: btn.dataset.force, target: Object.keys(target).length ? target : null, force: true } });
        });
      }
    }
    const sel = $('ca-target-sector');
    const codes = agr.active_sectors || [];
    if (sel.dataset.keys !== codes.join(',')) {
      sel.dataset.keys = codes.join(',');
      sel.innerHTML = codes.map((c) => `<option value="${c}">${c}</option>`).join('');
    }
    const poolHtml = (agr.pool || []).map((c) => `<label class="ca-pool${c.enabled ? '' : ' off'}"><input type="checkbox" data-card="${c.id}" ${c.enabled ? 'checked' : ''}> ${esc(c.title)}</label>`).join('');
    if ($('ca-pool').dataset.sig !== poolHtml) {
      $('ca-pool').dataset.sig = poolHtml;
      $('ca-pool').innerHTML = poolHtml;
      for (const cb of $('ca-pool').querySelectorAll('[data-card]')) {
        cb.addEventListener('change', () => send({ type: 'agr_card_enabled', card: cb.dataset.card, enabled: cb.checked }));
      }
    }
  }
  $('btn-agr-reroll').addEventListener('click', () => {
    const agr = state.agr || {};
    askOverride({ title: 'REROLL AGR HAND', target: 'AGR', diff: [['HAND', (agr.offered || []).join(', ') || '—', 'three new cards']], extra: '<div class="hint">Refused once the round\'s card is used.</div>', action: 'agr_reroll', payload: {} });
  });

  // -- CITY SYSTEMS: core ---------------------------------------------------------------------

  function renderCore() {
    const sum = state.cycle_summary;
    $('core-summary').innerHTML = [[`${state.core_output}%`, 'CORE OUTPUT', state.core_output < 50 ? 'warn' : ''], [state.cycle.number - 1, 'UPKEEP PASSES', ''], [sum ? new Date(sum.t).toLocaleTimeString([], { hour12: false }) : '—', 'LAST PASS', ''], ['AT NEXT ROUND', 'UPKEEP DUE', '']]
      .map(([v, l, c]) => `<div class="stat ${c}"><b>${v}</b><span>${l}</span></div>`).join('');
    const presets = (state.config && state.config.core_output_presets) || [100, 90, 80, 70, 60, 50, 40];
    const ph = presets.map((p) => `<button data-p="${p}" class="${state.core_output === p ? 'on' : ''}">${p}%</button>`).join('');
    if ($('core-presets').dataset.sig !== ph) {
      $('core-presets').dataset.sig = ph;
      $('core-presets').innerHTML = ph;
      for (const b of $('core-presets').querySelectorAll('button')) b.addEventListener('click', () => askCore(Number(b.dataset.p)));
    }
    if (document.activeElement !== $('core-input')) $('core-input').value = state.core_output;
    if (document.activeElement !== $('stab-value')) $('stab-value').value = state.city_stability;
    if (document.activeElement !== $('stab-mode')) $('stab-mode').value = state.stability_mode;
    $('stab-hint').textContent = state.stability_mode === 'auto' ? 'auto: integrity + core, minus critical faults, dark, brownout, missed upkeep' : 'manual';
    if (document.activeElement !== $('tel-wtr')) $('tel-wtr').value = state.telemetry.wtr_reservoir_pressure;
    if (sum) {
      const fmt = (o) => Object.entries(o || {}).map(([k, v]) => `${v}${U.GLYPH[k] || k}`).join(' ') || '—';
      $('cycle-summary').innerHTML = `<div class="label">UPKEEP PASS ${sum.cycle}${sum.round ? ' · ' + sum.round : ''} COMPLETE · ${new Date(sum.t).toLocaleTimeString()}${sum.missed_upkeep_count ? ` · <span class="bad">${sum.missed_upkeep_count} missed upkeep</span>` : ''}</div>
        <table><tr><th>SECTOR</th><th>GENERATED</th><th>UPKEEP</th><th>STATUS</th><th>SHORT</th><th>HEALTH</th><th>NOTES</th></tr>
        ${Object.entries(sum.sectors).map(([c, l]) => `<tr><td><b>${c}</b></td><td class="good">${fmt(l.produced)}</td><td>${fmt(l.upkeep)}</td><td class="${l.status === 'UNPAID' ? 'bad' : l.status === 'PAID' ? 'good' : ''}">${esc(l.status || '—')}</td><td class="bad">${fmt(l.shortfall)}</td><td class="${l.integrity_delta < 0 ? 'bad' : ''}">${l.integrity_delta || ''}</td><td>${esc((l.notes || []).join(', '))}${l.recovered ? ` +${l.recovered} recovered` : ''}</td></tr>`).join('')}
        </table>`;
    }
    $('intel').innerHTML = (state.intel || []).map((i) => `<div class="it"><span>${esc(i.label)}</span><input type="text" value="${esc(i.value)}" data-intel="${esc(i.key)}"><button data-intel-set="${esc(i.key)}">SET</button></div>`).join('') +
      `<div class="hint">COM sees these; ${state.com_blind ? 'COM IS BLIND right now' : 'brownout hides the flagged ones'}.</div>`;
    for (const b of $('intel').querySelectorAll('[data-intel-set]')) {
      b.addEventListener('click', () => send({ type: 'set_intel', key: b.dataset.intelSet, value: $('intel').querySelector(`[data-intel="${b.dataset.intelSet}"]`).value }));
    }
  }
  function askCore(value) {
    askOverride({ title: 'SET CORE OUTPUT', target: 'CORE', diff: [['CORE OUTPUT', `${state.core_output}%`, `${clamp(value)}%`]], extra: '<div class="hint">Scales POW\'s output; under 60% the core warning sounds.</div>', action: 'set_core_output', payload: { value: clamp(value) } });
  }
  for (const btn of document.querySelectorAll('[data-core-delta]')) btn.addEventListener('click', () => askCore(state.core_output + Number(btn.dataset.coreDelta)));
  $('btn-core-set').addEventListener('click', () => askCore(Number($('core-input').value)));
  $('btn-stab-set').addEventListener('click', () => askOverride({ title: 'SET CITY STABILITY SCORE', target: 'CORE', diff: [['MODE', state.stability_mode, $('stab-mode').value], ['SCORE', `${state.city_stability}`, $('stab-mode').value === 'manual' ? $('stab-value').value : 'computed']], action: 'set_stability', payload: { mode: $('stab-mode').value, value: Number($('stab-value').value) } }));
  for (const btn of document.querySelectorAll('[data-cycle]')) btn.addEventListener('click', () => askOverride({ title: 'PROCESS UPKEEP NOW', target: 'CORE', diff: [['UPKEEP PASSES', state.cycle.number - 1, state.cycle.number]], extra: '<div class="hint">Charges this round\'s upkeep now, off schedule: the whole bill (2 Power + 1 Water) or none of it, and −10 Sector Health for a shortfall. Once only — the next round activation will not charge this round again.</div>', action: 'cycle', payload: { action: 'process' } }));
  $('btn-tel-set').addEventListener('click', () => send({ type: 'set_telemetry', telemetry: { wtr_reservoir_pressure: Number($('tel-wtr').value) } }));

  // -- activity and logs ------------------------------------------------------------------

  const feedRow = (e) => `<div class="feed-row ${esc(e.kind)}"><span class="ft">${new Date(e.t).toLocaleTimeString([], { hour12: false })}</span><span class="fx">${esc(e.text)}</span></div>`;

  function renderRecent() {
    $('recent').innerHTML = state.ticker.slice(0, 5).map(feedRow).join('') || '<div class="hint">No events yet.</div>';
  }
  function renderLog() {
    for (const b of $('log-filters').querySelectorAll('[data-lf]')) b.classList.toggle('on', b.dataset.lf === logFilter);
    const kinds = LOG_KINDS[logFilter];
    const rows = state.ticker.filter((e) => !kinds || kinds.includes(e.kind));
    $('log').innerHTML = rows.slice(0, 200).map(feedRow).join('') || '<div class="hint">Nothing of that kind yet.</div>';
  }
  function renderOverrideLog() {
    const rows = state.ticker.filter((e) => e.kind === 'override');
    const html = rows.map(feedRow).join('') || '<div class="hint">No overrides this run.</div>';
    $('override-log').innerHTML = html;
    $('override-log-2').innerHTML = html;
  }

  // -- settings (••• › SETTINGS) ---------------------------------------------------------------

  const SETTINGS = [
    ['THRESHOLDS'],
    ['critical_below', 'Critical below health', 'n'], ['degraded_below', 'Degraded below health', 'n'],
    ['dark_at', 'Dark at health', 'n'],
    ['resolve_recovery', 'Health on resolve', 'n'], ['lockout_s', 'Console lockout (s)', 'n'],
    ['lockout_after_consecutive_invalid', 'Lockout after N wrong', 'n'],
    ['council_clock_s', 'Council timer (s)', 'n'],
    ['CORE, ROUND TIME & UPKEEP'],
    ['core_start_output', 'Core output at start (%) — applies on reset', 'n'],
    ['round_length_s.R0', 'Round 0 length (s) — every round has its own timer', 'n'], ['round_length_s.R1', 'Round 1 length (s)', 'n'],
    ['round_length_s.R2', 'Round 2 length (s)', 'n'], ['round_length_s.R3', 'Round 3 length (s)', 'n'],
    ['round_length_s.R4', 'Round 4 length (s)', 'n'], ['round_length_s.R5', 'Round 5 length (s)', 'n'],
    ['round_length_s.R6', 'Round 6 length (s)', 'n'], ['round_length_s.R7', 'Round 7 length (s)', 'n'],
    ['ECONOMY'],
    ['auto_economy', 'Digital economy on (production, upkeep, stock moves)', 'b'],
    ['deduct_resources_on_resolve', 'Deduct resources on resolve', 'b'],
    ['resolve_requires_resources', 'Refuse resolve when short of stock', 'b'],
    ['round_output_manual', 'POW / WTR generate output by button, once a round', 'b'],
    ['upkeep_shortfall_health_penalty', 'Sector Health lost for an unpaid upkeep (flat, once a round)', 'n'],
    ['core_scales_power_production', 'Core output scales POW output', 'b'],
    ['injured_recovery_per_round', 'Injured recovered per round (MED)', 'n'], ['injured_recovery_costs_med', 'Med supplies per recovery', 'n'],
    ['deliver_on_stamp', 'Stamp delivers immediately', 'b'],
    ['FAULT REWARDS'],
    ['fault_rewards_enabled', 'Faults pay their reward on resolution', 'b'],
    ['show_fault_reward_preview', 'Sector screens show the reward before completion', 'b'],
    ['reward_on_facilitator_force_resolve', 'A facilitator clear of a real fault also pays (logged as an override)', 'b'],
    ['reward_on_false_alarm_clear', 'Clearing a ghost fault (no procedure) pays its reward', 'b'],
    ['reward_health_cap', 'Health cap for reward points', 'n'],
    ['TRANSFERS & HEALING'],
    ['trn_approval_limit', 'Transport approvals per round', 'n'],
    ['med_healing_limit', 'Medical heals per round', 'n'],
    ['require_supplier_acceptance', 'Supplier must fulfil before Transport sees it', 'b'],
    ['enforce_supplier_stock', 'Check supplier stock on fulfil and on approval', 'b'],
    ['insufficient_stock_behavior', 'When the supplier is short', 'e', ['refuse', 'legacy_partial_if_supported']],
    ['expire_pending_requests_on_round_change', 'Unanswered requests expire at round change', 'b'],
    ['expire_pending_transfers_on_round_change', 'Unapproved transfers expire at round change', 'b'],
    ['expire_pending_healing_on_round_change', 'Unhealed requests expire at round change', 'b'],
    ['require_physical_transfer_chit', 'Transport must confirm the paper chit', 'b'],
    ['allow_facilitator_force_transfer', 'Facilitator may force an approval', 'b'],
    ['allow_facilitator_force_heal', 'Facilitator may force a heal', 'b'],
    ['notify_supplier_with_sound', 'Arrivals ring on the supplier, Transport and Medical screens', 'b'],
    ['show_completed_transfer_on_wall', 'Completed transfers and heals show on the wall', 'b'],
    ['BROWNOUT'],
    ['brownout_effects.production_multiplier', 'Production ×', 'f'], ['brownout_effects.upkeep_delivery_multiplier', 'Upkeep ×', 'f'],
    ['brownout_effects.worker_penalty', 'Workers unavailable', 'n'],
    ['brownout_effects.decay_per_min', 'Health decay / min', 'f'],
    ['brownout_effects.per_sector.POW.production_multiplier', 'POW production ×', 'f'],
    ['brownout_effects.per_sector.TRN.transfer_capacity', 'TRN capacity under brownout', 'n'],
    ['brownout_effects.per_sector.COM.lose_telemetry', 'COM loses telemetry', 'b'],
    ['rolling_blackout.interval_s', 'Blackout rotation (s)', 'n'], ['rolling_blackout.sectors_at_a_time', 'Sectors browned out at a time', 'n'],
    ['STABILITY FORMULA'],
    ['stability.weights.integrity', 'Weight: avg health', 'f'], ['stability.weights.core_output', 'Weight: core output', 'f'],
    ['stability.weights.critical_fault', '− per critical fault', 'n'], ['stability.weights.dark_sector', '− per dark sector', 'n'],
    ['stability.weights.brownout_sector', '− per brownout sector', 'n'], ['stability.weights.missed_upkeep', '− per missed upkeep', 'n'],
    ['RESOURCE MINIMUMS'],
    ['resource_min_thresholds.power', 'Power', 'n'], ['resource_min_thresholds.water', 'Water', 'n'],
    ['resource_min_thresholds.parts', 'Parts', 'n'], ['resource_min_thresholds.med', 'Medical', 'n'],
    ['WALL & ROOM'],
    ['wall_shows_faults', 'Wall shows worst fault', 'b'],
    ['com_dark_hides_wall_detail', 'COM dark hides wall detail', 'b'], ['wall_feed_max', 'Wall feed rows', 'n'],
    ['alert_full_screen_s', 'Overlay full-screen seconds', 'n'], ['delay_window_s', 'City feed delay (s)', 'n'],
    ['sound_enabled', 'Sound on wall + sectors', 'b'],
  ];

  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
  const setPath = (o, p, v) => { const ks = p.split('.'); let cur = o; for (const k of ks.slice(0, -1)) { cur[k] = cur[k] || {}; cur = cur[k]; } cur[ks.at(-1)] = v; return o; };

  function renderSettings(force = false) {
    const cfgJson = JSON.stringify(state.config);
    $('settings-scenario').textContent = `${state.scenario_name} (${state.scenario_id})`;
    if (!force && cfgJson === lastConfigJson) return;
    lastConfigJson = cfgJson;
    const cfg = state.config;
    $('settings').innerHTML = SETTINGS.map(([key, label, type, options]) => {
      if (!label) return `<div class="sg">${key}</div>`;
      const v = getPath(cfg, key);
      if (type === 'b') return `<label>${esc(label)}<input type="checkbox" data-key="${key}" data-type="b" ${v ? 'checked' : ''}></label>`;
      if (type === 'e') {
        return `<label>${esc(label)}<select data-key="${key}" data-type="e">${(options || [])
          .map((o) => `<option value="${esc(o)}"${String(v) === o ? ' selected' : ''}>${esc(o.replace(/_/g, ' '))}</option>`).join('')}</select></label>`;
      }
      return `<label>${esc(label)}<input type="number" step="${type === 'f' ? '0.05' : '1'}" data-key="${key}" data-type="${type}" value="${v == null ? '' : v}"></label>`;
    }).join('');
    for (const input of $('settings').querySelectorAll('input, select')) {
      input.addEventListener('change', () => {
        let v;
        if (input.dataset.type === 'b') v = input.checked;
        else if (input.dataset.type === 'e') v = input.value;
        else v = Number(input.value);
        send({ type: 'set_config', patch: setPath({}, input.dataset.key, v) });
      });
    }

    const sc = state.scenario.sectors;
    $('sector-config').innerHTML = `<table><tr><th>SECTOR</th>${RESOURCES.map((r) => `<th>OUTPUT ${U.GLYPH[r]}</th>`).join('')}${RESOURCES.map((r) => `<th>UPKEEP ${U.GLYPH[r]}</th>`).join('')}<th>START HEALTH</th><th>WORKERS</th><th></th></tr>
      ${Object.entries(sc).map(([c, d]) => `<tr data-sc="${c}"><td><b>${c}</b></td>
        ${RESOURCES.map((r) => `<td><input type="number" data-prod="${r}" value="${d.production[r] || 0}"></td>`).join('')}
        ${RESOURCES.map((r) => `<td><input type="number" data-up="${r}" value="${d.upkeep[r] || 0}"></td>`).join('')}
        <td><input type="number" data-si value="${d.start_integrity}"></td><td><input type="number" data-sw value="${d.start_workforce}"></td>
        <td><button data-apply="${c}">APPLY</button></td></tr>`).join('')}</table>
      <div class="hint">Output and upkeep apply from the next round. Start values apply on the next reset. AGR/TRN/COM economies are unspecified by design — set them here once playtested.</div>`;
    for (const b of $('sector-config').querySelectorAll('[data-apply]')) {
      b.addEventListener('click', () => {
        const row = $('sector-config').querySelector(`[data-sc="${b.dataset.apply}"]`);
        const production = {}; const upkeep = {};
        for (const r of RESOURCES) {
          const p = Number(row.querySelector(`[data-prod="${r}"]`).value); if (p > 0) production[r] = p;
          const u = Number(row.querySelector(`[data-up="${r}"]`).value); if (u > 0) upkeep[r] = u;
        }
        send({ type: 'set_sector_config', sector: b.dataset.apply, patch: { production, upkeep, start_integrity: Number(row.querySelector('[data-si]').value), start_workforce: Number(row.querySelector('[data-sw]').value) } });
      });
    }

    const overrides = Object.entries(cfg.fault_overrides || {});
    $('fault-overrides').innerHTML = overrides.map(([code, o]) => `<div class="fo">
        <b>${esc(code)}</b>
        <span>${(o.extra_valid_codes || []).length ? `also accepts ${esc(o.extra_valid_codes.join(', '))}` : ''}</span>
        <button data-fo-remove="${esc(code)}">REMOVE</button>
      </div>`).join('') || '<div class="hint">None. Faults use the content answer.</div>';
    for (const b of $('fault-overrides').querySelectorAll('[data-fo-remove]')) {
      b.addEventListener('click', () => send({ type: 'set_fault_override', fault_code: b.dataset.foRemove, patch: null }));
    }
  }

  $('btn-fo-apply').addEventListener('click', () => {
    const code = $('fo-fault').value;
    if (!code) return;
    const patch = { extra_valid_codes: $('fo-extra').value.split(',').map((c) => c.trim()).filter(Boolean) };
    send({ type: 'set_fault_override', fault_code: code, patch });
    $('fo-extra').value = '';
  });

  $('btn-save-scenario').addEventListener('click', async () => {
    const name = $('save-name').value.trim();
    if (!name) return;
    const res = await fetch(`/api/scenarios?${qs()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, from_live: true }) });
    const data = await res.json().catch(() => ({}));
    $('save-hint').textContent = res.ok ? `saved as ${data.id}` : (data.error || 'failed');
    if (res.ok) { content.scenarios = data.scenarios; $('save-name').value = ''; }
  });

  // -- debrief analysis -------------------------------------------------------------------

  $('btn-debrief-refresh').addEventListener('click', loadDebrief);

  async function loadDebrief() {
    $('debrief-hint').textContent = 'folding the log…';
    try {
      const res = await fetch(`/api/debrief?${qs()}`);
      debriefData = await res.json();
      $('debrief-hint').textContent = `${debriefData.entries} log lines · ${new Date(debriefData.generated_at).toLocaleTimeString()}`;
      renderDebrief();
    } catch (err) {
      $('debrief-hint').textContent = 'failed to load';
    }
  }
  const fmtS = (v) => (v == null ? '—' : U.mmss(v));

  function renderDebrief() {
    const d = debriefData;
    if (!d) return;
    const o = d.overall;
    const stat = (v, l) => `<div class="stat"><b>${v == null ? '—' : v}</b><span>${l}</span></div>`;
    const cmp = d.comparison;
    const cell = (R, row) => { if (!R || R[row.key] == null) return '—'; return row.unit === 's' ? U.mmss(R[row.key]) : `${R[row.key]}${row.unit}`; };
    $('debrief').innerHTML = `
      <div class="stat-grid">
        ${stat(`${o.faults.resolved} / ${o.faults.fired}`, 'FAULTS RESOLVED')}
        ${stat(fmtS(o.faults.avg_first_action_s), 'AVG TIME TO FIRST ACTION')}
        ${stat(fmtS(o.faults.avg_resolution_s), 'AVG RESPONSE')}
        ${stat(o.console.invalid_code, 'FAILED CONSOLE ENTRIES')}
        ${stat(o.transfers.created, 'TRANSFERS')}
        ${stat(fmtS(o.transfers.avg_request_to_stamp_s), 'AVG TRANSFER TIME')}
        ${stat(o.sectors.critical_entries, 'CRITICAL ENTRIES')}
        ${stat(o.council.avg_time_used_s != null ? U.mmss(o.council.avg_time_used_s) : '—', 'COUNCIL DECISION')}
      </div>
      <div class="cmp"><div class="label">${esc(cmpLabel(cmp.from))} vs ${esc(cmpLabel(cmp.to))} <em>— neutral: the delta is the product, not a score</em></div>
        <table><tr><th></th><th>${esc(cmpLabel(cmp.from))}</th><th>${esc(cmpLabel(cmp.to))}</th></tr>
        ${cmp.rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${cell(cmp[cmp.from], r)}</td><td>${cell(cmp[cmp.to], r)}</td></tr>`).join('')}
        </table></div>
      <div class="rounds-list">${Object.values(d.rounds).map((R) => `<details><summary>${R.round} — ${R.faults.fired} faults · ${R.faults.resolved} resolved · ${R.console.invalid_code} bad entries · ${R.transfers.created} transfers · council ${R.council.called}${R.overrides ? ` · ${R.overrides} overrides` : ''}</summary>
        ${R.faults.list.map((f) => `<div class="dtl"><span class="t">${f.code} ${f.sector}</span><span>${f.outcome}</span><span>first ${fmtS(f.time_to_first_action_s)}</span><span>solve ${fmtS(f.time_to_resolution_s)}</span><span>${f.attempts} att</span>${f.cross_sector ? '<span>x-sector</span>' : ''}</div>`).join('')}
        ${R.transfers.list.map((t) => `<div class="dtl"><span class="t">${t.from}→${t.to}</span><span>${t.amount} ${t.resource}</span><span>${t.status}</span><span>stamp ${fmtS(t.request_to_stamp_s)}</span></div>`).join('')}
        ${R.council.list.map((c) => `<div class="dtl"><span class="t">council</span><span>${c.order ? c.order.join(' › ') : (c.order_submitted ? 'order' : 'no order')}</span><span>${fmtS(c.time_used_s)} used</span></div>`).join('')}
        </details>`).join('')}</div>
      <div class="label">TIMELINE</div>
      <div>${d.timeline.slice(-80).map((e) => `<div class="dtl ${esc(e.kind || '')}"><span class="t">${new Date(e.t).toLocaleTimeString([], { hour12: false })}</span><span>${esc(e.text)}</span></div>`).join('')}</div>`;
  }

  // -- render -----------------------------------------------------------------------

  function render(next) {
    state = next;
    renderTopbar();
    renderProgress();
    renderAttention();
    renderSectors();
    renderOverviewSummary();
    renderNavBadges();
    renderSummaries();
    renderRecent();
    if (drawerSector) renderDrawer();
    renderFaults();
    renderPresets();
    renderTimeline();
    renderEvents();
    renderCityEvents();
    renderAi();
    renderFalseTelemetry();
    renderBlackout();
    renderCouncil();
    renderTransfersView();
    renderWorkforce();
    renderCom();
    renderAgr();
    renderCore();
    renderLog();
    renderOverrideLog();
    renderSettings();
    renderClocks();
    if (content) renderInjects();
  }

  /** The configured length of the current round — what RESET goes back to. */
  function roundLength() {
    return Number((state && state.round_length_s) || 0);
  }
  /** The round timer's status, as the facilitator should read it. */
  function timerStatus() {
    if (!state) return '—';
    if (state.mode === 'ENDED') return 'SIMULATION ENDED';
    if (state.paused) return 'SESSION PAUSED — clock frozen, editable';
    const s = state.round_clock.status || (state.round_clock.running ? 'running' : 'ready');
    return s === 'ready' ? 'READY — press START' : s === 'running' ? 'RUNNING' : s === 'paused' ? 'PAUSED' : 'EXPIRED — 00:00';
  }

  function renderClocks() {
    if (!state) return;
    const rc = U.countdown(state.round_clock, state.frozen);
    $('master-clock').textContent = U.mmss(rc);
    $('master-clock').classList.toggle('low', rc <= 60 && state.round_clock.running);
    // 00:00 is the floor, so the minute off goes quiet when there is none left.
    $('clock-minus').disabled = Math.ceil(rc) <= 0;
    // 00:00 stops the clock and moves nothing; NEXT PHASE ends the round (and charges its upkeep).
    $('clock-note').textContent = `— ${timerStatus()}`;
    $('master-clock').classList.toggle('expired', state.round_clock.status === 'expired' && state.mode !== 'ENDED');
    // the bar under the clock: how much of this round's time is left
    const len = roundLength();
    $('clock-bar').style.width = `${len > 0 ? Math.max(0, Math.min(100, (rc / len) * 100)) : 0}%`;
    $('clock-bar').className = rc <= 60 ? 'bad' : '';
    // v18: the timer popover reads the same clock
    $('timer-remaining').textContent = U.mmss(rc);
    $('timer-status').textContent = timerStatus();
    $('timer-default').textContent = U.mmss(roundLength());
    $('timer-pause').textContent = state.round_clock.running ? 'PAUSE TIMER' : state.round_clock.status === 'paused' ? 'RESUME TIMER' : 'START TIMER';
    if (state.council && state.council.active) renderCouncilClock();
    $('tl-elapsed').textContent = `${U.mmss(Math.max(0, roundLength() - rc))} into the round`;
    // AI ATTACKS: the incoming warning counts down from the server's end time.
    const aiCount = document.querySelector('[data-ai-count]');
    if (aiCount && state.ai_attacks && state.ai_attacks.pending) aiCount.textContent = `${Math.ceil(U.countdown(state.ai_attacks.pending, state.frozen))} s`;
    for (const el of document.querySelectorAll('[data-cd-effect]')) {
      const e = (state.effects || []).find((x) => x.id === el.dataset.cdEffect);
      if (e && e.remaining_s != null) el.textContent = U.mmss(U.countdown({ running: true, remaining_s: e.remaining_s }, state.frozen));
    }
  }
  setInterval(renderClocks, 500);
})();
