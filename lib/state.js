'use strict';
/**
 * Authoritative game state and its reducers.
 *
 * The server owns everything; clients render what they are told and send
 * intents (contract §0.1). Nothing in here trusts a client, and nothing in
 * here carries a balance number of its own — every rate, threshold and
 * multiplier comes from the scenario (`this.cfg`, see lib/config.js).
 *
 * The economy (`lib/economy.js`) and the crisis systems — council,
 * continuity order, rolling blackout, events, timeline (`lib/crisis.js`) —
 * are mixed into this class so the state stays one object with one tick.
 */

const { ScenarioLibrary } = require('./config');
const economy = require('./economy');
const AGR_CARDS = require('./agr-deck');   // the deck, checked and normalised: each half of a card declares its targets (2026-10-05)
const agrCopy = require('./agr-copy');
const rewards = require('./rewards');

const TICKER_MAX = 80;
const ANNOUNCE_MAX = 30;

/** Ticker kinds the projector shows. Everything else is facilitator detail. */
const WALL_KINDS = new Set([
  'fault', 'resolve', 'status', 'transfer', 'council', 'announce', 'cycle',
  'blackout', 'order', 'expired', 'injury', 'core', 'event', 'phase', 'pause',
]);

/** What a cache draw actually added, resource by resource. */
function diffInventory(before = {}, after = {}) {
  const out = {};
  for (const k of Object.keys(after)) {
    const d = (Number(after[k]) || 0) - (Number(before[k]) || 0);
    if (d) out[k] = d;
  }
  return out;
}

class GameState {
  constructor({ content, rounds, scenario = null, runId, log }) {
    this.content = content;
    this.rounds = rounds;
    this.log = log;
    this.faultsByCode = new Map(content.faults.faults.map((f) => [f.code, f]));
    this.stings = [];       // drained by the server after every mutation
    this.changed = 0;       // bumped by touch(); the server broadcasts on change
    this.applyScenario(scenario || new ScenarioLibrary({ rounds, content }).resolve());
    this.reset(runId, { silent: true });
  }

  // -- configuration ----------------------------------------------------------

  applyScenario(scenario) {
    this.scenario = scenario;
    this.cfg = scenario.defaults;
  }

  /**
   * The library's current reading of this scenario, with this session's own
   * edits on top: the live settings as they are, and the sector values the
   * facilitator changed in SETTINGS. A snapshot pins the scenario as it was
   * resolved when the run began, so without this a RESET that "keeps" the
   * scenario would start the new run from a content build that has since
   * changed — the old starting workforce, say — and nobody would know why.
   */
  refreshedScenario(fresh) {
    if (!fresh) return null;
    const { deepMerge } = require('./config');
    const patches = (this.state && this.state.sector_config_patches) || {};
    const sectors = {};
    for (const [code, def] of Object.entries(fresh.sectors || {})) {
      const p = patches[code] || {};
      const { production, upkeep, ...rest } = p;
      sectors[code] = deepMerge(def, rest);
      // SETTINGS replaced these maps outright, so the reset does too (PER-02).
      if (production) sectors[code].production = { ...production };
      if (upkeep) sectors[code].upkeep = { ...upkeep };
    }
    return { ...fresh, sectors, defaults: this.cfg };
  }

  /** Live patch of the configuration (Admin → SETTINGS). Logged, snapshotted. */
  patchConfig(patch = {}) {
    const { deepMerge } = require('./config');
    this.cfg = deepMerge(this.cfg, patch);
    this.scenario.defaults = this.cfg;
    if (patch.sound_enabled !== undefined) this.state.sound_enabled = !!patch.sound_enabled;
    // A new length for the current round reaches a READY timer at once; a
    // timer that has been started keeps its remaining time and only learns
    // the new length for RESET. A running clock is never yanked from the room.
    if (patch.round_length_s !== undefined) {
      const clk = this.state.round_clock;
      const length = Math.max(0, Number(this.roundConfig().length_s) || 0);
      clk.duration_s = length;
      if (clk.status === 'ready') clk.remaining_s = length;
    }
    for (const s of Object.values(this.state.sectors)) this.refreshStatus(s);
    this.log.write('config_patched', { patch });
    this.touch();
    return this.cfg;
  }

  /**
   * Per-fault tuning (spec §44): EXTRA
   * accepted codes for one fault code. `patch` null removes the override.
   * Applies to faults fired from now on; the canonical answer from the
   * content is never removed, so paper and server cannot fall out of sync.
   */
  setFaultOverride(faultCode, patch) {
    const code = String(faultCode || '').toUpperCase().trim();
    if (!this.faultsByCode.has(code)) return { ok: false, reason: 'unknown_fault' };
    const overrides = { ...(this.cfg.fault_overrides || {}) };
    if (patch === null || patch === undefined) {
      delete overrides[code];
    } else {
      const clean = {};
      if (Array.isArray(patch.extra_valid_codes)) {
        clean.extra_valid_codes = [...new Set(patch.extra_valid_codes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean))];
      }
      overrides[code] = clean;
    }
    this.cfg = { ...this.cfg, fault_overrides: overrides };
    this.scenario.defaults = this.cfg;
    this.log.write('fault_override', { fault: code, override: overrides[code] || null });
    this.touch();
    return { ok: true, fault: code, override: overrides[code] || null };
  }

  /** The status word a screen prints for a sector — thresholds from the scenario. */
  statusWord(sector) {
    return economy.statusWord(this.cfg, sector);
  }

  /** Per-sector economy edits (starting values apply on the next reset). */
  patchSectorConfig(code, patch = {}) {
    const s = this.sectorOf(code);
    const def = s && Object.prototype.hasOwnProperty.call(this.scenario.sectors, code) ? this.scenario.sectors[code] : null;
    if (!s || !def || !patch || typeof patch !== 'object') return false;
    // Numbers only, and finite: a typed "x" used to become a NaN start value (SRV-05).
    const finiteMap = (m) => m && typeof m === 'object' && Object.values(m).every((v) => Number.isFinite(Number(v)));
    for (const k of ['start_integrity', 'start_workforce']) if (patch[k] !== undefined && !Number.isFinite(Number(patch[k]))) return false;
    for (const k of ['production', 'upkeep', 'start_inventory']) if (patch[k] !== undefined && !finiteMap(patch[k])) return false;
    if (patch.production) { def.production = { ...patch.production }; s.production = { ...patch.production }; }
    if (patch.upkeep) { def.upkeep = { ...patch.upkeep }; s.upkeep_per_round = { ...patch.upkeep }; }
    for (const k of ['start_integrity', 'start_workforce']) if (patch[k] !== undefined) def[k] = Number(patch[k]);
    if (patch.start_inventory) def.start_inventory = { ...def.start_inventory, ...patch.start_inventory };
    // Remembered, so the edit survives a reset that re-reads the scenario.
    // Remembered with the same meaning SETTINGS gave it: production and upkeep
    // REPLACE the sector's maps, start values and stock are merged (PER-02).
    const kept = this.state.sector_config_patches || (this.state.sector_config_patches = {});
    const was = kept[code] || {};
    const next = { ...was };
    for (const k of ['production', 'upkeep']) if (patch[k]) next[k] = { ...patch[k] };
    for (const k of ['start_integrity', 'start_workforce']) if (patch[k] !== undefined) next[k] = Number(patch[k]);
    if (patch.start_inventory) next.start_inventory = { ...(was.start_inventory || {}), ...patch.start_inventory };
    kept[code] = next;
    this.log.write('sector_config_patched', { sector: code, patch });
    this.touch();
    return true;
  }

  // -- lifecycle --------------------------------------------------------------

  reset(runId, { silent = false, scenario = null, keepSectorPatches = !scenario } = {}) {
    if (scenario) this.applyScenario(scenario);
    const cfg = this.cfg;
    // The facilitator's sector edits (SETTINGS) outlive a reset on the same
    // scenario — that is what "start values apply on the next reset" means —
    // and die with a switch to another one.
    const sectorPatches = keepSectorPatches
      ? JSON.parse(JSON.stringify((this.state || {}).sector_config_patches || {}))
      : {};

    const sectors = {};
    for (const [code, def] of Object.entries(this.content.sectors.sectors)) {
      const sc = this.scenario.sectors[code];
      sectors[code] = {
        code,
        name: def.name,
        colour: def.colour,
        integrity: sc.start_integrity,
        status: 'ACTIVE',
        // Set only by the facilitator (or the Continuity Order / a blackout).
        // Auto-status never overwrites BROWNOUT.
        status_override: null,
        brownout_by: null,
        // What this sector chose to keep for the duration of a brownout.
        preserved_function: null,
        // TRN only: the round in which the escape valve was last used.
        emergency_movement_round: null,
        // `committed` is purpose → count: workers claimed by an action that
        // holds them for a while (GENERATOR_UPGRADE, EMERGENCY_RESTART). They
        // are still active — they are simply not free.
        workforce: { active: sc.start_workforce, injured: 0, loaned: 0, borrowed: 0, committed: {} },
        inventory: { ...sc.start_inventory },
        production: { ...sc.production },
        upkeep_per_round: { ...sc.upkeep },
        transfers_this_cycle: 0,
        // POW and WTR run a generator whose installed level sets the base they
        // produce. Null for a sector with no generator — the config decides.
        generator: null,
        faults: [],
        // FAULT REWARDS v2 (2026-09-29): the sector's stored tactical tokens, and the ones it has spent.
        opportunities: [],
        opportunities_used: [],
      };
    }

    const firstRound = this.rounds.rounds[0];
    const firstPhase = (this.rounds.phases || [])[0];
    // The engine's wall clock: Date.now() at reset, then the measured elapsed
    // of every tick, so it tracks real time and the tests can drive it.
    this.nowMs = Date.now();
    this.state = {
      run_id: runId,
      scenario_id: this.scenario.id,
      scenario_name: this.scenario.name,
      // sector → the SETTINGS edits made to its starting values and economy,
      // so a reset that re-reads the scenario from the library (see
      // refreshedScenario) can put them back on top.
      sector_config_patches: sectorPatches,
      mode: 'BRIEFING',
      phase: firstPhase ? firstPhase.id : 'SETUP',
      phase_started_at: new Date().toISOString(),
      phase_history: [],
      paused: false,
      round: firstRound.id,
      // THE ROUND TIMER (2026-09-28): one countdown per round, loaded at the
      // round's configured length in READY, run by the facilitator, reset by
      // every round change. It never carries time from one round to the next.
      round_clock: this.roundTimerFresh(firstRound.id),
      // The Council's clock has the round timer's shape: an end time while it runs.
      council_clock: { status: 'ready', running: false, duration_s: cfg.council_clock_s, remaining_s: cfg.council_clock_s, started_at: null, target_end_at: null, paused_at: null },
      game_clock_s: 0,
      // When the current phase's inject timeline was armed, in game seconds.
      timeline_armed_game_s: 0,
      // ROUND ACTIVATION: when each round was first activated, so the round
      // the city is already in can be told apart from a restart of it. (No
      // activation deals a fault since 2026-10-04.)
      rounds_activated: {},
      // THE ROUND-CHANGE LATCHES (audit 2026-10-13). A round is refreshed —
      // allowances back, AGR dealt, "this round" effects ended, "next round"
      // consequences landed — once, the first time the city moves into it. A
      // restart, PREV and a return to it do not refresh it again. A round is
      // played from its first START, and RESET of its timer never unplays it,
      // so NEXT ROUND still bills it.
      rounds_refreshed: { [firstRound.id]: new Date().toISOString() },
      rounds_played: {},
      // A round's script as the city left it, so going back and forward again
      // does not replay a beat that already fired.
      timeline_archive: {},
      // The facilitator's regulator: scheduled injection held, decay frozen.
      pressure: { faults_paused: false, decay_freeze_until_s: 0 },
      core_integrity: economy.clamp(cfg.core_start_output ?? 100),
      city_stability: 100,
      // THE ROUND IS THE PERIOD (2026-09-28). No cycle clock: `number` counts
      // economy passes — one for each round the city played, charged when the
      // next round is activated — and the last pass's summary sits beside it.
      cycle: { number: 1, last_summary: null, processed_at: null, stamped: 0, last_round: null },
      // UPKEEP (2026-10-05): one record per sector per round charged — PAID or
      // UNPAID, what was deducted, what Health it cost. The record is the
      // idempotency key: a round in here is never charged again.
      upkeep_results: {},
      // Transport's stamp allowance, counted per round (the default basis).
      // `cycle.stamped` is the same count per cycle; both are kept.
      // Two per-round allowances, counted only on success. `cycle.stamped` is
      // the same transport count per cycle, kept for the legacy basis.
      trn_approvals_used_this_round: 0,
      med_heals_used_this_round: 0,
      council: {
        // THE COUNCIL (2026-09-29): a discussion timer. `status` is idle | active | paused | expired.
        active: false, status: 'idle', count: 0, round: null,
        started_at: null, ended_at: null, expired_at: null, warned_30: false, called_by: null,
      },
      continuity_order: null,
      blackout: { active: false, started_at: null, current: [], index: 0, next_rotate_s: 0, restore: {} },
      alert: null,
      effects: [],
      // CITY EVENTS (2026-10-06): which event was used in which round (the
      // repeat policy), and the run's activations. The effects they create
      // live in `effects` like everyone else's, marked source: 'city_event'.
      city_events: { used: {}, history: [], active: [] },
      // AI ATTACKS (2026-12-08): attacks used per round, the warning running
      // now, the sectors in hiding (not DARK: they keep their status and owe
      // their upkeep) and the run's history. See lib/ai-attacks.js.
      ai: { used: {}, pending: null, hidden: {}, last: null, history: [] },
      // FALSE TELEMETRY (2026-10-06): phantom alerts, kept apart from every
      // sector's `faults` so nothing decays, repairs, consumes or pays on them.
      false_alerts: [],
      scheduled: [],
      timeline: [],
      requests: [],
      transfers: [],
      healing: [],
      // COM's hand-maintained public board (never read from inventory) and
      // AGR's dealt hand for the round (dealt once, kept here, never rerolled
      // by a render). Both are filled in below once sectors exist.
      broadcast: null,
      // Fault rewards claimed this run, by fault instance. Once each, ever, per run.
      rewards_claimed: {},
      // v17: the scarcity guardrail's two counters, and each sector's last archetype (anti-repeat).
      repair_material_units_consumed: 0,
      // v17.3: the scarcity budget's basis (binder units of issued, uncancelled faults),
      // what unresolved rewards have reserved, and what paid rewards have created.
      repair_material_units_issued: 0,
      agr: { round: null, offered: [], selected: null, used: false, target: null, previous: [], reroll_count: 0, history: [], notice: null, last_result: null },
      // A freight-slot arrangement AGR has proposed to Transport and Transport
      // has not yet answered. Authoritative state, so it survives a refresh.
      slot_requests: [],
      intel: (this.scenario.intel || []).map((i) => ({ ...i })),
      sound_enabled: cfg.sound_enabled !== false,
      sectors,
      ticker: [],
      announcements: [],
      // 290 is the public half of the seeded discrepancy; the WTR binder
      // prints 340. Both resolve F-201. These are never reconciled (§7).
      telemetry: { wtr_reservoir_pressure: 290, core_output_pct: economy.clamp(cfg.core_start_output ?? 100) },
    };
    this.initGenerators();
    this.state.city_stability = economy.computeStability(this);
    this.state.broadcast = this.emptyBroadcast();

    this.delayed = [];
    this.runbookDone = new Set();
    this.nextId = 1;
    this.armTimeline(firstRound.id);

    if (!silent) this.log.write('run_reset', { run_id: runId, scenario: this.scenario.id });
    this.agrEnsureOffer({ by: 'reset' });
    this.touch();
  }

  /**
   * A run saved before continuous gameflow (2026-09-21) carries a phase that
   * no longer exists and a round clock the length of one round. Bring it
   * forward without touching the city itself: the phase lands on its
   * continuous equivalent, and a debrief phase becomes the end of the run.
   */
  migrateContinuous() {
    /*
      A run saved under an older build carries a phase id this one has never
      heard of — DEBRIEF_1 from the round era, INTERDEPENDENCE from the seven
      waves. The phases ARE the rounds now, so the round it was in IS the
      answer: match on that first and fall back to the named map only for the
      phases that ended a run. Getting this wrong would show Round 0 on a
      console whose city is three rounds deep.
    */
    const LEGACY_END = ['DEBRIEF_1', 'DEBRIEF_2', 'FINISHED', 'ENDED'];
    const phases = this.rounds.phases || [];
    const known = phases.some((p) => p.id === this.state.phase);
    if (!known) {
      const ended = LEGACY_END.includes(this.state.phase);
      const byRound = phases.find((p) => p.round === this.state.round && p.mode !== 'ENDED');
      const to = (ended ? phases.find((p) => p.mode === 'ENDED') : byRound) || byRound || phases[0];
      this.log.write('phase_migrated', { from: this.state.phase, to: to.id, round: this.state.round, reason: 'simplified_round_flow' });
      this.state.phase = to.id;
      // A run that was already playing keeps playing: only a run that had not
      // started, or one that had ended, takes the phase's own mode.
      if (this.state.mode !== 'PAUSED' && (ended || this.state.mode === 'BRIEFING')) this.state.mode = to.mode;
    }
    // One phase per round is an invariant now, so a snapshot whose pair
    // disagrees — written by a build that had several phases inside a round —
    // is repaired the same way: the round the city was actually playing wins.
    const here = this.phaseConfig();
    if (here && here.mode !== 'ENDED' && here.round !== this.state.round) {
      const fixed = phases.find((p) => p.round === this.state.round && p.mode !== 'ENDED');
      if (fixed && fixed.id !== here.id) {
        this.log.write('phase_realigned', { from: here.id, to: fixed.id, round: this.state.round });
        this.state.phase = fixed.id;
      }
    }
    // The breather is gone: a run frozen in one must not stay frozen for ever.
    delete this.state.breather;
    delete this.state.wall_debrief;
    if (typeof this.state.timeline_armed_game_s !== 'number') {
      this.state.timeline_armed_game_s = this.state.game_clock_s || 0;
    }
  }

  /** Restore from a snapshot written by a previous process. */
  restore(snapshot) {
    if (!snapshot || !snapshot.state) return false;
    if (snapshot.scenario) {
      // The saved scenario keeps every live edit the facilitator made, but a
      // newer build may know settings the snapshot predates: fill those from
      // the freshly resolved defaults so a redeploy mid-run never leaves a
      // hole in the configuration.
      const { deepMerge } = require('./config');
      this.applyScenario({
        ...snapshot.scenario,
        defaults: deepMerge(this.cfg, snapshot.scenario.defaults || {}),
      });
    }
    // A snapshot from an older build may predate a field; fill gaps from a
    // fresh state so a redeploy mid-run never crashes a projection.
    const fresh = this.state;
    this.state = { ...fresh, ...snapshot.state };
    this.nowMs = Date.now();
    this.migrateRoundTimer();
    // A run saved before THE COUNCIL became a timer (2026-09-29): give the sitting
    // its status and its clock the timer's shape, and keep it sitting if it was.
    this.state.council = { ...fresh.council, ...(this.state.council || {}) };
    if (!['idle', 'active', 'paused', 'expired'].includes(this.state.council.status)) this.state.council.status = this.state.council.active ? 'active' : 'idle';
    this.migrateCouncilClock();
    for (const [code, s] of Object.entries(this.state.sectors)) {
      const base = fresh.sectors[code] || {};
      this.state.sectors[code] = { ...base, ...s, workforce: { ...base.workforce, ...s.workforce } };
      const wf = this.state.sectors[code].workforce;
      if (!wf.committed || typeof wf.committed !== 'object') wf.committed = {};
      if (this.state.sectors[code].generator === undefined) this.state.sectors[code].generator = null;
      if (this.state.sectors[code].preserved_function === undefined) this.state.sectors[code].preserved_function = null;
      if (this.state.sectors[code].emergency_movement_round === undefined) this.state.sectors[code].emergency_movement_round = null;
    }
    this.migrateTransfers();
    // A snapshot from the deadline era: strip every clock field, reopen a
    // fault a clock had marked EXPIRED, and never fire a penalty for it.
    for (const sec of Object.values(this.state.sectors)) {
      for (const f of sec.faults || []) {
        for (const k of ['deadline', 'deadline_s', 'deadline_remaining_s', 'deadline_at', 'time_remaining', 'time_limit',
          'integrity_penalty', 'expired', 'expired_at', 'warned_30']) delete f[k];
        if (!f.resolved && f.status === 'EXPIRED') f.status = 'ACTIVE';
      }
    }
    if (!this.state.broadcast || !this.state.broadcast.rows) this.state.broadcast = this.emptyBroadcast();
    if (this.state.broadcast.priority === undefined) this.state.broadcast.priority = null;
    if (this.state.broadcast.focus === undefined) this.state.broadcast.focus = null;
    for (const code of Object.keys(this.state.sectors)) {
      if (!this.state.broadcast.rows[code]) this.state.broadcast.rows[code] = { power: null, water: null, med: null, parts: null, round: null, report_round: null };
      // A run saved before 2026-09-24 has rows stamped with the cycle only. The
      // round it was reported in cannot be recovered from a cycle, so the card
      // shows those rows without a tag rather than guessing one.
      if (this.state.broadcast.rows[code].report_round === undefined) this.state.broadcast.rows[code].report_round = null;
      // A run saved while COMM could claim a condition carries a word nothing
      // reads any more (2026-09-25). It goes, so no screen can resurrect it.
      delete this.state.broadcast.rows[code].status;
    }
    if (!this.state.agr || !Array.isArray(this.state.agr.offered)) {
      this.state.agr = { round: null, offered: [], selected: null, used: false, target: null, previous: [], reroll_count: 0, history: [], notice: null };
    }
    if (this.state.agr.notice === undefined) this.state.agr.notice = null;
    if (!Array.isArray(this.state.slot_requests)) this.state.slot_requests = [];
    if (!this.state.upkeep_results || typeof this.state.upkeep_results !== 'object') this.state.upkeep_results = {};
    if (!this.state.rewards_claimed || typeof this.state.rewards_claimed !== 'object') this.state.rewards_claimed = {};
    this.initGenerators();
    if (!this.state.pressure || typeof this.state.pressure !== 'object') this.state.pressure = { faults_paused: false, decay_freeze_until_s: 0 };
    if (typeof this.state.repair_material_units_consumed !== 'number') this.state.repair_material_units_consumed = 0;
    if (typeof this.state.repair_material_units_issued !== 'number') this.state.repair_material_units_issued = 0;
    for (const s of Object.values(this.state.sectors || {})) {
      if (!Array.isArray(s.opportunities)) s.opportunities = [];
      if (!Array.isArray(s.opportunities_used)) s.opportunities_used = [];
      for (const f of s.faults || []) {
        if (typeof f.wrong_code_attempts !== 'number') f.wrong_code_attempts = 0;
        if (typeof f.material_units !== 'number') f.material_units = rewards.units(f.resources_required);
        if (typeof f.reward_applied !== 'boolean') f.reward_applied = !!(this.state.rewards_claimed && this.state.rewards_claimed[f.id]);
        if (f.issued_round === undefined) f.issued_round = null;
        if (f.armed === undefined) f.armed = null;
        if (f.last_rejection === undefined) f.last_rejection = null;
      }
    }
    // FAULT REWARDS v2 (2026-09-29): a fault from an older run carries no reward,
    // or a dealt one of the old rolled shape — its fixed reward comes from the
    // table now. A reward already paid stays paid.
    for (const [code, sec] of Object.entries(this.state.sectors)) {
      for (const f of sec.faults || []) {
        if (f.reward === undefined || (f.reward && !f.reward.fixed)) {
          const paid = f.reward && (f.reward.result_text || f.reward.display_label);
          f.reward = rewards.assign(this, code, f);
          if (f.reward && f.reward_applied && paid) f.reward.result_text = String(paid);
        }
      }
    }
    this.migrateContinuous();
    this.repairRestoredRound();
    this.migrateRoundLatches();
    this.agrEnsureOffer({ by: 'restore' });
    this.delayed = snapshot.delayed || [];
    this.runbookDone = new Set(snapshot.runbook_done || []);
    this.nextId = snapshot.next_id || 1000;
    this.touch();
    return true;
  }

  /**
   * A snapshot whose round this build does not know (a foreign or corrupt
   * file) is realigned to its phase's round, or to the first round, and the
   * repair is logged — never read silently as Round 0 for the timer while the
   * screens say another number (audit 2026-10-13, RND-13).
   */
  repairRestoredRound() {
    const known = (id) => this.rounds.rounds.some((r) => r.id === id);
    if (known(this.state.round)) return false;
    const phase = this.phaseConfig(this.state.phase);
    const to = phase && known(phase.round) ? phase.round : this.rounds.rounds[0].id;
    this.log.write('restore_round_repaired', { from: this.state.round ?? null, to, phase: this.state.phase });
    this.state.round = to;
    if (!phase) {
      const p = (this.rounds.phases || []).find((x) => x.round === to && x.mode !== 'ENDED');
      if (p) this.state.phase = p.id;
    }
    return true;
  }

  /** A snapshot from before the round-change latches: every round the city has reached was refreshed, and every billed round was played. */
  migrateRoundLatches() {
    const st = this.state;
    if (!st.timeline_archive || typeof st.timeline_archive !== 'object') st.timeline_archive = {};
    if (!st.rounds_played || typeof st.rounds_played !== 'object') {
      st.rounds_played = {};
      for (const id of Object.keys(st.upkeep_results || {})) st.rounds_played[id] = true;
      if (st.round_clock && st.round_clock.started) st.rounds_played[st.round] = true;
    }
    if (!st.rounds_refreshed || typeof st.rounds_refreshed !== 'object') {
      st.rounds_refreshed = {};
      const here = this.roundOrdinal(st.round);
      for (const r of this.rounds.rounds) if (this.roundOrdinal(r.id) <= here) st.rounds_refreshed[r.id] = true;
      for (const id of Object.keys(st.rounds_activated || {})) st.rounds_refreshed[id] = true;
    }
  }

  /**
   * A snapshot written before requests and transfers were separated holds one
   * `transfers[]` where REQUESTED meant "asked". Split it on the way in, so a
   * redeploy mid-round does not strand a live session's paperwork.
   */
  migrateTransfers() {
    const st = this.state;
    if (!Array.isArray(st.requests)) st.requests = [];
    if (!Array.isArray(st.healing)) st.healing = [];
    if (st.trn_approvals_used_this_round === undefined) {
      st.trn_approvals_used_this_round = Number(st.stamps_this_round || 0);
    }
    if (st.med_heals_used_this_round === undefined) st.med_heals_used_this_round = 0;
    delete st.stamps_this_round;

    const keep = [];
    for (const t of st.transfers || []) {
      if (t.supplier || t.requester) { st.requests.push(t); continue; }   // already a request
      switch (t.status) {
        case 'REQUESTED':
          st.requests.push({
            ...t, supplier: t.from, requester: t.to, transfer_id: null, fulfilled_at: null,
          });
          continue;
        case 'DECLINED':
          st.requests.push({
            ...t, supplier: t.from, requester: t.to, status: 'DECLINED_BY_SUPPLIER',
          });
          continue;
        case 'AGREED':
        case 'WAITING_TRN':
          keep.push({ ...t, status: 'PENDING_TRN_APPROVAL', created_by: t.from, request_id: null });
          continue;
        case 'STAMPED':
          keep.push({ ...t, status: 'APPROVED', approved_at: t.stamped_at, approved_by: 'TRN' });
          continue;
        default:
          keep.push({ ...t, approved_at: t.approved_at ?? t.stamped_at ?? null });
      }
    }
    st.transfers = keep;
  }

  serialise() {
    return {
      state: this.state,
      scenario: this.scenario,
      delayed: this.delayed,
      runbook_done: [...this.runbookDone],
      next_id: this.nextId,
      saved_at: new Date().toISOString(),
    };
  }

  /** Round definition with the scenario's `round_length_s` override applied (spec §44). */
  roundConfig(id = this.state.round) {
    const base = this.rounds.rounds.find((r) => r.id === id) || this.rounds.rounds[0];
    const over = (this.cfg.round_length_s || {})[base.id];
    if (over === undefined || over === null || over === '') return base;
    return { ...base, length_s: Math.max(0, Number(over) || 0) };
  }

  phaseConfig(id = this.state.phase) {
    return (this.rounds.phases || []).find((p) => p.id === id) || null;
  }

  touch() { this.changed += 1; }

  id(prefix) { return `${prefix}-${String(this.nextId++).padStart(4, '0')}`; }

  /**
   * Is the simulation frozen? The facilitator's emergency pause, the briefing
   * before live play, and the end of the simulation stop time. Continuous
   * gameflow (2026-09-21) removed the breather: during live play the only
   * full stop is the Admin's emergency pause.
   */
  get frozen() {
    return this.state.paused ||
      this.state.mode === 'PAUSED' || this.state.mode === 'BRIEFING' || this.state.mode === 'ENDED' ||
      // A Council called before the round's timer ever started sits inside the
      // briefing: the room talks, the city stays still (audit 2026-10-13, COM-03).
      (this.state.mode === 'COUNCIL' && this.state.council && ['BRIEFING', 'PAUSED'].includes(this.state.council.mode_before));
  }

  /** A sector by its own code — never a key inherited from Object.prototype (audit SEC-03). */
  sectorOf(code) {
    return typeof code === 'string' && Object.prototype.hasOwnProperty.call(this.state.sectors, code) ? this.state.sectors[code] : null;
  }

  /** Has the room played round `id`? Latched on its first START, never cleared by RESET or a restart. */
  roundPlayed(id = this.state.round) {
    if ((this.state.rounds_played || {})[id]) return true;
    return id === this.state.round && !!(this.state.round_clock && this.state.round_clock.started);
  }

  /** The run has ended: the final state stands, and only the facilitator's corrections reach it. */
  get ended() { return this.state.mode === 'ENDED'; }

  /**
   * THE ROUND TIMER (2026-09-28). One countdown per round: it loads at the
   * round's configured length in READY whenever the round changes, START runs
   * it, PAUSE holds the exact time, RESET goes back to the full length, SET,
   * ADD and TAKE move it by hand, and 00:00 stops it as EXPIRED. It is
   * measured from an end timestamp while it runs, never by subtraction, so no
   * tick, refresh or reconnect can make a screen drift. The spec's
   * camelCase fields map 1:1: timerStatus = status, roundDurationSeconds =
   * duration_s, remainingSeconds = remaining_s, startedAt / targetEndAt /
   * pausedAt = started_at / target_end_at / paused_at. `running` and
   * `started` are derived and kept for the screens.
   */
  roundTimerFresh(id = this.state.round) {
    const length = Math.max(0, Number(this.roundConfig(id).length_s) || 0);
    return { status: 'ready', duration_s: length, remaining_s: length, started_at: null, target_end_at: null, paused_at: null, running: false, started: false };
  }

  /**
   * Load round `id`'s timer in place: full length, READY, stopped. The operating
   * cycle is not touched — a round change moves nothing else in the city.
   */
  roundTimerLoad(id = this.state.round) {
    Object.assign(this.state.round_clock, this.roundTimerFresh(id));
  }

  /** The server syncs the engine's wall clock to real time before every intent, so PAUSE, SET and ADD read the exact second. */
  syncNow(ms) {
    if (Number.isFinite(ms) && ms > this.nowMs) this.nowMs = ms;
  }

  /** Seconds left on the round timer right now: from its end time while it runs, else what it holds. */
  roundTimerRemaining() {
    const clk = this.state.round_clock;
    if (clk.status === 'running' && Number.isFinite(Number(clk.target_end_at)) && clk.target_end_at !== null) {
      return Math.max(0, (Number(clk.target_end_at) - this.nowMs) / 1000);
    }
    return Math.max(0, Number(clk.remaining_s) || 0);
  }

  /** The faults content assigns to round `id`, in ring order then by code: the round's whole card set. */
  faultsForRound(id) {
    const order = Object.keys(this.state.sectors);
    return [...this.faultsByCode.values()]
      .filter((f) => f.round === id)
      .sort((a, b) => (order.indexOf(a.sector) - order.indexOf(b.sector)) || a.code.localeCompare(b.code));
  }

  /**
   * ROUND ACTIVATION. The facilitator's round button is one action: the round
   * changes, its timer loads at full length in READY, and the outgoing round's
   * upkeep is charged if it was played. It deals NOTHING.
   *
   * MANUAL FAULTS (2026-10-04). Until this date a round button also dealt every
   * fault the content assigned to the round. That is gone, at the user's
   * instruction: no fault anywhere is fired by anything but the facilitator's
   * own hand — `fire_fault` from the library, or a timeline item the
   * facilitator presses. The content still carries a `round` on each fault,
   * and the library still groups by it, as the facilitator's guide to which
   * faults belong where; it is advice now, not a deal. Activating the round
   * the city is already in is refused unless `restart` is given: then the
   * timer reloads and any of this round's faults the facilitator has already
   * fired go back to active in place — still no new records.
   */
  activateRound(id, { restart = false, by = 'facilitator' } = {}) {
    const round = this.rounds.rounds.find((r) => r.id === id);
    if (!round) return { ok: false, reason: 'unknown_round', round: id };
    const phase = (this.rounds.phases || []).find((p) => p.round === id && p.mode !== 'ENDED');
    if (!phase) return { ok: false, reason: 'no_phase_for_round', round: id };
    if (!this.state.rounds_activated) this.state.rounds_activated = {};
    const activated = this.state.rounds_activated;
    const current = this.state.phase === phase.id && this.state.round === id;
    if (current && activated[id] && !restart) return { ok: false, reason: 'round_already_active', round: id };
    // After END the only way back is into the round the city ended in — PREV
    // from the end resumes that round; it never jumps the city to another one
    // and never bills it (audit 2026-10-13, RND-01).
    if (this.ended && id !== this.state.round) return { ok: false, reason: 'run_ended', round: id, current: this.state.round };
    const at = new Date().toISOString();
    const before = this.state.round;
    /*
      THE ROUND IS THE PERIOD (2026-09-28): moving on from a round the city
      played charges that round's production and upkeep first.

      Round 0 is charged like any other (2026-09-29). It used to be exempt as
      orientation, which meant the tables read 2 POWER · 1 WATER · READY on
      their upkeep panel for the whole of it and were never asked for it — a
      bill the console promised and the engine quietly forgave. The first
      deduction now lands when Round 1 is activated, for the Round 0 the room
      just played, which is the moment every screen was already pointing at.

      The other two exemptions stand: a round whose clock was never started is
      not charged — clicking through the rounds to set up a run must not
      invoice anybody — and going back charges nothing at all.
    */
    let charged = null;
    // "Played" is latched on the round's first START (rounds_played), so a
    // RESET of its timer or a restart cannot forgive its bill (RND-08).
    if (before !== id && this.roundOrdinal(id) > this.roundOrdinal(before) && this.roundPlayed(before)) {
      charged = economy.processCycle(this, { round: before });
      // A round already charged (PROCESS UPKEEP NOW, or re-entered after PREV) is not charged twice.
      if (charged && charged.repeated) charged = null;
    }
    // 1–4: the round itself — the previous timer stops, this round's loads READY.
    if (this.state.phase !== phase.id) this.setPhase(phase.id);
    // A RESTART reloads this round's timer and its script and puts the faults
    // fired in it back to active. It is not a round change: allowances, AGR's
    // decision, "this round" effects and pending upgrades stay as they are
    // (audit 2026-10-13, RND-06). Resuming from END changes nothing but the phase.
    const reset = [];
    if (before === id && restart) {
      this.roundTimerLoad(id);
      this.armTimeline(id);
      // Every fault the facilitator fired in this round, whatever round its
      // card belongs to — the late shift and the reference chains included
      // (RND-07). The newest instance of each card, as before.
      for (const [code, sector] of Object.entries(this.state.sectors)) {
        const latest = new Map();
        for (const f of sector.faults) if (f.issued_round === id) latest.set(f.code, f);
        for (const f of latest.values()) {
          this.resetFaultInstance(code, f, at);
          reset.push(f.code);
        }
      }
    }
    activated[id] = activated[id] || at;
    this.log.write('round_activated', { round: id, restart, reset, at, by, upkeep_charged_for: charged ? before : null, faults_dealt: 0 });
    this.ticker('round', `ROUND ${this.roundOrdinal(id)} ${restart ? `RESTARTED — ${reset.length} FAULTS RESET` : 'ACTIVATED — fire its faults from the library'}`, { scope: 'admin' });
    this.touch();
    const clk = this.state.round_clock;
    return { ok: true, round: id, restart, reset, at, charged: charged ? before : null, timer: { status: clk.status, remaining_s: clk.remaining_s, duration_s: clk.duration_s } };
  }

  /**
   * THE RUN BEGINS. A run is born inside its first round rather than moved
   * into it, so nothing ever activated Round 0: this stamps it activated once
   * when the run starts, so the round chip reads as the round the city is in
   * and not as a round waiting to be opened. Since 2026-10-04 activation deals
   * nothing, so this moves no fault — the first round's cards are the
   * facilitator's to fire, like every other round's. Idempotent and narrow: a
   * run already stamped, or already past its first round, is left alone.
   */
  startFirstRound({ by = 'run_start' } = {}) {
    const first = this.rounds.rounds[0];
    if (!first) return { ok: false, reason: 'no_rounds' };
    if ((this.state.rounds_activated || {})[first.id]) return { ok: false, reason: 'already_started', round: first.id };
    if (this.state.round !== first.id) return { ok: false, reason: 'past_first_round', round: this.state.round };
    return this.activateRound(first.id, { by });
  }

  /** Put an existing fault instance back to active and unresolved. The record stays, its history with it. */
  resetFaultInstance(sectorCode, inst, at = new Date().toISOString()) {
    inst.resolved = false; inst.resolved_at = null; inst.resolved_by_code = null;
    inst.status = 'ACTIVE'; inst.resolving = false; inst.paused = false;
    inst.attempts = 0; inst.consecutive_invalid = 0; inst.locked_until_s = 0; inst.lockouts = 0; inst.wrong_code_attempts = 0;
    inst.opened_at = null; inst.first_action_at = null;
    inst.armed = null; inst.last_rejection = null;   // a reward already paid stays paid (once per session)
    inst.fired_at = at; inst.restarted_at = at; inst.restarts = (inst.restarts || 0) + 1;
    this.log.write('fault_reset', { sector: sectorCode, fault: inst.code, id: inst.id, restarts: inst.restarts, at });
  }

  /** A snapshot whose Council clock has no status or end time: give it the timer's shape (2026-09-29). */
  migrateCouncilClock() {
    const clk = this.state.council_clock || {};
    if (['ready', 'running', 'paused', 'expired'].includes(clk.status) && 'target_end_at' in clk) return;
    const len = this.councilLength();
    const remaining = Math.max(0, Number(clk.remaining_s) || 0);
    const active = !!this.state.council.active;
    const running = active && !!clk.running && remaining > 0;
    this.state.council_clock = {
      status: !active ? 'ready' : running ? 'running' : remaining > 0 ? 'paused' : 'expired',
      running,
      duration_s: len,
      remaining_s: active ? remaining : len,
      started_at: this.state.council.started_at || null,
      target_end_at: running ? this.nowMs + remaining * 1000 : null,
      paused_at: null,
    };
    if (active) this.state.council.status = running ? 'active' : remaining > 0 ? 'paused' : 'expired';
  }

  /** A snapshot from the MASTER TIME era carries a clock without a status: give it the round timer's shape. */
  migrateRoundTimer() {
    const clk = this.state.round_clock || {};
    if (clk.status) return;
    const length = Math.max(0, Number(this.roundConfig().length_s) || 0);
    const remaining = Math.max(0, Number(clk.remaining_s) || 0);
    const running = !!clk.running;
    const started = !!clk.started;
    this.state.round_clock = {
      status: running ? 'running' : started ? (remaining > 0 ? 'paused' : 'expired') : 'ready',
      duration_s: length,
      remaining_s: started ? remaining : length,
      started_at: null,
      target_end_at: running ? this.nowMs + remaining * 1000 : null,
      paused_at: null,
      running,
      started,
    };
  }

  /**
   * THE PERIOD every stamped thing is measured in: the ROUND (2026-09-28).
   * COM's board ages by rounds, AGR is dealt a round at a time, a producing
   * sector generates once a round, and a "lasts until the period ends"
   * effect ends with the round. The operating cycle that used to be the
   * period is gone: activating the next round charges the outgoing round's
   * upkeep and hands every allowance back.
   */
  periodKey() { return this.state.round; }

  /**
   * THE VISIBLE ROUND (2026-09-21). One number, 0 to 7, and the only fact
   * about the round any screen is given: R2 → 2. The rounds still carry their
   * own inject timelines and fault pools, and the facilitator's runbook still
   * names the waves inside them — on paper. Nothing names them on a screen,
   * because a descriptive title is how a room learns to predict the crisis.
   */
  roundOrdinal(id = this.state.round) {
    const m = /^R(\d+)$/.exec(String(id || ''));
    if (m) return Number(m[1]);
    const i = this.rounds.rounds.findIndex((r) => r.id === id);
    return i < 0 ? 0 : i;
  }

  // -- feed -------------------------------------------------------------------

  /**
   * `scope`: undefined = everyone (wall included); a sector code = that sector
   * and the facilitator; 'admin' = facilitator only.
   */
  ticker(kind, text, { scope } = {}) {
    const entry = { t: new Date().toISOString(), kind, text };
    if (scope) entry.scope = scope;
    this.state.ticker.unshift(entry);
    if (this.state.ticker.length > TICKER_MAX) this.state.ticker.length = TICKER_MAX;
    this.touch();
  }

  announce(text, { sector = null, kind = null, round = null } = {}) {
    const entry = { t: new Date().toISOString(), text };
    if (sector) entry.sector = sector;
    // A notice that belongs to a round (an AGR decision) says so, so the round
    // change can take it down; a facilitator's notice stays until the next one.
    if (kind) entry.kind = kind;
    if (round) entry.round = round;
    this.state.announcements.unshift(entry);
    if (this.state.announcements.length > ANNOUNCE_MAX) this.state.announcements.length = ANNOUNCE_MAX;
    this.log.write('announce', { text, sector });
    if (!sector) this.ticker('announce', text);
    this.touch();
  }

  /** Full-screen emergency overlay; clients shrink it after alert_full_screen_s. */
  setAlert({ title, subtitle = '', big = '', full_s = null }) {
    this.state.alert = {
      id: this.id('A'), title: String(title || '').trim(), subtitle: String(subtitle || ''),
      big: String(big || ''), t: new Date().toISOString(), dismissed: false,
      // How long the takeover holds before it shrinks, when the alert says so
      // (a major round transition); otherwise the scenario's setting.
      full_s: Number(full_s) > 0 ? Number(full_s) : null,
    };
    this.log.write('alert', { title: this.state.alert.title, subtitle: this.state.alert.subtitle });
    this.ticker('event', this.state.alert.title);
    this.sting('alert');
    this.touch();
    return this.state.alert;
  }

  dismissAlert() {
    if (!this.state.alert) return false;
    this.log.write('alert_dismissed', { id: this.state.alert.id });
    this.state.alert = null;
    this.touch();
    return true;
  }

  sting(name) {
    if (!this.state.sound_enabled) return;
    this.stings.push(name);
  }

  drainStings() {
    const out = this.stings;
    this.stings = [];
    return out;
  }

  setSound(on) {
    this.state.sound_enabled = !!on;
    this.log.write('sound', { on: this.state.sound_enabled });
    this.touch();
  }

  // -- status -----------------------------------------------------------------

  /**
   * Derive status from integrity, without clobbering a facilitator override.
   * DARK at the configured floor wins over everything; BROWNOUT is held until
   * lifted by hand or by the blackout rotation.
   */
  refreshStatus(sector) {
    const darkAt = Number(this.cfg.dark_at ?? 0);
    if (sector.integrity <= darkAt) {
      sector.integrity = Math.max(0, sector.integrity);
      if (sector.status !== 'DARK') {
        this.ticker('status', `${sector.code} IS DARK`);
        this.log.write('status', { sector: sector.code, status: 'DARK' });
        this.sting('dark');
        this.touch();
      }
      sector.status = 'DARK';
      return;
    }
    if (sector.status_override === 'BROWNOUT') {
      if (sector.status !== 'BROWNOUT') this.touch();
      sector.status = 'BROWNOUT';
      return;
    }
    if (sector.status_override === 'DARK') {
      sector.status = 'DARK';
      return;
    }
    const next = sector.integrity < this.cfg.critical_below ? 'CRITICAL' : 'ACTIVE';
    if (next !== sector.status) {
      this.log.write('status', { sector: sector.code, status: next });
      if (next === 'CRITICAL') {
        this.ticker('status', `${sector.code} CRITICAL`);
        this.sting('critical');
      }
      this.touch();
    }
    sector.status = next;
  }

  setIntegrity(code, value) {
    const s = this.sectorOf(code);
    if (!s) return false;
    // A value that is not a number is refused, never stored as NaN (audit ECO-08).
    if (!Number.isFinite(Number(value)) || value === null || value === '') return false;
    s.integrity = Math.max(0, Math.min(100, Number(value)));
    this.refreshStatus(s);
    this.log.write('set_integrity', { sector: code, value: Math.round(s.integrity * 10) / 10 });
    this.touch();
    return true;
  }

  adjustIntegrity(code, delta) {
    const s = this.sectorOf(code);
    if (!s) return false;
    if (!Number.isFinite(Number(delta || 0))) return false;
    return this.setIntegrity(code, s.integrity + Number(delta || 0));
  }

  setStatus(code, value, { by = 'facilitator' } = {}) {
    const s = this.sectorOf(code);
    if (!s) return false;
    // Only a status the facilitator can actually hold a sector in. CRITICAL is
    // derived from Health and an override of it did nothing but print a ticker
    // line that said it had (audit ECO-13); anything else is junk.
    // null clears the override, like ACTIVE.
    if (value !== null && value !== undefined && !['ACTIVE', 'BROWNOUT', 'DARK'].includes(value)) return false;
    s.status_override = value === 'ACTIVE' ? null : value;
    s.brownout_by = value === 'BROWNOUT' ? by : null;
    // Leaving brownout drops the choice; entering it asks for a new one.
    if (value !== 'BROWNOUT') s.preserved_function = null;
    if (value === 'ACTIVE' && s.integrity <= Number(this.cfg.dark_at ?? 0)) {
      // Restoring a sector that is at the floor: give it a foothold.
      s.integrity = Math.max(s.integrity, Number(this.cfg.dark_at ?? 0) + 1);
    }
    s.status = value;
    this.refreshStatus(s);
    this.log.write('set_status', { sector: code, status: value, by });
    this.ticker('status', `${code} → ${value}`);
    if (value === 'BROWNOUT') this.sting('brownout');
    if (value === 'DARK') this.sting('dark');
    this.touch();
    return true;
  }

  /** CORE OUTPUT (%). `core_integrity` is the historical field name. */
  setCoreOutput(value) {
    if (!Number.isFinite(Number(value)) || value === null || value === '') return false;
    const before = this.state.core_integrity;
    this.state.core_integrity = Math.max(0, Math.min(100, Math.round(Number(value))));
    this.state.telemetry.core_output_pct = this.state.core_integrity;
    this.log.write('set_core_integrity', { value: this.state.core_integrity });
    this.ticker('core', `CORE OUTPUT ${this.state.core_integrity}%`);
    if (before >= 60 && this.state.core_integrity < 60) this.sting('core_warning');
    this.state.city_stability = economy.computeStability(this);
    this.touch();
  }

  setCoreIntegrity(value) { return this.setCoreOutput(value); }

  setStability({ mode, value }) {
    const st = { ...(this.cfg.stability || {}) };
    if (mode) st.mode = mode === 'manual' ? 'manual' : 'auto';
    if (value !== undefined) st.manual_value = economy.clamp(value);
    this.cfg = { ...this.cfg, stability: st };
    this.scenario.defaults = this.cfg;
    this.state.city_stability = economy.computeStability(this);
    this.log.write('set_stability', { mode: st.mode, value: st.manual_value });
    this.touch();
  }

  setTelemetry(patch = {}) {
    Object.assign(this.state.telemetry, patch);
    this.log.write('set_telemetry', { telemetry: patch });
    this.touch();
  }

  setIntel(key, patch) {
    const item = this.state.intel.find((i) => i.key === key);
    const values = typeof patch === 'object' && patch ? patch : { value: patch };
    if (item) Object.assign(item, values);
    else this.state.intel.push({ key, label: values.label || key.toUpperCase(), value: values.value ?? '—', hidden_in_brownout: !!values.hidden_in_brownout });
    this.log.write('intel', { key, ...values });
    this.touch();
    return true;
  }

  // -- faults -----------------------------------------------------------------

  /** Instantiate a fault definition onto a sector. */
  fireFault(faultCode, sectorCode, { source = 'facilitator', at = null, explicit = false } = {}) {
    const def = this.faultsByCode.get(faultCode);
    if (!def) return { ok: false, reason: 'unknown_fault' };
    // Injection can be held without freezing the game. A facilitator firing by
    // hand still gets through — the hold is on the script, not on them. (Since
    // 2026-10-04 nothing but the facilitator fires a fault, so the hold only
    // ever meets a scheduled event now; `explicit` is kept for callers.)
    if (this.state.pressure && this.state.pressure.faults_paused && source !== 'facilitator' && !explicit) {
      return { ok: false, reason: 'fault_injection_paused', source };
    }

    // A fault lands on the sector whose binder holds its card — on any other
    // table it is unsolvable, because nobody there has the procedure (audit CNT-12).
    if (sectorCode && String(sectorCode).toUpperCase() !== def.sector) return { ok: false, reason: 'wrong_sector_for_fault', owner: def.sector };
    if (this.ended) return { ok: false, reason: 'run_ended' };
    const target = def.sector;
    const sector = this.sectorOf(target);
    if (!sector) return { ok: false, reason: 'unknown_sector' };

    if (sector.faults.some((f) => f.code === faultCode && !f.resolved)) {
      return { ok: false, reason: 'already_active' };
    }

    // There is no deadline: decay is the only clock on a fault. An old
    // `deadline_s` in the content or in an override is read and ignored.
    const override = (this.cfg.fault_overrides || {})[def.code] || {};
    // Extra accepted codes are ADDED to the content's answer, never replace it.
    const validCodes = [...new Set([...def.valid_codes, ...(override.extra_valid_codes || [])])];

    const crossSector = (def.spec_refs || []).some((r) => r.binder && r.binder !== def.sector);

    const instance = {
      id: this.id('F'),
      code: def.code,
      name: def.name,
      flavour: def.flavour,
      severity: def.severity,
      crew_required: def.crew_required,
      resources_required: { ...def.resources_required },
      decay_per_min: def.decay_per_min,
      attempts: 0,
      // Lifetime `attempts` is what the contract reports; the lockout runs off
      // a separate consecutive counter that any accepted code resets.
      consecutive_invalid: 0,
      locked_until_s: 0,
      lockouts: 0,
      status: 'ACTIVE',
      fired_at: at || new Date().toISOString(),
      opened_at: null,
      first_action_at: null,
      resolved: false,
      resolved_at: null,
      paused: false,
      cross_sector: crossSector,
      resources_consumed: null,
      // P2 architectural insurance (spec §9). Null unless a preset/timeline
      // fired it, in which case it names the source.
      triggered_by: source === 'facilitator' ? null : source,
      valid_codes: validCodes,
      false_alarm: def.false_alarm,
      procedure: def.procedure,
      // v17.3: the round it was issued in, the wrong-code counter the card
      // shows, and the budget bookkeeping the reward runs on.
      issued_round: this.state.round,
      wrong_code_attempts: 0,
      material_units: rewards.units(def.resources_required),
      reward_applied: false,
      reward_awarded_at: null,
      // FAULT REWARDS v2: what the table has armed for the next attempt, and the last rejected code.
      armed: null,
      last_rejection: null,
      // LATE SHIFT (2026-10-05): the word on the card, and nothing else — no
      // clock runs on it; the pressure a P-10 carries is its decay_per_min.
      time_critical: !!def.time_critical,
      section: def.section || null,
    };
    this.state.repair_material_units_issued = Number(this.state.repair_material_units_issued || 0) + instance.material_units;
    // FAULT REWARDS v2 (2026-09-29): the fixed reward from the table, dealt now
    // so the card can say REPAIR REWARD, paid only by the completion.
    instance.reward = rewards.assign(this, target, instance);
    sector.faults.push(instance);

    if (def.injures_workforce > 0) {
      this.injure(target, def.injures_workforce);
    }

    this.ticker('fault', `${target} fault detected: ${def.code}`);
    this.log.write('fault_fired', {
      sector: target,
      fault: def.code,
      round: this.state.round,
      severity: def.severity,
      cross_sector: crossSector,
      injures: def.injures_workforce || 0,
      source,
    });
    this.sting(def.severity >= 3 ? 'critical' : 'fault_alert');
    this.touch();
    return { ok: true, fault: instance, sector: target };
  }

  /** The Systems Lead opened this card — time-to-first-action starts here. */
  openFault(sectorCode, faultCode) {
    const fault = this.findFault(sectorCode, faultCode);
    // A phantom alert opened by the same intent: noted for the debrief, nothing else.
    if (!fault) return this.falseAlertOpened(sectorCode, faultCode);
    if (!fault.opened_at) {
      fault.opened_at = new Date().toISOString();
      if (!fault.first_action_at) fault.first_action_at = fault.opened_at;
      this.ticker('open', `${sectorCode} opened ${faultCode}`, { scope: 'admin' });
      this.log.write('fault_opened', { sector: sectorCode, fault: faultCode });
      this.touch();
    }
    return true;
  }

  /**
   * Injured workers leave the sector and appear in MED's injured pile — the
   * server does this so the facilitator never has to remember (contract §4).
   */
  injure(sectorCode, count) {
    const sector = this.sectorOf(sectorCode);
    if (!sector) return 0;
    // Whole people, never fewer than none: a negative count used to "un-injure" into negative injured (ECO-08).
    const moved = Math.max(0, Math.min(Math.floor(Number(count)) || 0, sector.workforce.active));
    sector.workforce.active -= moved;
    sector.workforce.injured += moved;
    this.log.write('injury', { sector: sectorCode, count: moved });
    if (moved > 0) this.reconcileCommitments(sectorCode);
    if (moved > 0) this.ticker('injury', `${sectorCode}: ${moved} worker${moved > 1 ? 's' : ''} injured`);
    this.touch();
    return moved;
  }

  /**
   * Claim `count` free workers for `purpose`. Refuses rather than
   * over-committing, and never silently takes fewer than asked: an action
   * either has its crew or it does not start.
   */
  commitWorkers(sectorCode, purpose, count) {
    const sector = this.state.sectors[sectorCode];
    if (!sector) return { ok: false, reason: 'unknown_sector' };
    const n = Number(count) || 0;
    if (!purpose || n <= 0) return { ok: false, reason: 'invalid_commitment' };
    const available = this.availableWorkers(sector);
    if (n > available) return { ok: false, reason: 'insufficient_crew', available, need: n };
    const c = sector.workforce.committed;
    c[purpose] = (Number(c[purpose]) || 0) + n;
    this.log.write('workers_committed', { sector: sectorCode, purpose, count: n, committed: { ...c }, available_after: this.availableWorkers(sector) });
    this.touch();
    return { ok: true, committed: n, available_after: this.availableWorkers(sector) };
  }

  /** Give a purpose's workers back. Returns how many came back. */
  releaseWorkers(sectorCode, purpose) {
    const sector = this.state.sectors[sectorCode];
    if (!sector) return 0;
    const c = sector.workforce.committed;
    const n = Number(c[purpose]) || 0;
    if (!n) return 0;
    delete c[purpose];
    this.log.write('workers_released', { sector: sectorCode, purpose, count: n, available_after: this.availableWorkers(sector) });
    this.touch();
    return n;
  }

  /**
   * A commitment cannot outlive the workers holding it. If injuries or a
   * facilitator's hand shrink the active pool below what is committed, the
   * shortfall is released — largest claim first — and said out loud. The
   * action that owned those workers is told by its own reducer; this only
   * keeps the count honest.
   */
  reconcileCommitments(sectorCode) {
    const sector = this.state.sectors[sectorCode];
    if (!sector) return 0;
    const c = sector.workforce.committed || {};
    let over = this.committedWorkers(sector) - sector.workforce.active;
    if (over <= 0) return 0;
    let freed = 0;
    for (const purpose of Object.keys(c).sort((a, b) => (Number(c[b]) || 0) - (Number(c[a]) || 0))) {
      if (over <= 0) break;
      const take = Math.min(over, Number(c[purpose]) || 0);
      c[purpose] -= take;
      if (c[purpose] <= 0) delete c[purpose];
      over -= take;
      freed += take;
    }
    if (freed > 0) {
      this.log.write('workers_commitment_trimmed', { sector: sectorCode, released: freed, committed: { ...c } });
      // An upgrade that has lost its crew cannot finish on its own: it is
      // cancelled by the generator's own rule (the part lost, the rest back)
      // rather than levelling up at the round change with nobody on it (ECO-10).
      const g = this.generatorFor ? this.generatorFor(sectorCode) : null;
      if (g && g.pending && (Number(c.GENERATOR_UPGRADE) || 0) < (Number(g.pending.workers_committed) || 0)) {
        this.cancelGeneratorUpgrade(sectorCode, { by: 'crew_lost' });
      }
      this.touch();
    }
    return freed;
  }

  recover(sectorCode, count) {
    const sector = this.sectorOf(sectorCode);
    if (!sector) return 0;
    const moved = Math.max(0, Math.min(Math.floor(Number(count)) || 0, sector.workforce.injured));
    sector.workforce.injured -= moved;
    sector.workforce.active += moved;
    this.log.write('worker_recovered', { sector: sectorCode, count: moved, by: 'facilitator' });
    if (moved > 0) this.ticker('injury', `${sectorCode}: ${moved} worker${moved > 1 ? 's' : ''} recovered`);
    this.touch();
    return moved;
  }

  /** Workers a sector has claimed for an action that holds them. */
  committedWorkers(sector) {
    const c = (sector.workforce && sector.workforce.committed) || {};
    return Object.values(c).reduce((a, n) => a + (Number(n) || 0), 0);
  }

  /**
   * Workers a brownout keeps off the floor right now: the penalty, less the
   * one PRESERVE_CREW gives back. Zero outside a brownout.
   */
  brownoutHeldWorkers(sector) {
    if (sector.status !== 'BROWNOUT') return 0;
    let held = Number(economy.brownoutEffects(this.cfg, sector.code).worker_penalty ?? 0);
    if (this.preserving(sector.code, 'PRESERVE_CREW')) {
      held -= Number((this.brownoutPreserveConfig() || {}).crew_released ?? 1);
    }
    return Math.max(0, held);
  }

  /**
   * Workers a sector can actually put on anything right now — the one place
   * the engine answers that question, for repairs, upgrades, a restart and
   * every projection alike. Injured workers are already out of `active`;
   * committed ones are in it but spoken for.
   */
  availableWorkers(sector) {
    let n = sector.workforce.active - this.committedWorkers(sector) - this.brownoutHeldWorkers(sector);
    for (const e of this.state.effects) {
      if (e.kind === 'extra_workers' && e.target === sector.code) n += Number(e.delta) || 0;
    }
    return Math.max(0, n);
  }

  /**
   * Workers a sector can hand to another sector: the free ones, and only the
   * real ones. A worker held by an upgrade, a restart or a brownout is not
   * free to leave, and a temporary crew from a card or a city event is a
   * count, not a person who can be moved. With five workers a sector, a
   * transfer that ignored its own commitments would empty the floor under a
   * running action and leave a claim on workers who had gone.
   */
  transferableWorkers(sector) {
    // A "−1 available worker" penalty (a negative extra_workers effect) still
    // binds: lending the floor away must not shed it (audit ECO-11). A
    // positive temporary crew is still never transferable.
    let penalty = 0;
    for (const e of this.state.effects) {
      if (e.kind === 'extra_workers' && e.target === sector.code && Number(e.delta) < 0) penalty += Number(e.delta);
    }
    return Math.max(0, sector.workforce.active - this.committedWorkers(sector) - this.brownoutHeldWorkers(sector) + penalty);
  }

  findFault(sectorCode, faultCode) {
    const sector = this.state.sectors[sectorCode];
    if (!sector) return null;
    return sector.faults.find((f) => f.code === faultCode && !f.resolved) || null;
  }

  clearFault(sectorCode, faultCode, reason, { withReward = false } = {}) {
    const fault = this.findFault(sectorCode, faultCode);
    if (!fault) return false;
    fault.resolved = true;
    fault.status = 'CLEARED';
    fault.resolved_at = new Date().toISOString();
    fault.cleared_by_facilitator = true;
    this.ticker('clear', `${sectorCode} ${faultCode} cleared — ${reason || 'facilitator'}`);
    this.log.write('fault_cleared', { sector: sectorCode, fault: faultCode, reason: reason || null });
    // A ghost (no procedure at all) has no other way to finish: the clear IS
    // its completion. Clearing a real fault is a force-resolve, unrewarded by
    // default so troubleshooting never moves the economy.
    const ghost = Array.isArray(fault.valid_codes) && fault.valid_codes.length === 0;
    const via = ghost && this.cfg.reward_on_false_alarm_clear !== false ? 'false_alarm_clear' : 'force';
    fault.reward_result = this.applyFaultReward(sectorCode, fault, { via, by: 'facilitator', force: !ghost && !!withReward });
    // A stabilisation on it ends with it.
    rewards.endEffectsFor(this, fault.id);
    this.touch();
    return true;
  }

  // -- fault rewards v2 (2026-09-29) -------------------------------------------------
  //
  // One fixed reward per fault from lib/fault-rewards.json (lib/rewards.js):
  // dealt to the instance when it fires so the card can say REPAIR REWARD,
  // paid once by the authoritative completion after the materials are gone.
  // Opening a card, assigning crew, a wrong code, a short tray, a refresh,
  // a reconnect: nothing. OPPORTUNITY rewards are single-use tokens the
  // sector spends from its TACTICAL OPPORTUNITIES panel.

  /** What a screen may show before completion, or null when the preview is off. */
  rewardPreview(fault) {
    return rewards.preview(this, fault);
  }

  /** The reward's line, for logs and screens. */
  rewardText(fault) {
    return rewards.previewLine(fault && fault.reward);
  }

  applyFaultReward(sectorCode, fault, opts = {}) {
    return rewards.apply(this, sectorCode, fault, opts);
  }

  /** A table spends one stored token (its own sector only; the facilitator may do it for a table). */
  useOpportunity(sectorCode, token, { fault = null, by = sectorCode } = {}) {
    return rewards.useOpportunity(this, sectorCode, token, { fault, by });
  }

  /** The facilitator's emergency corrections: a token in, a token out. Both logged. */
  grantOpportunity(sectorCode, token, { by = 'facilitator', reason = null } = {}) {
    const entry = rewards.grant(this, sectorCode, String(token || '').toUpperCase(), { by, at: new Date().toISOString() });
    if (!entry) return { ok: false, reason: this.state.sectors[sectorCode] ? 'unknown_token' : 'unknown_sector' };
    this.log.write('opportunity_granted_by_facilitator', { sector: sectorCode, token: entry.token, id: entry.id, reason, round: this.state.round });
    this.touch();
    return { ok: true, token: entry.token, id: entry.id };
  }

  revokeOpportunity(sectorCode, token, { by = 'facilitator', reason = null } = {}) {
    return rewards.revoke(this, sectorCode, token, { by, reason });
  }

  /** The sector's tokens, as a screen sees them. */
  opportunityTokens(sectorCode) {
    const s = this.state.sectors[sectorCode];
    return s ? rewards.tokensView(s) : { tokens: [], counts: {}, used: [] };
  }

  /** Whether the tray holds every binder material for a fault (one part fewer when the kit is armed). A boolean, never the recipe. */
  materialsReady(sectorCode, fault) {
    const sector = this.state.sectors[sectorCode];
    if (!sector || !this.cfg.auto_economy || this.cfg.resolve_requires_resources === false) return true;
    return Object.entries(rewards.effectiveRequirements(fault)).every(([k, v]) => (Number(sector.inventory[k]) || 0) >= v);
  }

  /** The stabilisation multiplier on a fault's decay (1 when untouched). */
  decayMultiplier(fault) {
    return rewards.decayMultiplier(this, fault);
  }

  /** The binder's definition with its fixed reward beside it. */
  faultDefinition(code) {
    const def = this.faultsByCode.get(code);
    if (!def) return null;
    return { ...def, minimum_crew: def.crew_required, materials: { ...def.resources_required }, reward: rewards.tableReward(this, code) };
  }

  activeSectorCodes() {
    return rewards.activeSectors(this);
  }

  accelerateFault(sectorCode, faultCode, decayPerMin) {
    const fault = this.findFault(sectorCode, faultCode);
    if (!fault) return false;
    if (!Number.isFinite(Number(decayPerMin)) || Number(decayPerMin) < 0) return false;
    fault.decay_per_min = Number(decayPerMin);
    this.log.write('accelerate_fault', {
      sector: sectorCode, fault: faultCode, decay_per_min: fault.decay_per_min,
    });
    this.touch();
    return true;
  }

  pauseFault(sectorCode, faultCode, paused) {
    const fault = this.findFault(sectorCode, faultCode);
    if (!fault) return false;
    fault.paused = !!paused;
    this.log.write('pause_fault', { sector: sectorCode, fault: faultCode, paused: fault.paused });
    this.touch();
    return true;
  }

  // -- workforce / inventory --------------------------------------------------

  adjustWorkforce(code, activeDelta = 0, injuredDelta = 0) {
    const s = this.sectorOf(code);
    if (!s) return false;
    if (!Number.isFinite(Number(activeDelta || 0)) || !Number.isFinite(Number(injuredDelta || 0))) return false;
    activeDelta = Math.trunc(Number(activeDelta || 0)); injuredDelta = Math.trunc(Number(injuredDelta || 0));
    s.workforce.active = Math.max(0, s.workforce.active + Number(activeDelta || 0));
    s.workforce.injured = Math.max(0, s.workforce.injured + Number(injuredDelta || 0));
    this.reconcileCommitments(code);
    this.log.write('adjust_workforce', { sector: code, workforce: { ...s.workforce } });
    this.touch();
    return true;
  }

  adjustInventory(code, delta = {}, { reason = 'facilitator' } = {}) {
    const s = this.sectorOf(code);
    if (!s || !delta || typeof delta !== 'object') return false;
    for (const [k, v] of Object.entries(delta)) {
      // The sector's own resources only, by whole finite amounts (ECO-08, SRV-03).
      if (!Object.prototype.hasOwnProperty.call(s.inventory, k)) continue;
      if (!Number.isFinite(Number(v || 0))) continue;
      s.inventory[k] = Math.max(0, s.inventory[k] + Math.trunc(Number(v || 0)));
    }
    this.log.write('adjust_inventory', { sector: code, delta, reason, inventory: { ...s.inventory } });
    this.touch();
    return true;
  }

  /**
   * ADMIN RESOURCE CONTROL (v18). The facilitator sets a sector's REAL tray
   * to exact values: every edited resource together, none below zero, whole
   * numbers only — a blank, a fraction or a word is refused, never coerced.
   * It is a correction of the count and nothing else: no request, no
   * transfer, no Transport stamp, no touch on COM's board, no undoing of
   * upkeep or repair costs already paid. One audit line carries before,
   * after and delta.
   */
  overrideInventory(code, values = {}, { reason = null, by = 'facilitator' } = {}) {
    const s = this.state.sectors[code];
    if (!s) return { ok: false, reason: 'unknown_sector' };
    const next = {};
    for (const [k, v] of Object.entries(values || {})) {
      if (!(k in s.inventory)) return { ok: false, reason: 'unknown_resource', resource: k };
      if (typeof v !== 'number' || !Number.isInteger(v)) return { ok: false, reason: 'invalid_value', resource: k };
      if (v < 0) return { ok: false, reason: 'negative_value', resource: k };
      next[k] = v;
    }
    if (!Object.keys(next).length) return { ok: false, reason: 'nothing_to_change' };
    const before = { ...s.inventory };
    for (const [k, v] of Object.entries(next)) s.inventory[k] = v;   // validated above: all of it lands, or none did
    const after = { ...s.inventory };
    const delta = Object.fromEntries(Object.keys(next).map((k) => [k, after[k] - before[k]]));
    this.log.write('admin_resource_override', { sector: code, before, after, delta, reason, by, round: this.state.round, phase: this.state.phase, run_id: this.state.run_id });
    this.ticker('override', `${code} stock set by hand — ${Object.entries(delta).map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}${v}`).join(', ')}`, { scope: 'admin' });
    this.touch();
    return { ok: true, sector: code, before, after, delta };
  }

  /**
   * A declaration, not a transaction (contract §3). With auto_economy off the
   * physical chits are the source of truth; with it on this is the team's
   * correction of the digital count, and the divergence is still logged.
   */
  setInventory(code, inventory = {}) {
    const s = this.state.sectors[code];
    if (!s) return false;
    for (const [k, v] of Object.entries(inventory)) {
      if (!(k in s.inventory)) continue;
      s.inventory[k] = Math.max(0, Number(v) || 0);
    }
    this.log.write('inventory_declared', { sector: code, inventory: { ...s.inventory } });
    this.touch();
    return true;
  }

  // -- requests, transfers and healing -----------------------------------------
  //
  // Three collections, deliberately distinct (spec v3 §important_semantics):
  //
  //   requests[]  one sector ASKS another for stock. Moves nothing, approves
  //               nothing. The supplier may DECLINE it or FULFIL it.
  //   transfers[] a proposed movement of stock. Any sector may raise one, for
  //               its own stock, either directly or by fulfilling a request.
  //               Nothing moves until TRANSPORT APPROVES it.
  //   healing[]   a sector asks MED to heal one of its injured workers. The
  //               target is always MED and only MED may heal. Transport has
  //               no part in it.
  //
  // Two per-round allowances, counted only on SUCCESS: Transport gets three
  // approvals, Medical gets three heals. A refusal costs nothing. An economy
  // pass hands nothing back; a round change resets both.

  /** Transport's approval allowance, after brownout, DARK and effects. */
  trnCapacity() {
    let cap = Number(this.cfg.trn_approval_limit ?? this.cfg.transport_stamp_limit ?? this.cfg.trn_capacity_per_cycle ?? 3);
    const trn = this.state.sectors.TRN;
    if (trn && trn.status === 'BROWNOUT') {
      const eff = economy.brownoutEffects(this.cfg, 'TRN');
      if (eff.transfer_capacity !== undefined) cap = Number(eff.transfer_capacity);
      if (this.preserving('TRN', 'PRESERVE_LOGISTICS')) {
        cap = Math.max(cap, Number((this.brownoutPreserveConfig() || {}).logistics_capacity ?? 2));
      }
    }
    // A fixed value (GRIDLOCK: 0) is the base, then every bonus and cut adds
    // on top, whatever order they arrived in — and a dark Transport approves
    // nothing, whatever it is owed (audit ECO-12 / EVT-02 / TST-11).
    const fx = this.state.effects.filter((e) => e.kind === 'trn_capacity');
    for (const e of fx) if (e.value !== undefined) cap = Number(e.value);
    for (const e of fx) if (e.delta !== undefined) cap += Number(e.delta);
    if (trn && trn.status === 'DARK') return 0;
    return Math.max(0, cap);
  }

  /** Medical's healing allowance. A dark Medical Bay heals nobody. */
  medCapacity() {
    const med = this.state.sectors.MED;
    if (med && med.status === 'DARK') return 0;
    let cap = Number(this.cfg.med_healing_limit ?? 3);
    // Values first, then deltas, so the order effects arrived in never matters.
    const fx = this.state.effects.filter((e) => e.kind === 'med_capacity');
    for (const e of fx) if (e.value !== undefined) cap = Number(e.value);
    for (const e of fx) if (e.delta !== undefined) cap += Number(e.delta);
    return Math.max(0, cap);
  }

  /** Which counter the transport allowance is measured against. */
  stampBasis() {
    return this.cfg.transfer_limit_basis === 'cycle' ? 'cycle' : 'round';
  }

  /** Transport approvals spent in the current period. */
  stampsUsed() {
    return this.stampBasis() === 'cycle'
      ? Number(this.state.cycle.stamped || 0)
      : Number(this.state.trn_approvals_used_this_round || 0);
  }

  /** Heals Medical has spent this round. */
  medHealsUsed() {
    return Number(this.state.med_heals_used_this_round || 0);
  }

  /** Older name for the active transport counter. */
  transfersStampedThisCycle() {
    return this.stampsUsed();
  }

  /**
   * Zero an allowance. 'round' at a round change, 'cycle' at a cycle boundary,
   * 'all' for the facilitator's manual reset. A cycle boundary must never
   * clear a round counter — that is the whole point of the round basis.
   */
  resetStamps(which = 'round', { by = 'system' } = {}) {
    if (which === 'round' || which === 'all') this.state.trn_approvals_used_this_round = 0;
    if (which === 'cycle' || which === 'all') this.state.cycle.stamped = 0;
    this.log.write('trn_approval_counter_reset', { which, by, basis: this.stampBasis() });
    this.touch();
    return { ok: true, which, used: this.stampsUsed(), capacity: this.trnCapacity() };
  }

  resetHeals({ by = 'system' } = {}) {
    this.state.med_heals_used_this_round = 0;
    this.log.write('med_healing_counter_reset', { by });
    this.touch();
    return { ok: true, used: 0, capacity: this.medCapacity() };
  }

  /** What a sector can actually hand over right now. */
  supplierAvailable(t) {
    const from = this.state.sectors[t.from];
    if (!from) return 0;
    return t.resource === 'workers'
      ? this.transferableWorkers(from)
      : Number(from.inventory[t.resource]) || 0;
  }

  static get OPEN_REQUEST() { return ['REQUESTED']; }
  static get OPEN_TRANSFER() { return ['PENDING_TRN_APPROVAL', 'APPROVED']; }
  static get OPEN_HEALING() { return ['WAITING_FOR_MED']; }

  findRequest(id) { return this.state.requests.find((r) => r.id === id) || null; }
  findTransfer(id) { return this.state.transfers.find((t) => t.id === id) || null; }
  findHealing(id) { return this.state.healing.find((h) => h.id === id) || null; }

  /** Shared validation: two different sectors, a real amount, a real resource. */
  checkPair(from, to, resource, amount) {
    const a = this.sectorOf(from);
    const b = this.sectorOf(to);
    if (!a || !b) return { ok: false, reason: 'bad_request' };
    if (from === to) return { ok: false, reason: 'same_sector' };
    // A whole, sane amount — "1e309" used to arrive as Infinity (audit SRV-03).
    if (!(Number.isSafeInteger(Number(amount)) && Number(amount) > 0 && Number(amount) <= 99)) return { ok: false, reason: 'invalid_amount' };
    // One of the sector's own resources, never an inherited key such as toString (SRV-03).
    if (resource !== 'workers' && !(typeof resource === 'string' && Object.prototype.hasOwnProperty.call(a.inventory, resource))) return { ok: false, reason: 'bad_request' };
    return { ok: true };
  }

  /**
   * Keep a paperwork list to 60 entries by dropping the oldest CLOSED ones.
   * Truncating the list blindly used to delete another table's open request
   * once one table had filed sixty (audit 2026-10-13, SRV-02).
   */
  trimPaperwork(list, open, max = 60) {
    if (list.length <= max) return;
    for (let i = list.length - 1; i >= 0 && list.length > max; i -= 1) {
      if (!open.includes(list[i].status)) list.splice(i, 1);
    }
  }

  // -- resource requests --------------------------------------------------------

  /**
   * A REQUEST: one sector asks another for stock. It moves nothing, it spends
   * no allowance, and it approves nothing. `from` is the supplier being asked,
   * `to` is the sector that wants the goods.
   */
  requestTransfer({ from, to, resource, amount, note = '', by = 'sector' }) {
    const supplier = String(from || '').toUpperCase();
    const requester = String(to || '').toUpperCase();
    const qty = Math.floor(Number(amount) || 0);
    const valid = this.checkPair(supplier, requester, resource, Number(amount));
    if (!valid.ok) return valid;
    // The same ask twice while the first is still open is a double press, not a
    // second request (audit SRV-02); a table with sixty open asks is told so.
    const dup = this.state.requests.find((r) => r.status === 'REQUESTED' && r.supplier === supplier
      && r.requester === requester && r.resource === resource && r.amount === qty);
    if (dup) return { ok: false, reason: 'duplicate_request', request: dup.id };
    if (this.state.requests.filter((r) => GameState.OPEN_REQUEST.includes(r.status) && r.requester === requester).length >= 20) {
      return { ok: false, reason: 'too_many_open_requests' };
    }

    const now = new Date().toISOString();
    const request = {
      id: this.id('R'),
      // supplier/requester are the meaningful names; from/to are kept so every
      // existing screen and log reader keeps working.
      from: supplier, to: requester, supplier, requester,
      resource, amount: qty, note: String(note || '').slice(0, 120),
      status: 'REQUESTED', requested_at: now, updated_at: now, requested_by: by,
      round_created: this.state.round,
      // Game time it was raised: an explicit timeout, when a scenario sets one, counts from here.
      timeout_from_game_s: this.state.game_clock_s,
      declined_at: null, declined_by: null, cancelled_at: null, expired_at: null,
      transfer_id: null, fulfilled_at: null, accepted_by: null,
    };
    this.state.requests.unshift(request);
    this.trimPaperwork(this.state.requests, GameState.OPEN_REQUEST);
    this.ticker('transfer', `Request ${requester} ← ${supplier}: ${qty} ${resource}`, { scope: 'admin' });
    this.log.write('request_created', {
      id: request.id, supplier, requester, resource, amount: qty, by, round_created: request.round_created,
    });
    this.touch();
    return { ok: true, request, transfer: request };
  }

  /** The supplier says no. Supplier only. Moves nothing, costs nothing. */
  declineRequest(id, { by = 'facilitator', reason = null } = {}) {
    const r = this.findRequest(id);
    if (!r) return { ok: false, reason: 'unknown_request' };
    if (r.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    if (r.status !== 'REQUESTED') return { ok: false, reason: 'request_closed', status: r.status };
    const override = by === 'facilitator';
    if (!override && by !== r.supplier) return { ok: false, reason: 'not_supplier', supplier: r.supplier };

    r.status = 'DECLINED_BY_SUPPLIER';
    r.declined_at = new Date().toISOString();
    r.updated_at = r.declined_at;
    r.declined_by = by;
    this.ticker('transfer', `${r.supplier} declined ${r.requester}: ${r.amount} ${r.resource}`, { scope: 'admin' });
    this.log.write('request_declined', {
      id, supplier: r.supplier, requester: r.requester, resource: r.resource, amount: r.amount,
      by, reason: reason || null, facilitator_override: override,
    });
    this.touch();
    return { ok: true, request: r };
  }

  /**
   * The supplier says yes, which CREATES A TRANSFER — supplier consent, not
   * approval. The goods still do not move until Transport approves.
   */
  fulfillRequest(id, { by = 'facilitator' } = {}) {
    const r = this.findRequest(id);
    if (!r) return { ok: false, reason: 'unknown_request' };
    if (r.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    // v20: a second ACCEPT — a double click, a retried message, a reconnect —
    // hands back the transfer this request already made. One acceptance, one
    // transfer, however many times the button is pressed.
    if (r.status === 'TRANSFER_CREATED' && r.transfer_id) {
      const already = this.findTransfer(r.transfer_id);
      if (already) return { ok: true, request: r, transfer: already, duplicate: true };
    }
    if (r.status !== 'REQUESTED') return { ok: false, reason: 'request_closed', status: r.status };
    const override = by === 'facilitator';
    if (!override && by !== r.supplier) return { ok: false, reason: 'not_supplier', supplier: r.supplier };

    if (this.cfg.enforce_supplier_stock !== false) {
      const have = this.supplierAvailable({ from: r.supplier, resource: r.resource });
      if (have < r.amount) {
        this.log.write('request_fulfil_refused', {
          id, supplier: r.supplier, requester: r.requester, resource: r.resource,
          amount: r.amount, reason: 'insufficient_stock', have, by,
        });
        return { ok: false, reason: 'insufficient_stock_accept', have, need: r.amount, resource: r.resource };
      }
    }

    const made = this.createTransfer({
      from: r.supplier, to: r.requester, resource: r.resource, amount: r.amount,
      by, request_id: r.id, silent: true,
    });
    if (!made.ok) return made;

    r.status = 'TRANSFER_CREATED';
    r.transfer_id = made.transfer.id;
    r.fulfilled_at = new Date().toISOString();
    r.updated_at = r.fulfilled_at;
    r.accepted_by = by;
    this.ticker('transfer', `${r.supplier} fulfilled ${r.requester}: ${r.amount} ${r.resource} — awaiting TRN`, { scope: 'admin' });
    this.log.write('request_fulfilled', {
      id, transfer_id: made.transfer.id, supplier: r.supplier, requester: r.requester,
      resource: r.resource, amount: r.amount, by, facilitator_override: override,
    });
    this.touch();
    return { ok: true, request: r, transfer: made.transfer };
  }

  /** Withdraw an ask, while it is still unanswered. */
  cancelRequest(id, { by = 'facilitator' } = {}) {
    const r = this.findRequest(id);
    if (!r) return { ok: false, reason: 'unknown_request' };
    if (r.status !== 'REQUESTED') return { ok: false, reason: 'request_closed', status: r.status };
    if (by !== 'facilitator' && by !== r.requester && by !== r.supplier) {
      return { ok: false, reason: 'not_party' };
    }
    r.status = 'CANCELLED';
    r.cancelled_at = new Date().toISOString();
    r.updated_at = r.cancelled_at;
    this.log.write('request_cancelled', { id, supplier: r.supplier, requester: r.requester, by });
    this.touch();
    return { ok: true, request: r };
  }

  // -- resource transfers -------------------------------------------------------

  /**
   * A TRANSFER: a proposed movement of the creator's own stock. Any sector may
   * raise one, directly or by fulfilling a request. Creating it moves nothing
   * and spends no allowance; it lands in Transport's approval queue.
   */
  createTransfer({ from, to, resource, amount, by = 'facilitator', request_id = null, silent = false }) {
    const supplier = String(from || '').toUpperCase();
    const receiver = String(to || '').toUpperCase();
    const qty = Math.floor(Number(amount) || 0);
    const valid = this.checkPair(supplier, receiver, resource, qty);
    if (!valid.ok) return valid;
    // A sector may only move its OWN stock; the facilitator may move anyone's.
    if (by !== 'facilitator' && by !== supplier) return { ok: false, reason: 'not_supplier', supplier };

    const now = new Date().toISOString();
    const transfer = {
      id: this.id('T'),
      from: supplier, to: receiver, resource, amount: qty,
      status: 'PENDING_TRN_APPROVAL',
      created_by: by, requested_by: by,
      requested_at: now, created_at: now, updated_at: now,
      round_created: this.state.round,
      // Game time it was raised: an explicit timeout, when a scenario sets one, counts from here.
      timeout_from_game_s: this.state.game_clock_s,
      request_id,
      approved_at: null, approved_by: null, stamped_at: null, stamped_by: null,
      round_approved: null, round_stamped: null, delivered_at: null,
      declined_at: null, declined_by: null, cancelled_at: null, expired_at: null,
      chit_confirmed: false, chit_confirmed_at: null, facilitator_override: false,
      moved: null,
    };
    this.state.transfers.unshift(transfer);
    this.trimPaperwork(this.state.transfers, GameState.OPEN_TRANSFER);
    if (!silent) {
      this.ticker('transfer', `Transfer raised ${supplier} → ${receiver}: ${qty} ${resource} — awaiting TRN`, { scope: 'admin' });
    }
    this.log.write('transfer_created', {
      id: transfer.id, from: supplier, to: receiver, resource, amount: qty, by,
      request_id, round_created: transfer.round_created,
    });
    this.touch();
    return { ok: true, transfer };
  }

  /**
   * Transport records that the PHYSICAL Transfer Chit is in its hand, signed by
   * both Liaisons. The paper is still the real instrument; this only says
   * Transport has seen it, and it is what unlocks approval.
   */
  confirmChit(id, confirmed = true, { by = 'TRN' } = {}) {
    const t = this.findTransfer(id);
    if (!t) return { ok: false, reason: 'unknown_transfer' };
    if (!GameState.OPEN_TRANSFER.includes(t.status)) return { ok: false, reason: 'transfer_closed', status: t.status };
    t.chit_confirmed = !!confirmed;
    t.chit_confirmed_at = t.chit_confirmed ? new Date().toISOString() : null;
    t.updated_at = new Date().toISOString();
    this.log.write('transfer_chit', {
      id, from: t.from, to: t.to, resource: t.resource, amount: t.amount,
      confirmed: t.chit_confirmed, by,
    });
    this.touch();
    return { ok: true, transfer: t };
  }

  /**
   * TRANSPORT APPROVAL — the only step that moves stock, gated in this order:
   * Transport itself, the round allowance, the physical chit, then live
   * supplier stock, re-checked here because it may have drained since the
   * transfer was raised. A refusal moves nothing and spends no allowance.
   *
   * `force` is the facilitator's override. It lifts the allowance and the
   * chit, because those are rules; it never invents stock, because that is the
   * world. Every override is flagged in the log.
   */
  approveTransfer(id, { by = 'TRN', force = false, bypassCapacity = false, dryRunCapacity = false } = {}) {
    const t = this.findTransfer(id);
    if (!t) return { ok: false, reason: 'unknown_transfer' };
    if (t.approved_at) return { ok: false, reason: 'already_stamped' };
    if (t.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    if (['DELIVERED', 'CANCELLED', 'DECLINED_BY_TRN'].includes(t.status)) {
      return { ok: false, reason: 'transfer_closed', status: t.status };
    }

    const refuse = (reason, extra = {}) => {
      this.log.write('transfer_refused', {
        id, from: t.from, to: t.to, resource: t.resource, amount: t.amount, reason, by, ...extra,
      });
      return { ok: false, reason, ...extra };
    };

    // Approval belongs to Transport alone. The facilitator overrides by force.
    if (!force && by !== 'TRN') return refuse('approval_trn_only', { actor: by });

    const cap = this.trnCapacity();
    const used = this.stampsUsed();
    const basis = this.stampBasis();
    if (!force && !bypassCapacity && !dryRunCapacity && used >= cap) return refuse('capacity', { capacity: cap, used, basis });

    if (!force && this.cfg.require_physical_transfer_chit !== false && !t.chit_confirmed) {
      return refuse('chit_required');
    }


    const auto = !!this.cfg.auto_economy;
    const partialOk = this.cfg.insufficient_stock_behavior === 'legacy_partial_if_supported';
    const enforce = this.cfg.enforce_supplier_stock !== false;
    const available = this.supplierAvailable(t);
    if (auto && enforce && !partialOk && available < t.amount) {
      return refuse('insufficient_stock_stamp', { have: available, need: t.amount, resource: t.resource });
    }

    // The valve asks the question without answering it: everything that could
    // refuse this approval has now been checked, and nothing has moved yet.
    if (dryRunCapacity) return { ok: true, dry_run: true };

    const from = this.state.sectors[t.from];
    const to = this.state.sectors[t.to];
    const now = new Date().toISOString();
    let moved = t.amount;

    // Both sides move together: the checks above guarantee the supplier can
    // cover it, so neither balance is ever left half-applied.
    if (auto) {
      moved = partialOk ? Math.min(t.amount, available) : t.amount;
      if (t.resource === 'workers') {
        // People are never invented: even with supplier checks switched off,
        // a table cannot send more workers than it has (audit ECO-17).
        moved = Math.max(0, Math.min(moved, Number(from.workforce.active) || 0));
        from.workforce.active -= moved;
        to.workforce.active += moved;
        // A worker sent back settles the loan it came from before it counts as
        // a new one, so a returned loan leaves both tables at zero instead of
        // "LOANED OUT 2 · BORROWED 2" on each (audit 2026-10-13, ECO-04).
        const back = Math.min(moved, Number(from.workforce.borrowed) || 0);
        from.workforce.borrowed -= back;
        from.workforce.loaned += moved - back;
        const settled = Math.min(back, Number(to.workforce.loaned) || 0);
        to.workforce.loaned -= settled;
        to.workforce.borrowed += moved - settled;
      } else {
        from.inventory[t.resource] = (from.inventory[t.resource] || 0) - moved;
        to.inventory[t.resource] = (to.inventory[t.resource] || 0) + moved;
      }
    }

    t.status = 'APPROVED';
    t.approved_at = now;
    t.approved_by = force && by !== 'TRN' ? by : 'TRN';
    t.stamped_at = now;                       // the older field name, kept for the debrief
    t.stamped_by = by;
    t.round_approved = this.state.round;
    t.round_stamped = this.state.round;
    t.updated_at = now;
    t.moved = moved;
    if (force) t.facilitator_override = true;
    // Both counters advance; `stampsUsed()` reads whichever basis is in force.
    this.state.trn_approvals_used_this_round = Number(this.state.trn_approvals_used_this_round || 0) + 1;
    this.state.cycle.stamped = Number(this.state.cycle.stamped || 0) + 1;
    if (this.cfg.deliver_on_stamp !== false) { t.status = 'DELIVERED'; t.delivered_at = now; }

    const line = `TRN approved ${t.from} → ${t.to}: ${moved} ${t.resource}`;
    this.ticker('transfer', line, this.cfg.show_completed_transfer_on_wall === false ? { scope: 'admin' } : {});
    this.log.write('transfer_approved', {
      id, from: t.from, to: t.to, resource: t.resource, amount: t.amount, moved, by,
      capacity: cap, used_after: this.stampsUsed(), basis,
      chit_confirmed: !!t.chit_confirmed, facilitator_override: !!force,
      request_id: t.request_id, delivered: !!t.delivered_at,
    });
    if (force) {
      this.log.write('facilitator_force_transfer', {
        id, from: t.from, to: t.to, resource: t.resource, amount: moved, by,
      });
    }
    this.sting('chime');
    this.touch();
    return { ok: true, transfer: t };
  }

  /** Transport refuses to carry it. Moves nothing, costs no allowance. */
  declineTransfer(id, { by = 'TRN', reason = null } = {}) {
    const t = this.findTransfer(id);
    if (!t) return { ok: false, reason: 'unknown_transfer' };
    if (t.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    if (!GameState.OPEN_TRANSFER.includes(t.status)) return { ok: false, reason: 'transfer_closed', status: t.status };
    const override = by === 'facilitator';
    if (!override && by !== 'TRN') return { ok: false, reason: 'approval_trn_only', actor: by };

    t.status = 'DECLINED_BY_TRN';
    t.declined_at = new Date().toISOString();
    t.updated_at = t.declined_at;
    t.declined_by = by;
    this.ticker('transfer', `TRN declined ${t.from} → ${t.to}: ${t.amount} ${t.resource}`, { scope: 'admin' });
    this.log.write('transfer_declined', {
      id, from: t.from, to: t.to, resource: t.resource, amount: t.amount, by,
      reason: reason || null, facilitator_override: override,
    });
    this.touch();
    return { ok: true, transfer: t };
  }

  /**
   * Move an item along by hand. Fulfilment, approval and decline have their own
   * rules, so this only routes to them. Accepts a request id or a transfer id.
   */
  updateTransfer(id, status, { by = 'facilitator' } = {}) {
    const req = this.findRequest(id);
    const t = this.findTransfer(id) || req;
    if (!t) return { ok: false, reason: 'unknown_transfer' };
    if (status === 'AGREED' || status === 'ACCEPTED' || status === 'FULFILLED') {
      return req ? this.fulfillRequest(id, { by }) : { ok: false, reason: 'not_a_request' };
    }
    if (status === 'DECLINED') {
      return req ? this.declineRequest(id, { by }) : this.declineTransfer(id, { by });
    }
    if (status === 'STAMPED' || status === 'APPROVED') return this.approveTransfer(id, { by });
    if (status === 'CANCELLED' && req) return this.cancelRequest(id, { by });

    if (['DELIVERED', 'CANCELLED', 'DECLINED_BY_TRN'].includes(t.status)) return { ok: false, reason: 'transfer_closed' };
    if (t.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    const now = new Date().toISOString();

    switch (status) {
      case 'WAITING_TRN': t.waiting_at = t.waiting_at || now; break;
      case 'DELIVERED': {
        if (!t.approved_at) return { ok: false, reason: 'not_stamped' };
        t.status = 'DELIVERED'; t.delivered_at = now;
        this.ticker('transfer', `Delivered ${t.from} → ${t.to}: ${t.amount} ${t.resource}`);
        break;
      }
      case 'CANCELLED':
        // Once Transport holds it, a table can no longer walk it back — the
        // supplier included: only the facilitator cancels a transfer waiting
        // for TRN (audit TST-12; the comment said so and the code let the supplier do it).
        if (by !== 'facilitator' && (by !== t.from || t.status === 'PENDING_TRN_APPROVAL')) return { ok: false, reason: 'cancel_locked', status: t.status };
        t.status = 'CANCELLED'; t.cancelled_at = now;
        this.ticker('transfer', `Transfer ${t.from} → ${t.to} cancelled`, { scope: 'admin' });
        break;
      default:
        return { ok: false, reason: 'bad_status' };
    }
    t.updated_at = now;
    this.log.write('transfer_' + status.toLowerCase(), { id, from: t.from, to: t.to, resource: t.resource, amount: t.amount, by });
    this.touch();
    return { ok: true, transfer: t };
  }

  /** Older name for Transport's approval, kept for existing callers. */
  stampTransfer(id, opts = {}) {
    return this.approveTransfer(id, opts);
  }

  /** Older name for the supplier's yes, which now creates a transfer. */
  acceptTransfer(id, opts = {}) {
    return this.fulfillRequest(id, opts);
  }

  // -- healing ------------------------------------------------------------------

  /**
   * Injured workers in this game are a COUNT, not individuals (workforce
   * {active, injured, …}). A healing request therefore claims one injured slot
   * in its sector: it carries a label for the room to say out loud, and it is
   * valid while the sector still has more injured workers than there are live
   * requests ahead of it.
   */
  liveHealingFor(sectorCode) {
    return this.state.healing.filter((h) => h.sector === sectorCode && h.status === 'WAITING_FOR_MED');
  }

  /** Injured workers in this sector not already claimed by a live request. */
  unclaimedInjured(sectorCode) {
    const s = this.state.sectors[sectorCode];
    if (!s) return 0;
    return Math.max(0, (Number(s.workforce.injured) || 0) - this.liveHealingFor(sectorCode).length);
  }

  /**
   * Any sector may ask MED to heal one of its injured workers. The target is
   * always MED — there is no sector to choose — and creating it spends no
   * healing capacity.
   */
  /** Live healing requests beyond the injured workers left are closed, newest first — the round's recovery got there first. */
  closeOrphanHealing(code) {
    const s = this.sectorOf(code);
    if (!s) return 0;
    const live = this.liveHealingFor(code);
    let extra = live.length - (Number(s.workforce.injured) || 0);
    let n = 0;
    const now = new Date().toISOString();
    for (const h of live) {
      if (extra <= 0) break;
      h.status = 'EXPIRED'; h.expired_at = now; h.updated_at = now; h.expire_reason = 'recovered';
      this.log.write('heal_expired', { id: h.id, sector: code, worker_id: h.worker_id, reason: 'recovered' });
      extra -= 1; n += 1;
    }
    if (n) this.touch();
    return n;
  }

  requestHealing(sectorCode, { by = 'facilitator', worker_label: label = null } = {}) {
    const code = String(sectorCode || by || '').toUpperCase();
    const s = this.state.sectors[code];
    if (!s) return { ok: false, reason: 'unknown_sector' };
    if (by !== 'facilitator' && by !== code) return { ok: false, reason: 'not_own_sector' };
    if (this.unclaimedInjured(code) <= 0) {
      return { ok: false, reason: 'worker_not_injured', injured: Number(s.workforce.injured) || 0 };
    }

    const n = this.liveHealingFor(code).length + 1;
    // A worker id is never reused within a run (audit ECO-15): the label counts
    // the live requests, the id counts every request this sector has filed.
    if (!this.state.heal_seq || typeof this.state.heal_seq !== 'object') this.state.heal_seq = {};
    this.state.heal_seq[code] = (Number(this.state.heal_seq[code]) || 0) + 1;
    const now = new Date().toISOString();
    const request = {
      id: this.id('H'),
      sector: code, requesting_sector: code,
      target_sector: 'MED',                 // always MED; there is no choice to make
      worker_id: `${code}-W${this.state.heal_seq[code]}`,
      worker_label: label || `${code} WORKER ${n}`,
      status: 'WAITING_FOR_MED',
      requested_at: now, updated_at: now, requested_by: by,
      round_created: this.state.round,
      // Game time it was raised: an explicit timeout, when a scenario sets one, counts from here.
      timeout_from_game_s: this.state.game_clock_s,
      healed_at: null, healed_by: null, round_healed: null,
      declined_at: null, declined_by: null, cancelled_at: null, expired_at: null,
      facilitator_override: false,
    };
    this.state.healing.unshift(request);
    this.trimPaperwork(this.state.healing, GameState.OPEN_HEALING);
    this.ticker('injury', `${code} requested healing: ${request.worker_label}`, { scope: 'admin' });
    this.log.write('heal_requested', {
      id: request.id, sector: code, target: 'MED', worker_id: request.worker_id,
      worker_label: request.worker_label, by, round_created: request.round_created,
    });
    this.touch();
    return { ok: true, healing: request };
  }

  /**
   * MED HEALS. Only Medical Bay, only with capacity left, and only if the
   * worker is still injured — a facilitator or the round's recovery may have healed them
   * already. A refusal spends nothing. Transport plays no part in this.
   */
  healWorker(id, { by = 'MED', force = false } = {}) {
    const h = this.findHealing(id);
    if (!h) return { ok: false, reason: 'unknown_healing' };
    if (h.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    if (h.status !== 'WAITING_FOR_MED') return { ok: false, reason: 'healing_closed', status: h.status };

    const refuse = (reason, extra = {}) => {
      this.log.write('heal_refused', {
        id, sector: h.sector, worker_id: h.worker_id, reason, by, ...extra,
      });
      return { ok: false, reason, ...extra };
    };

    // Healing belongs to Medical alone. The facilitator overrides by force.
    if (!force && by !== 'MED') return refuse('heal_med_only', { actor: by });

    const cap = this.medCapacity();
    const used = this.medHealsUsed();
    if (!force && used >= cap) return refuse('med_capacity', { capacity: cap, used });

    const sector = this.state.sectors[h.sector];
    if (!sector || (Number(sector.workforce.injured) || 0) <= 0) {
      return refuse('worker_not_injured', { injured: sector ? Number(sector.workforce.injured) || 0 : 0 });
    }

    sector.workforce.injured -= 1;
    sector.workforce.active += 1;
    const now = new Date().toISOString();
    h.status = 'HEALED';
    h.healed_at = now;
    h.updated_at = now;
    h.healed_by = force && by !== 'MED' ? by : 'MED';
    h.round_healed = this.state.round;
    if (force) h.facilitator_override = true;
    this.state.med_heals_used_this_round = Number(this.state.med_heals_used_this_round || 0) + 1;

    this.ticker('injury', `MED healed ${h.worker_label}`,
      this.cfg.show_completed_transfer_on_wall === false ? { scope: 'admin' } : {});
    this.log.write('worker_healed', {
      id, sector: h.sector, worker_id: h.worker_id, worker_label: h.worker_label,
      by, healed_by: h.healed_by, capacity: cap, used_after: this.medHealsUsed(),
      facilitator_override: !!force,
    });
    if (force) this.log.write('facilitator_force_heal', { id, sector: h.sector, worker_id: h.worker_id, by });
    this.sting('chime');
    this.touch();
    return { ok: true, healing: h, sector: h.sector };
  }

  /** MED refuses. Costs no capacity, heals nobody. */
  declineHealing(id, { by = 'MED', reason = null } = {}) {
    const h = this.findHealing(id);
    if (!h) return { ok: false, reason: 'unknown_healing' };
    if (h.status === 'EXPIRED') return { ok: false, reason: 'expired' };
    if (h.status !== 'WAITING_FOR_MED') return { ok: false, reason: 'healing_closed', status: h.status };
    const override = by === 'facilitator';
    if (!override && by !== 'MED') return { ok: false, reason: 'heal_med_only', actor: by };

    h.status = 'DECLINED_BY_MED';
    h.declined_at = new Date().toISOString();
    h.updated_at = h.declined_at;
    h.declined_by = by;
    this.ticker('injury', `MED declined healing for ${h.worker_label}`, { scope: 'admin' });
    this.log.write('heal_declined', {
      id, sector: h.sector, worker_id: h.worker_id, by, reason: reason || null,
      facilitator_override: override,
    });
    this.touch();
    return { ok: true, healing: h };
  }

  /** The asking sector withdraws. */
  cancelHealing(id, { by = 'facilitator' } = {}) {
    const h = this.findHealing(id);
    if (!h) return { ok: false, reason: 'unknown_healing' };
    if (h.status !== 'WAITING_FOR_MED') return { ok: false, reason: 'healing_closed', status: h.status };
    if (by !== 'facilitator' && by !== h.sector) return { ok: false, reason: 'not_own_sector' };
    h.status = 'CANCELLED';
    h.cancelled_at = new Date().toISOString();
    h.updated_at = h.cancelled_at;
    this.log.write('heal_cancelled', { id, sector: h.sector, worker_id: h.worker_id, by });
    this.touch();
    return { ok: true, healing: h };
  }

  // -- COM: the city broadcast ---------------------------------------------------
  //
  // The big screen's resource board is a PUBLIC INFORMATION LAYER that COM
  // maintains by hand. It is never read from inventory and never written to
  // it: a row says what COM last reported, stamped with the ROUND it was
  // reported in, and it stays that way — through production, transfers, AGR
  // cards and round changes — until COM reports again. Stale information is
  // the point of the exercise, so freshness is derived from round numbers
  // alone; players never see a clock time on it.

  /**
   * The number in a period stamp. Since continuous gameflow a stamp is an
   * OPERATING CYCLE (C3 → 3); a round id (R2 → 2) still reads, because a log
   * or a snapshot from before the change carries one.
   */
  roundNumber(id = this.periodKey()) {
    const m = /^([RC])(\d+)$/.exec(String(id || ''));
    if (m) return Number(m[2]);
    const i = this.rounds.rounds.findIndex((r) => r.id === id);
    return i < 0 ? 0 : i;
  }

  /** CURRENT / STALE / OUTDATED by cycle distance, NOT UPDATED when never set. */
  broadcastFreshness(round) {
    if (round === null || round === undefined) return 'NOT UPDATED';
    const age = this.roundNumber() - this.roundNumber(round);
    if (age <= 0) return 'CURRENT';
    if (age === 1) return 'STALE';
    return 'OUTDATED';
  }

  static get BROADCAST_KEYS() { return ['power', 'water', 'med', 'parts']; }

  /** How long a sector stays lit when COMM points at it. */
  static get FOCUS_SECONDS() { return 8; }

  emptyBroadcast() {
    const rows = {};
    for (const code of Object.keys(this.state ? this.state.sectors : {})) {
      rows[code] = { power: null, water: null, med: null, parts: null, round: null, report_round: null };
    }
    return { rows, announcement: { headline: '', message: '', round: null, correction_for: null } };
  }

  /**
   * COM reports a sector's stock. Only COM, or the facilitator overriding COM.
   * Touches the displayed row and nothing else in the world.
   */
  setBroadcastRow(sectorCode, values = {}, { by = 'COM' } = {}) {
    const code = String(sectorCode || '').toUpperCase();
    const override = by === 'facilitator';
    if (!override && by !== 'COM') return { ok: false, reason: 'com_edit_forbidden', actor: by };
    const row = this.state.broadcast.rows[code];
    if (!row) return { ok: false, reason: 'unknown_sector' };

    const previous = { ...row };
    for (const k of GameState.BROADCAST_KEYS) {
      if (values[k] === undefined || values[k] === null || values[k] === '') continue;
      const n = Number(values[k]);
      if (!Number.isFinite(n)) return { ok: false, reason: 'invalid_amount', field: k };
      row[k] = Math.max(0, Math.floor(n));
    }
    row.round = this.periodKey();
    /*
      TWO STAMPS, TWO QUESTIONS. `round` is the period stamp — the ROUND since
      2026-09-28, an operating cycle in older saves — and it is what freshness
      is measured in: how many periods ago COMM last filed.
      `report_round` is the ROUND the room was in when COMM filed this, and it
      is what the Big Screen tags the numbers with. The tag must never follow
      the clock: a report filed in Round 1 still reads R1 in Round 2, because
      the whole point of the board is that it can be out of date.
    */
    row.report_round = this.state.round;
    this.log.write('com_row_updated', {
      sector: code, by, previous, values: { ...row }, facilitator_override: override,
    });
    if (override) this.log.write('facilitator_com_override', { what: 'row', sector: code, by });
    this.touch();
    return { ok: true, row: { ...row }, freshness: this.broadcastFreshness(row.round) };
  }

  /*
   * SECTOR FOCUS — COMM pointing at one sector on the shared screen.
   *
   * Eight seconds of emphasis and nothing else. It changes no health, no
   * status, no fault and no stock; it cannot hide a brownout, a DARK sector or
   * a critical edge, because those are drawn by the system underneath it. One
   * at a time: a second focus replaces the first rather than lighting the map
   * up like a christmas tree.
   */
  focusView() {
    const f = this.state.broadcast ? this.state.broadcast.focus : null;
    if (!f) return null;
    const left = f.expires_at_s - Number(this.state.game_clock_s || 0);
    if (left <= 0) return null;
    return { sector: f.sector, remaining_s: Math.ceil(left), duration_s: f.duration_s };
  }

  setSectorFocus(sectorCode, { by = 'COM' } = {}) {
    const code = String(sectorCode || '').toUpperCase();
    const override = by === 'facilitator';
    if (!override && by !== 'COM') return { ok: false, reason: 'com_edit_forbidden', actor: by };
    if (!this.state.sectors[code]) return { ok: false, reason: 'unknown_sector' };
    const seconds = Number(this.cfg.sector_focus_seconds ?? GameState.FOCUS_SECONDS);
    const now = Number(this.state.game_clock_s || 0);
    const previous = this.state.broadcast.focus ? this.state.broadcast.focus.sector : null;
    this.state.broadcast.focus = {
      sector: code, by, duration_s: seconds,
      started_at_s: now, expires_at_s: now + seconds, started_at: new Date().toISOString(),
    };
    this.log.write('com_sector_focus_started', { sector: code, by, seconds, previous, facilitator_override: override });
    this.touch();
    return { ok: true, focus: this.focusView() };
  }

  clearSectorFocus({ by = 'system' } = {}) {
    const f = this.state.broadcast ? this.state.broadcast.focus : null;
    if (!f) return { ok: false, reason: 'no_focus' };
    this.state.broadcast.focus = null;
    this.log.write('com_sector_focus_ended', { sector: f.sector, by });
    this.touch();
    return { ok: true, sector: f.sector };
  }

  /** The eight seconds running out. Called by the tick; expiry is not a state change. */
  tickSectorFocus() {
    const f = this.state.broadcast ? this.state.broadcast.focus : null;
    if (!f) return;
    if (Number(this.state.game_clock_s || 0) >= f.expires_at_s) this.clearSectorFocus({ by: 'expiry' });
  }

  /** One city-wide priority line. A new one replaces the old. */
  // -- COM'S CITY PRIORITY (P1) -----------------------------------------------
  /*
   * One category, named by Comms, shown on the wall. It is a communication
   * aid and nothing else: it resolves no fault, moves no stock and discloses
   * no hidden value. The cooldown is what makes it a judgement rather than a
   * running commentary — COM has to decide the moment is worth spending.
   */

  comPriorityConfig() {
    const c = this.cfg.com_intelligence_priority || {};
    return c.enabled === false ? null : c;
  }

  comPriorityCategories() {
    const cfg = this.comPriorityConfig();
    return cfg ? (cfg.categories || []) : [];
  }

  comPriorityView() {
    const cfg = this.comPriorityConfig();
    if (!cfg) return null;
    const p = this.state.broadcast.priority || null;
    const cool = Number(cfg.cooldown_s) || 0;
    const since = p ? Number(this.state.game_clock_s || 0) - Number(p.set_at_s || 0) : Infinity;
    const wait = Math.max(0, Math.ceil(cool - since));
    return {
      current: p ? { ...p } : null,
      categories: this.comPriorityCategories(),
      cooldown_s: cool,
      ready: wait <= 0,
      ready_in_s: wait === Infinity ? 0 : wait,
    };
  }

  setCityPriority(categoryId, { by = 'COM' } = {}) {
    const cfg = this.comPriorityConfig();
    if (!cfg) return { ok: false, reason: 'priority_disabled' };
    const override = by === 'facilitator';
    if (!override && by !== 'COM') return { ok: false, reason: 'com_edit_forbidden', actor: by };
    const cat = this.comPriorityCategories().find((c) => c.id === String(categoryId || '').toUpperCase());
    if (!cat) return { ok: false, reason: 'unknown_category', categories: this.comPriorityCategories().map((c) => c.id) };
    const view = this.comPriorityView();
    if (!override && !view.ready) return { ok: false, reason: 'cooldown', ready_in_s: view.ready_in_s };

    const previous = this.state.broadcast.priority || null;
    this.state.broadcast.priority = {
      category: cat.id,
      label: cat.label || cat.id,
      by,
      period: this.periodKey(),
      set_at_s: Number(this.state.game_clock_s || 0),
      set_at: new Date().toISOString(),
    };
    this.log.write('com_intelligence_priority', {
      category: cat.id, by, previous: previous ? previous.category : null,
      period: this.periodKey(), facilitator_override: override,
    });
    this.ticker('announce', `COM PRIORITY: ${cat.label || cat.id}`);
    this.touch();
    return { ok: true, priority: { ...this.state.broadcast.priority }, view: this.comPriorityView() };
  }

  clearCityPriority({ by = 'COM' } = {}) {
    const override = by === 'facilitator';
    if (!override && by !== 'COM') return { ok: false, reason: 'com_edit_forbidden', actor: by };
    if (!this.state.broadcast.priority) return { ok: false, reason: 'no_priority' };
    const was = this.state.broadcast.priority.category;
    this.state.broadcast.priority = null;
    this.log.write('com_intelligence_priority_cleared', { category: was, by, facilitator_override: override });
    this.touch();
    return { ok: true, view: this.comPriorityView() };
  }

  setBroadcastAnnouncement({ headline = '', message = '', correction_for = null } = {}, { by = 'COM' } = {}) {
    const override = by === 'facilitator';
    if (!override && by !== 'COM') return { ok: false, reason: 'com_edit_forbidden', actor: by };
    const h = String(headline || '').trim().slice(0, 40);
    const m = String(message || '').trim().slice(0, 160);
    if (!h && !m) return { ok: false, reason: 'empty_announcement' };
    const a = this.state.broadcast.announcement;
    const previous = { ...a };
    a.headline = h;
    a.message = m;
    a.round = this.periodKey();
    this.log.write('com_announcement_published', {
      headline: h, message: m, by, previous, facilitator_override: override, correction_for: correction_for || null,
    });
    if (override) this.log.write('facilitator_com_override', { what: 'announcement', by });
    this.ticker('announce', `COM: ${h || m}`);
    // FALSE TELEMETRY (2026-10-06): PUBLISH CORRECTION carries the alert it answers as hidden
    // metadata. It tells the city and marks the alert CITY NOTIFIED; the alert itself stays on
    // its console until the round ends. The wall remembers which alert this broadcast answers —
    // metadata, never the words — so the round's end can clear it; a normal broadcast carries none.
    const correction = correction_for ? this.falseAlertCityNotified(String(correction_for), { by, announcement: { headline: h, message: m } }) : null;
    a.correction_for = correction && correction.ok ? correction.id : null;
    this.touch();
    return { ok: true, announcement: { ...a }, freshness: this.broadcastFreshness(a.round), correction };
  }

  clearBroadcastAnnouncement({ by = 'COM' } = {}) {
    const override = by === 'facilitator';
    if (!override && by !== 'COM') return { ok: false, reason: 'com_edit_forbidden', actor: by };
    const a = this.state.broadcast.announcement;
    const previous = { ...a };
    a.headline = '';
    a.message = '';
    a.round = null;
    a.correction_for = null;
    this.log.write('com_announcement_cleared', { by, previous, facilitator_override: override });
    if (override) this.log.write('facilitator_com_override', { what: 'clear', by });
    this.touch();
    return { ok: true };
  }

  // -- AGR: random intervention cards -----------------------------------------
  //
  // Every round AGR is dealt three cards from the enabled pool, drawn once,
  // server-side, and kept in game state: a refresh, a reconnect, a reopened
  // screen or an economy pass shows the same three. Only a new round deals
  // again, and last round's cards sit that draw out while enough others
  // remain. AGR activates ONE; the round is spent only when the effect
  // actually lands, so a refusal costs nothing.
  //
  // Nothing here grants AGR any authority it does not have: a card can widen
  // Transport's or Medical's allowance for the round, but Transport still
  // approves and Medical still heals.

  /** FNV-1a over a string, so the same run and round always deal the same hand. */
  static seedFrom(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /** mulberry32 — small, deterministic, good enough to deal three cards. */
  static rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** The whole pool, with the scenario's disabled set marked. */
  agrPool() {
    const disabled = new Set((this.cfg.agr_disabled_cards || []).map(String));
    return AGR_CARDS.cards.map((c) => ({ ...c, enabled: !disabled.has(c.id) }));
  }

  agrCard(id) {
    return AGR_CARDS.cards.find((c) => c.id === id) || null;
  }

  agrEnabledIds() {
    return this.agrPool().filter((c) => c.enabled).map((c) => c.id);
  }

  /**
   * Deal `n` unique cards for a round. Last round's cards are excluded while
   * the rest of the pool can still fill the hand; otherwise every fresh card
   * is dealt first and the remaining slots come from last round's, never a
   * duplicate. `salt` changes the draw for a facilitator reroll.
   */
  /**
   * AGR DECISIONS (2026-10-04). From the round `agr_consequences_from_round`
   * names, every card AGR authorises carries its consequence as well as its
   * gain. Before that round the cards are the teaching deck they always were:
   * the same gain, nothing owed, and no consequence shown — a table must never
   * read a cost the engine will not collect.
   */
  agrConsequencesActive(roundId = this.state.round) {
    return this.roundOrdinal(roundId) >= Number(this.cfg.agr_consequences_from_round ?? 2);
  }

  /** The risk levels dealt in a round: the scenario's list for it, else everything. */
  agrRiskPoolFor(roundId) {
    const pools = this.cfg.agr_risk_pool_by_round || {};
    let list = pools[roundId];
    // A scenario saved before a round existed (R5–R7 arrived 2026-10-05) has no
    // key for it: the nearest earlier round's pool carries forward, rather than
    // every risk level including LOW (audit 2026-10-13, RND-14). A scenario with
    // no pools at all still deals everything, as before.
    if (!Array.isArray(list) && Object.keys(pools).length) {
      const here = this.roundOrdinal(roundId);
      let best = -1;
      for (const [id, l] of Object.entries(pools)) {
        const o = this.roundOrdinal(id);
        if (Array.isArray(l) && o < here && o > best) { best = o; list = l; }
      }
    }
    return Array.isArray(list) && list.length ? new Set(list.map((r) => String(r).toUpperCase())) : null;
  }

  agrDraw(roundId, { salt = 0 } = {}) {
    const n = Math.max(1, Number(this.cfg.agr_cards_per_round ?? 3));
    const pool = this.agrRiskPoolFor(roundId);
    const enabled = this.agrEnabledIds().filter((id) => {
      if (!pool) return true;
      const c = this.agrCard(id);
      return c && pool.has(String(c.risk || 'LOW').toUpperCase());
    });
    const previous = new Set(this.state.agr.previous || []);
    const antiRepeat = this.cfg.agr_anti_repeat !== false;
    const fresh = antiRepeat ? enabled.filter((id) => !previous.has(id)) : enabled;
    const repeats = antiRepeat ? enabled.filter((id) => previous.has(id)) : [];

    const seed = GameState.seedFrom(`${this.state.run_id}|${roundId}|${salt}`);
    const rand = GameState.rng(seed);
    const shuffle = (list) => {
      const a = [...list];
      for (let i = a.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };

    // A balanced hand: one slot per bucket first, from the fresh pile where it
    // can and the repeats where it must, then the rest drawn as before. Every
    // pick still comes off the same seeded shuffle, so a run is reproducible
    // and a reroll (a different salt) still gives a genuinely different hand.
    const hand = [];
    const take = (list) => { for (const id of list) if (!hand.includes(id)) { hand.push(id); return true; } return false; };
    const bal = this.cfg.agr_balanced_draw || {};
    if (bal.enabled !== false && Array.isArray(bal.buckets)) {
      const categoryOf = (id) => { const c = this.agrCard(id); return c ? c.category : null; };
      for (const bucket of bal.buckets) {
        if (hand.length >= n) break;
        const wanted = new Set(bucket.categories || []);
        const inBucket = (list) => shuffle(list.filter((id) => wanted.has(categoryOf(id))));
        // A fresh card for the bucket. A repeat only when the fresh pile can no
        // longer fill the hand: a bucket with a single eligible card used to
        // put that one card in every hand from Round 3 on (audit AGR-05).
        if (!take(inBucket(fresh))) {
          const freshLeft = fresh.filter((id) => !hand.includes(id)).length;
          if (freshLeft < n - hand.length) take(inBucket(repeats));
        }
      }
    }
    for (const id of shuffle(fresh)) { if (hand.length >= n) break; take([id]); }
    for (const id of shuffle(repeats)) { if (hand.length >= n) break; take([id]); }
    return { hand: [...new Set(hand)].slice(0, n), seed };
  }

  /** Deal for the current round if it has no offer yet. Idempotent. */
  agrEnsureOffer({ by = 'system' } = {}) {
    const agr = this.state.agr;
    if (agr.round === this.periodKey() && agr.offered.length) return agr;
    // Never deal again for a round the city has gone back to: AGR's hand moves
    // forward only, so PREV cannot hand AGR a second decision (RND-05).
    if (agr.round && agr.offered.length && this.roundOrdinal(this.periodKey()) < this.roundOrdinal(agr.round)) return agr;
    if (agr.round && agr.offered.length) {
      agr.history.unshift({ round: agr.round, offered: [...agr.offered], selected: agr.selected, used: agr.used });
      if (agr.history.length > 12) agr.history.length = 12;
      this.log.write('agr_round_offer_archived', {
        round: agr.round, offered: [...agr.offered], selected: agr.selected, used: agr.used,
      });
      agr.previous = [...agr.offered];
    }
    const { hand, seed } = this.agrDraw(this.periodKey());
    agr.round = this.periodKey();
    agr.offered = hand;
    agr.selected = null;
    agr.used = false;
    agr.target = null;
    agr.reroll_count = 0;
    agr.last_result = null;
    agr.generated_at = new Date().toISOString();
    this.log.write('agr_random_offer_generated', {
      round: agr.round, offered: [...hand], seed, previous: [...agr.previous], by,
    });
    // One line per card for the balance review: what came up, with what risk.
    for (const id of hand) {
      const c = this.agrCard(id) || {};
      this.log.write('agr_card_drawn', { round: agr.round, card: id, risk: c.risk || null, balance_watch: !!c.balance_watch, consequences_active: this.agrConsequencesActive() });
    }
    this.touch();
    return agr;
  }

  /**
   * THE PENDING-DECISION GUARD. While a freight-slot proposal waits on
   * Transport, AGR's round is spoken for: agr.used stays false on purpose
   * (nothing has been spent yet), so this is the authoritative reason a second
   * card is refused. The open request is the lock; its status is the key.
   */
  agrPendingDecision() {
    return this.state.slot_requests.find((r) => r.status === 'REQUESTED' && r.round === this.periodKey()) || null;
  }

  /** The one-time notice when the mechanic first applies to a round AGR can play in. */
  agrMaybeRaiseNotice() {
    const agr = this.state.agr;
    if (!this.agrConsequencesActive()) return;
    if (agr.notice && (agr.notice.acknowledged || agr.notice.shown_round)) return;
    agr.notice = { shown_round: this.state.round, shown_at: new Date().toISOString(), acknowledged: false, acknowledged_at: null };
    this.log.write('agr_notice_shown', { round: this.state.round });
    this.touch();
  }

  agrAcknowledgeNotice({ by = 'AGR' } = {}) {
    const n = this.state.agr.notice;
    if (!n || n.acknowledged) return { ok: false, reason: 'no_notice' };
    n.acknowledged = true;
    n.acknowledged_at = new Date().toISOString();
    this.log.write('agr_notice_acknowledged', { round: this.state.round, by });
    this.touch();
    return { ok: true };
  }

  /** AGR looks at a card. Records the choice; spends nothing. */
  agrSelect(cardId, { by = 'AGR' } = {}) {
    if (by !== 'AGR' && by !== 'facilitator') return { ok: false, reason: 'agr_only', actor: by };
    if (this.ended) return { ok: false, reason: 'run_ended' };
    // "DARK plays no cards" (AGR binder): a dark Agriculture cannot choose one (audit AGR-03).
    if (by === 'AGR' && this.state.sectors.AGR && this.state.sectors.AGR.status === 'DARK') return { ok: false, reason: 'sector_dark' };
    const agr = this.state.agr;
    if (agr.round !== this.periodKey() || !agr.offered.length) return { ok: false, reason: 'agr_offer_not_ready' };
    if (agr.used) return { ok: false, reason: 'agr_card_already_used', selected: agr.selected };
    const pending = this.agrPendingDecision();
    if (pending) return { ok: false, reason: 'agr_decision_pending', request: pending.id, card: pending.card };
    if (!agr.offered.includes(cardId)) return { ok: false, reason: 'agr_card_not_in_offer' };
    agr.selected = cardId;
    this.log.write('agr_card_selected', { round: agr.round, card: cardId, by });
    this.touch();
    return { ok: true, selected: cardId };
  }

  /**
   * AGR plays a card. Checked against the live world at this moment; the
   * round's one choice is consumed only when the effect lands.
   */
  agrActivate(cardId, { by = 'AGR', target = null, force = false } = {}) {
    const agr = this.state.agr;
    const override = by === 'facilitator';
    const refuse = (reason, extra = {}) => {
      this.log.write('agr_card_activation_refused', { round: this.state.round, card: cardId, reason, by, target, ...extra });
      return { ok: false, reason, ...extra };
    };
    if (!override && by !== 'AGR') return refuse('agr_only', { actor: by });
    // The final state stands after END, the facilitator's FORCE included (audit AGR-04).
    if (this.ended) return refuse('run_ended');
    // "DARK plays no cards": a dark Agriculture's decision is refused; the facilitator can still force one (AGR-03).
    if (!override && this.state.sectors.AGR && this.state.sectors.AGR.status === 'DARK') return refuse('sector_dark');
    if (agr.round !== this.periodKey() || !agr.offered.length) return refuse('agr_offer_not_ready');
    if (!agr.offered.includes(cardId) && !(force && this.agrCard(cardId))) return refuse('agr_card_not_in_offer');
    if (agr.used && !force) return refuse('agr_card_already_used', { selected: agr.selected });
    const pending = this.agrPendingDecision();
    if (pending && !force) return refuse('agr_decision_pending', { request: pending.id, card: pending.card });
    // A FORCE over an open freight-slot proposal closes the proposal first, so
    // Transport's later ACCEPT cannot land a second decision this round (AGR-08).
    if (pending && force) this.agrExpireSlotRequests({ reason: 'facilitator_force' });
    const card = this.agrCard(cardId);
    if (!card) return refuse('agr_card_not_in_offer');
    if (card.target && (!target || Object.keys(target).length === 0)) return refuse('agr_target_required', { target_type: card.target });

    // A card another sector must agree to does not resolve here. From the
    // round the mechanic is live, RELEASE THE FREIGHT SLOT becomes a proposal
    // to Transport: nothing is gained, nothing is owed and the round's choice
    // is not spent until Transport answers — but the proposal itself holds
    // AGR's round (agrPendingDecision) so a second card cannot be played
    // around it. Before that round it is the free teaching card it was.
    if (card.requires === 'TRN' && this.agrConsequencesActive() && !force) {
      return this.agrProposeSlot(card, { by });
    }

    const result = this.agrResolve(card, target || {});
    if (!result.ok) return refuse(result.reason || 'agr_activation_failed', result);
    return this.agrCommit(card, { target, by, force, result, via: 'activate' });
  }

  /**
   * The moment a decision lands: the gain has resolved, the round's choice is
   * spent, and — from Round 2 — the consequence is applied or scheduled in
   * the same breath. There is no path on which one lands without the other.
   */
  agrCommit(card, { target = null, by = 'AGR', force = false, result, via = 'activate', request = null } = {}) {
    const agr = this.state.agr;
    // A LOWEST card names the sector it healed, not whichever sector is lowest
    // after the heal: the healed code is read from the result and kept as the
    // decision's target, before its trade-offs and its notices are worked out
    // (audit 2026-10-13, AGR-01).
    if (card.effect && card.effect.type === 'health_lowest' && result && result.after) {
      const healed = Object.keys(result.after)[0];
      if (healed) target = { ...(target || {}), sector: healed };
    }
    agr.selected = card.id;
    agr.used = true;
    agr.target = target || null;
    agr.activated_at = new Date().toISOString();
    if (force) agr.facilitator_override = true;
    const consequences = this.agrConsequencesActive() ? (card.consequences || []) : [];
    this.log.write('agr_card_activated', {
      round: agr.round, card: card.id, offered: [...agr.offered], target: target || null, by, via,
      before: result.before, after: result.after, facilitator_override: !!force,
      consequences_active: this.agrConsequencesActive(), consequences: consequences.length, request: request ? request.id : null,
    });
    this.log.write('agr_card_effect_applied', { round: agr.round, card: card.id, effect: card.effect, before: result.before, after: result.after });
    this.agrLogImmediateValue(card, result);
    if (force) this.log.write('agr_admin_force_activate', { round: agr.round, card: card.id, by });
    const applied = consequences.map((c) => this.agrApplyOne(c, { source: 'agr_card', card: card.id, label: card.title, when: 'authorised', target }));
    if (card.balance_watch) {
      this.log.write('agr_balance_watch', {
        round: agr.round, card: card.id, risk: card.risk, before: result.before, after: result.after,
        consequences: applied, consequences_active: this.agrConsequencesActive(), target: target || null,
      });
    }
    // CITY DECISION (targets, 2026-10-05): every sector the decision touched is
    // told what landed on it and why — through the notice banner its console
    // already has — and AGR keeps the whole picture until the next round.
    const summary = this.agrDecisionSummary(card, { target, result, applied });
    agr.last_result = { card: card.id, title: card.title, round: agr.round, at: agr.activated_at, sectors: summary, target: target || null };
    for (const [code, lines] of Object.entries(summary)) {
      if (code === 'AGR') continue;
      const text = `CITY DECISION — AGR: ${card.title}. ${code} ${lines.join('; ')}.`;
      this.announce(text, { sector: code, kind: 'agr_decision', round: agr.round });
      this.log.write('agr_decision_notice', { round: agr.round, card: card.id, sector: code, lines });
    }
    this.ticker('announce', `AGR intervention: ${card.title}`);
    this.ticker('announce', `${card.title} → ${Object.keys(summary).join(', ')}`, { scope: 'admin' });
    this.sting('chime');
    this.touch();
    return { ok: true, card: card.id, before: result.before, after: result.after, consequences: applied, summary };
  }

  /**
   * A CITY DECISION notice is said once, when the decision lands, and lives
   * for the round it was made in. The round change takes it off every console
   * it was addressed to: the consequences it announced for "next round" land
   * through the sector's own panels, and nothing re-announces a decision
   * already made. A restart of the same round is not a round change. The log
   * keeps the notice either way.
   */
  agrExpireDecisionNotices() {
    const round = this.state.round;
    // A round-stamped notice — a CITY DECISION, or the word that a false alert
    // was force-cleared — ends with its round.
    const gone = this.state.announcements.filter((a) => ['agr_decision', 'false_alert_cleared'].includes(a.kind) && a.round && a.round !== round);
    if (!gone.length) return 0;
    this.retireNotices(gone);
    this.log.write('agr_decision_notices_expired', { round, count: gone.length, sectors: gone.map((a) => a.sector) });
    return gone.length;
  }

  /**
   * Take notices off the consoles. Each table's banner shows its newest
   * notice, so removing one used to bring back the older notice it had
   * replaced — last round's facilitator word, re-announced at the round change
   * (audit 2026-10-13, AGR-13 / UI-13). Anything a removed notice had already
   * replaced on the same table goes with it.
   */
  retireNotices(gone) {
    if (!gone || !gone.length) return 0;
    const list = this.state.announcements;
    const drop = new Set(gone);
    for (const g of gone) {
      if (!g.sector) continue;
      const at = list.indexOf(g);
      // newest first: everything after it on the list, for the same table, is older
      for (let i = at + 1; at >= 0 && i < list.length; i += 1) if (list[i].sector === g.sector) drop.add(list[i]);
    }
    this.state.announcements = list.filter((n) => !drop.has(n));
    this.touch();
    return drop.size;
  }

  /**
   * What a decision did, per sector: the card's own lines with their tokens
   * resolved to the sectors they landed on, and the Integrity figures read
   * back from what actually moved (a sector at 95 took +5, not +10).
   */
  agrDecisionSummary(card, { target = null, result = null, applied = [] } = {}) {
    const resource = String((target || {}).resource || (target || {}).resource_type || '').toLowerCase() || null;
    const pick = String((target || {}).sector || '').toUpperCase() || null;
    const lines = agrCopy.agrCardSummary(card, { sector: pick, resource });
    const choices = (card.effect && card.effect.choices) || null;
    const summary = {};
    const add = (code, text) => { (summary[code] = summary[code] || []).push(text); };
    const moved = {};   // code -> actual Integrity delta, where the engine measured one
    for (const code of Object.keys((result && result.after) || {})) {
      const b = result.before && result.before[code]; const a = result.after[code];
      if (typeof b === 'number' && typeof a === 'number') moved[code] = a - b;
    }
    // Each Health cost as it actually landed, per sector and in order — a
    // sector can pay two (its own −6 and the city's −2).
    const costs = {};
    for (const r of applied) {
      for (const one of (r.results || [r])) {
        if (one.type === 'integrity' && one.applied && typeof one.before === 'number') (costs[one.sector || ''] = costs[one.sector || ''] || []).push(one.after - one.before);
      }
    }
    for (const line of lines.gain) {
      for (const code of this.agrTargetSectors(line.who, { target })) {
        const what = agrCopy.resolvedWhat(line, { resource, choices });
        const actual = /HEALTH/.test(what) && typeof moved[code] === 'number' ? `${agrCopy.signed(moved[code])} HEALTH` : what;
        add(code, `${actual} · ${agrCopy.timingLabel(line.when)}`);
      }
    }
    // Before the round trade-offs switch on, a card's cost is never collected,
    // so no table is told about one (audit 2026-10-13, AGR-02).
    if (!this.agrConsequencesActive()) return summary;
    for (const line of lines.trade_off) {
      for (const code of this.agrTargetSectors(line.who, { target })) {
        const what = agrCopy.resolvedWhat(line, { resource, choices });
        // A Health cost reads what actually moved: AGR at 4 pays 4, not 10 (AGR-10).
        const cost = /HEALTH/.test(what) && line.when === 'NOW' && costs[code] && costs[code].length ? costs[code].shift() : null;
        const actual = typeof cost === 'number' ? `${agrCopy.signed(cost)} HEALTH` : what;
        add(code, `${actual} · ${agrCopy.timingLabel(line.when)}`);
      }
    }
    return summary;
  }

  /** What the gain was worth, in the units the balance review will want. */
  agrLogImmediateValue(card, result) {
    const fx = card.effect || {};
    const entry = { round: this.state.round, card: card.id, type: fx.type };
    if (fx.type === 'stock') entry.granted = { ...fx.add };
    if (fx.type === 'cache') entry.granted = result.after && result.after[fx.sector] ? diffInventory(result.before[fx.sector], result.after[fx.sector]) : null;
    if (fx.type === 'health_all' || fx.type === 'health_lowest' || fx.type === 'health_one') {
      const before = result.before || {}; const after = result.after || {};
      const codes = Object.keys(after).filter((k) => typeof after[k] === 'number');
      entry.sectors_affected = codes.length;
      entry.health_restored = codes.reduce((sum, k) => sum + Math.max(0, (after[k] || 0) - (before[k] || 0)), 0);
    }
    if (fx.type === 'capacity') entry.granted = { [fx.kind]: fx.delta };
    if (fx.type === 'relief_crew') entry.granted = { workers: fx.workers };
    this.log.write('agr_immediate_value_generated', entry);
  }

  /**
   * ONE CONSEQUENCE, by shape. Every one of these is an effect kind the engine
   * already reads, or a one-line call into a system it already has:
   *   upkeep_extra  — an obligation upkeepFor adds on, retired by the pass
   *   workers       — extra_workers with a negative delta, until the round ends
   *   integrity     — setIntegrity now, or scheduled for the next round's start
   *   capacity      — trn/med capacity delta, now (this round) or next round
   * `add: "chosen"` reads the resource the card was played for.
   */
  agrApplyOne(c, opts = {}) {
    // TARGETS (2026-10-05): the consequence's `sector` may be a token — ALL,
    // CHOSEN, LOWEST, RANDOM2 — naming several sectors at once. Each gets the
    // effect in its own right; nothing lands on AGR unless the card says AGR.
    const codes = this.agrTargetSectors(c.sector, opts);
    if (!codes.length) {
      this.log.write('agr_consequence_unknown', { source: opts.source || 'agr_card', card: opts.card || null, consequence: c, reason: 'no_sector' });
      return { type: c.type, applied: false, reason: 'no_sector', sector: c.sector };
    }
    const results = codes.map((code) => this.agrApplyOneTo({ ...c, sector: code }, opts));
    if (codes.length === 1) return results[0];
    return { type: c.type, applied: results.every((r) => r.applied || r.scheduled), targets: codes, results };
  }

  /**
   * The sectors a target token names: a code itself; SELF (AGR); ALL (every
   * active sector); CHOSEN (the table's pick); LOWEST (the lowest-health
   * sector, or the tie the table broke); RANDOM2 (the event engine's draw).
   */
  agrTargetSectors(token, { target = null } = {}) {
    const t = String(token || 'AGR').toUpperCase();
    if (this.state.sectors[t]) return [t];
    if (t === 'SELF') return ['AGR'];
    if (t === 'ALL') return this.agrActiveSectors().map((s) => s.code);
    if (t === 'CHOSEN' || t === 'PICK') {
      const code = String((target || {}).sector || (this.state.agr.target || {}).sector || '').toUpperCase();
      return this.state.sectors[code] ? [code] : [];
    }
    if (t === 'LOWEST') {
      const pick = String((target || {}).sector || '').toUpperCase();
      // A decision that has landed already knows which sector was lowest when
      // it resolved; the live ranking may have moved since (AGR-01).
      if (target && target.sector && this.state.sectors[pick] && this.state.agr.used) return [pick];
      const tied = this.agrLowestSectors();
      return tied.includes(pick) ? [pick] : tied.slice(0, 1);
    }
    if (t.startsWith('RANDOM')) return this.resolveTargets({ targets: t }, null);
    return [];
  }

  /** One consequence on one named sector, by shape. */
  agrApplyOneTo(c, { source = 'agr_card', card = null, label = null, when = 'authorised', target = null } = {}) {
    const sector = this.state.sectors[c.sector];
    const stamp = { source, card, label, round: this.state.round, when };
    if (c.apply_at === 'round_start' && when !== 'round_start') {
      const e = this.addEffect({
        kind: 'scheduled', apply_at: 'round_start', scheduled_in_round: this.state.round,
        target: c.sector, payload: { ...c, apply_at: undefined }, source, card, label,
        description: c.type === 'integrity' ? `${c.sector} ${c.delta} Integrity at the start of the next round`
          : `${c.sector} ${c.delta > 0 ? '+' : ''}${c.delta} ${String(c.kind || '').replace('_', ' ')} next round`,
      });
      this.log.write('agr_consequence_scheduled', { ...stamp, effect: e.id, consequence: c });
      return { type: c.type, scheduled: true, effect: e.id, fires: 'round_start' };
    }
    switch (c.type) {
      case 'upkeep_extra': {
        const add = c.add === 'chosen'
          ? { [String((target || {}).resource || (target || {}).resource_type || this.state.agr.target && this.state.agr.target.resource || '').toLowerCase()]: Number(c.amount || 1) }
          : { ...c.add };
        if (Object.keys(add).some((k) => !k)) return { type: c.type, applied: false, reason: 'no_resource' };
        const e = this.addEffect({
          kind: 'upkeep_extra', target: c.sector, add, cycles_remaining: Number(c.cycles || 1),
          source, card, label, description: `${c.sector} owes ${Object.entries(add).map(([k, v]) => `+${v} ${k}`).join(', ')} at upkeep`,
        });
        this.log.write('agr_upkeep_obligation_created', { ...stamp, effect: e.id, sector: c.sector, add, cycles: e.cycles_remaining });
        return { type: c.type, applied: true, effect: e.id, add, cycles: e.cycles_remaining };
      }
      case 'workers': {
        const e = this.addEffect({
          kind: 'extra_workers', target: c.sector, delta: Number(c.delta), expires: 'round', round: this.periodKey(),
          source, card, label, description: `${c.sector} ${c.delta} available worker this round`,
        });
        this.log.write('agr_consequence_applied', { ...stamp, effect: e.id, consequence: c });
        return { type: c.type, applied: true, effect: e.id, delta: e.delta };
      }
      case 'integrity': {
        if (!sector) return { type: c.type, applied: false, reason: 'no_sector' };
        const before = Math.round(sector.integrity);
        this.setIntegrity(c.sector, sector.integrity + Number(c.delta));
        const after = Math.round(sector.integrity);
        this.log.write('agr_integrity_cost', { ...stamp, sector: c.sector, delta: Number(c.delta), before, after });
        this.ticker('status', `${label || 'AGR decision'}: ${c.sector} ${after - before} Integrity`, { scope: null });
        return { type: c.type, applied: true, sector: c.sector, before, after };
      }
      case 'capacity': {
        const e = this.addEffect({
          kind: c.kind, target: c.sector, delta: Number(c.delta), expires: 'round', round: this.periodKey(),
          source, card, label, description: `${c.sector} ${c.delta > 0 ? '+' : ''}${c.delta} ${String(c.kind).replace('_', ' ')} this round`,
        });
        this.log.write('agr_consequence_applied', { ...stamp, effect: e.id, consequence: c });
        return { type: c.type, applied: true, effect: e.id, delta: e.delta };
      }
      default:
        this.log.write('agr_consequence_unknown', { ...stamp, consequence: c });
        return { type: c.type, applied: false, reason: 'unknown_consequence' };
    }
  }

  // -- the freight slot: a proposal Transport answers ---------------------------

  /** AGR proposes the slot. The round waits on Transport; nothing is spent. */
  agrProposeSlot(card, { by = 'AGR' } = {}) {
    const now = new Date().toISOString();
    const request = {
      id: this.id('S'),
      card: card.id, title: card.title,
      from: 'AGR', to: 'TRN', supplier: 'TRN', requester: 'AGR',
      status: 'REQUESTED', round: this.periodKey(), round_created: this.state.round,
      requested_at: now, updated_at: now, requested_by: by,
      timeout_from_game_s: this.state.game_clock_s,
      responded_at: null, responded_by: null, expired_at: null, expire_reason: null,
    };
    this.state.slot_requests.unshift(request);
    if (this.state.slot_requests.length > 30) this.state.slot_requests.length = 30;
    this.state.agr.selected = card.id;
    this.log.write('agr_slot_request_created', { id: request.id, round: request.round, card: card.id, by });
    this.ticker('transfer', `AGR offers Transport its freight slot`, { scope: 'admin' });
    this.touch();
    return { ok: true, pending: true, request: { ...request }, card: card.id };
  }

  /**
   * Transport answers. ACCEPT lands the gain and the consequence together and
   * spends AGR's round; DECLINE lands nothing and hands the round back to AGR,
   * who may choose another card. Only Transport, or the facilitator, answers.
   */
  agrSlotRespond(id, { accept, by = 'TRN' } = {}) {
    const r = this.state.slot_requests.find((x) => x.id === id);
    if (!r) return { ok: false, reason: 'not_found' };
    if (by !== 'TRN' && by !== 'facilitator') return { ok: false, reason: 'trn_only', actor: by };
    if (this.ended) return { ok: false, reason: 'run_ended' };
    if (by === 'TRN' && this.state.sectors.TRN && this.state.sectors.TRN.status === 'DARK') return { ok: false, reason: 'sector_dark' };
    if (r.status !== 'REQUESTED') return { ok: false, reason: 'not_open', status: r.status };
    if (r.round !== this.periodKey()) return { ok: false, reason: 'stale_round' };
    // One decision a round: a proposal still open after the round's choice was
    // spent (a facilitator force) can no longer be accepted (AGR-08).
    if (accept && this.state.agr.used) {
      r.status = 'EXPIRED'; r.expire_reason = 'decision_already_made'; r.updated_at = new Date().toISOString();
      this.log.write('agr_slot_request_expired', { id: r.id, round: r.round, card: r.card, reason: r.expire_reason });
      this.touch();
      return { ok: false, reason: 'agr_card_already_used' };
    }
    const now = new Date().toISOString();
    r.responded_at = now; r.responded_by = by; r.updated_at = now;
    const card = this.agrCard(r.card);
    if (!accept) {
      r.status = 'DECLINED';
      this.state.agr.selected = null;
      this.log.write('agr_slot_request_declined', { id: r.id, round: r.round, card: r.card, by });
      this.log.write('agr_card_declined', { round: r.round, card: r.card, by, declined_by: 'TRN' });
      this.ticker('transfer', `Transport declined AGR's freight slot`, { scope: 'admin' });
      this.touch();
      return { ok: true, accepted: false, request: { ...r } };
    }
    const result = this.agrResolve(card, {});
    if (!result.ok) {
      r.status = 'DECLINED'; r.expire_reason = result.reason || 'resolve_failed';
      this.log.write('agr_slot_request_declined', { id: r.id, round: r.round, card: r.card, by, reason: r.expire_reason });
      this.touch();
      return { ok: false, reason: result.reason || 'agr_activation_failed' };
    }
    r.status = 'ACCEPTED';
    this.log.write('agr_slot_request_accepted', { id: r.id, round: r.round, card: r.card, by });
    const commit = this.agrCommit(card, { by, result, via: 'trn_accept', request: r });
    return { ...commit, accepted: true, request: { ...r } };
  }

  /**
   * An unanswered proposal lapses. Mid-round (the paperwork timeout handles
   * that in tickPaperworkTimeouts) AGR is simply free again; at a round change
   * the round itself is over, so the lapse closes AGR's decision for it — the
   * archive that follows records the round as unused, and nothing is replayed.
   */
  agrExpireSlotRequests({ reason = 'round_change' } = {}) {
    let n = 0;
    for (const r of this.state.slot_requests) {
      if (r.status !== 'REQUESTED') continue;
      r.status = 'EXPIRED';
      r.expired_at = new Date().toISOString();
      r.updated_at = r.expired_at;
      r.expire_reason = reason;
      this.state.agr.selected = null;
      this.log.write('agr_slot_request_expired', { id: r.id, round: r.round, card: r.card, reason });
      n += 1;
    }
    if (n) this.touch();
    return n;
  }

  /** Sectors a health card may touch: lit, and not already at the floor. */
  agrActiveSectors() {
    return Object.values(this.state.sectors).filter((s) => s.status !== 'DARK' && s.integrity > 0);
  }

  /** The sectors tied for lowest health among the active ones. */
  agrLowestSectors() {
    const live = this.agrActiveSectors();
    if (!live.length) return [];
    const min = Math.min(...live.map((s) => s.integrity));
    return live.filter((s) => s.integrity === min).map((s) => s.code);
  }

  /**
   * The one place a card becomes a change in the world. Returns before/after
   * for the log, or a reason and NO change.
   */
  agrResolve(card, target = {}) {
    // TARGETS (2026-10-05): a gain is a list of effects, each naming where it
    // lands; the first is also `card.effect`, the shape the logs read.
    const list = Array.isArray(card.gain_effects) && card.gain_effects.length ? card.gain_effects : [card.effect || {}];
    const merged = { ok: true, before: {}, after: {} };
    for (const fx of list) {
      const r = this.agrResolveOne(card, fx, target);
      if (!r.ok) return r;
      Object.assign(merged.before, r.before || {});
      Object.assign(merged.after, r.after || {});
    }
    return merged;
  }

  /** One gain effect, by shape. */
  agrResolveOne(card, fx, target = {}) {
    const inv = (code) => ({ ...this.state.sectors[code].inventory });
    const health = () => Object.fromEntries(Object.values(this.state.sectors).map((s) => [s.code, Math.round(s.integrity)]));

    switch (fx.type) {
      case 'health_all': {
        const before = health();
        for (const s of this.agrActiveSectors()) this.setIntegrity(s.code, s.integrity + fx.delta);
        return { ok: true, before, after: health() };
      }
      case 'health_lowest': {
        const tied = this.agrLowestSectors();
        if (!tied.length) return { ok: false, reason: 'agr_invalid_target', detail: 'no active sector' };
        let code = tied[0];
        if (tied.length > 1) {
          if (!target.sector) return { ok: false, reason: 'agr_target_required', target_type: 'sector', ties: tied };
          if (!tied.includes(String(target.sector).toUpperCase())) return { ok: false, reason: 'agr_invalid_target', ties: tied };
          code = String(target.sector).toUpperCase();
        }
        const before = { [code]: Math.round(this.state.sectors[code].integrity) };
        this.setIntegrity(code, this.state.sectors[code].integrity + fx.delta);
        return { ok: true, before, after: { [code]: Math.round(this.state.sectors[code].integrity) } };
      }
      case 'health_one': {
        const code = String(target.sector || '').toUpperCase();
        const s = this.state.sectors[code];
        if (!s) return { ok: false, reason: 'agr_invalid_target' };
        if (s.status === 'DARK' || s.integrity <= 0) return { ok: false, reason: 'agr_invalid_target', detail: 'sector is dark' };
        const before = { [code]: Math.round(s.integrity) };
        this.setIntegrity(code, s.integrity + fx.delta);
        return { ok: true, before, after: { [code]: Math.round(s.integrity) } };
      }
      case 'stock': {
        const s = this.state.sectors[fx.sector];
        if (!s) return { ok: false, reason: 'agr_activation_failed' };
        const before = inv(fx.sector);
        for (const [k, v] of Object.entries(fx.add || {})) s.inventory[k] = (Number(s.inventory[k]) || 0) + Number(v);
        return { ok: true, before: { [fx.sector]: before }, after: { [fx.sector]: inv(fx.sector) } };
      }
      case 'cache': {
        const key = String(target.resource || target.resource_type || '').toLowerCase();
        const amount = (fx.choices || {})[key];
        if (!amount) return { ok: false, reason: 'agr_invalid_target', choices: Object.keys(fx.choices || {}) };
        const s = this.state.sectors[fx.sector];
        const before = inv(fx.sector);
        s.inventory[key] = (Number(s.inventory[key]) || 0) + Number(amount);
        return { ok: true, before: { [fx.sector]: before }, after: { [fx.sector]: inv(fx.sector) } };
      }
      case 'capacity': {
        // A wider allowance for the rest of the round. The sector still does its own work.
        const e = this.addEffect({
          kind: fx.kind, target: fx.sector, delta: Number(fx.delta) || 1,
          expires: 'round', round: this.periodKey(), label: card.title,
        });
        const read = fx.kind === 'trn_capacity' ? this.trnCapacity() : this.medCapacity();
        return { ok: true, before: { capacity: read - e.delta }, after: { capacity: read, effect: e.id } };
      }
      case 'relief_crew': {
        const code = String(target.sector || '').toUpperCase();
        const s = this.sectorOf(code);
        if (!s) return { ok: false, reason: 'agr_invalid_target' };
        // A technician is not sent into a dark sector (audit AGR-09), as health_one already refuses.
        if (s.status === 'DARK' || s.integrity <= 0) return { ok: false, reason: 'agr_invalid_target', detail: 'sector is dark' };
        const before = { [code]: this.availableWorkers(s) };
        const e = this.addEffect({
          kind: 'extra_workers', target: code, delta: Number(fx.workers) || 1,
          expires: 'round', round: this.periodKey(), label: card.title,
        });
        return { ok: true, before, after: { [code]: this.availableWorkers(s), effect: e.id } };
      }
      case 'workforce_recovery': {
        // Reported conflict (spec v5 §card_pool AGR_WORKFORCE_RECOVERY): this
        // game's workers are counts, and the only non-injury "unavailable"
        // ones are on loan to another sector — pulling one back would reverse
        // a Transport-approved movement. No state is invented here.
        if (target.injured || target.worker_state === 'INJURED') {
          return { ok: false, reason: 'agr_injured_worker_blocked' };
        }
        return { ok: false, reason: 'agr_no_valid_worker' };
      }
      default:
        return { ok: false, reason: 'agr_activation_failed', detail: `unknown effect ${fx.type}` };
    }
  }

  /** Facilitator: deal the current round again. Logged as an override. */
  agrReroll({ by = 'facilitator' } = {}) {
    if (by !== 'facilitator') return { ok: false, reason: 'agr_only', actor: by };
    const agr = this.state.agr;
    if (agr.used) return { ok: false, reason: 'agr_card_already_used' };
    // A new hand while Transport still holds a proposal from the old one would
    // leave AGR blocked on a card it no longer has (audit AGR-07).
    const pending = this.agrPendingDecision();
    if (pending) return { ok: false, reason: 'agr_decision_pending', request: pending.id, card: pending.card };
    agr.reroll_count = Number(agr.reroll_count || 0) + 1;
    const previousOffer = [...agr.offered];
    const { hand, seed } = this.agrDraw(this.periodKey(), { salt: agr.reroll_count });
    agr.offered = hand;
    agr.selected = null;
    agr.generated_at = new Date().toISOString();
    this.log.write('agr_admin_reroll', {
      round: this.state.round, previous_offer: previousOffer, offered: [...hand], seed, reroll: agr.reroll_count, by,
    });
    this.touch();
    return { ok: true, offered: [...hand] };
  }

  /** Facilitator: take a card out of, or put it back into, the draw. */
  agrSetCardEnabled(cardId, enabled, { by = 'facilitator' } = {}) {
    if (!this.agrCard(cardId)) return { ok: false, reason: 'agr_card_not_in_offer' };
    const set = new Set((this.cfg.agr_disabled_cards || []).map(String));
    if (enabled) set.delete(cardId); else set.add(cardId);
    this.patchConfig({ agr_disabled_cards: [...set] });
    this.log.write('agr_card_enabled', { card: cardId, enabled: !!enabled, by });
    return { ok: true, disabled: [...set] };
  }

  /** Effects that live "until the round ends" end here. */
  expireRoundEffects() {
    for (const e of [...this.state.effects]) {
      if (e.expires === 'round') this.removeEffect(e.id);
    }
    // CITY EVENTS (2026-10-06): the round's modifiers have gone; an activation
    // with nothing lasting left — an immediate event, a mixed one whose
    // components all ended — ends with the round too.
    this.cityEventsRoundChanged();
  }

  // -- round change -------------------------------------------------------------

  /**
   * A round change is a clean sheet: anything unfinished is dead paper.
   * Delivered stock and healed workers are history and are never reversed.
   * Each collection has its own switch.
   */
  expirePendingTransfers({ reason = 'round_change', fromRound = null, force = false } = {}) {
    const now = new Date().toISOString();
    let n = 0;
    // The round-change switches decide what a round change voids. The
    // facilitator's EXPIRE ALL PENDING (`force`) voids every open item, as its
    // button says, whatever those switches are (audit 2026-10-13, ECO-05).
    const kill = (list, open, ev, key) => {
      if (!force && this.cfg[`expire_pending_${key}_on_round_change`] === false) return;
      for (const x of list) {
        if (!open.includes(x.status)) continue;
        x.status = 'EXPIRED';
        x.expired_at = now;
        x.updated_at = now;
        x.expire_reason = reason;
        n += 1;
        this.log.write(ev, {
          id: x.id, from: x.from ?? x.sector, to: x.to ?? 'MED',
          resource: x.resource ?? null, amount: x.amount ?? null,
          worker_id: x.worker_id ?? null, reason, round_created: x.round_created ?? null,
        });
      }
    };
    kill(this.state.requests, GameState.OPEN_REQUEST, 'request_expired', 'requests');
    // A supplier has already said yes to these, so they survive the boundary
    // and come back DELAYED — still needing one of TRN's slots to complete.
    if (!force && this.cfg.carry_accepted_transfers_on_round_change !== false) {
      let carried = 0;
      for (const t of this.state.transfers) {
        if (!GameState.OPEN_TRANSFER.includes(t.status)) continue;
        t.delayed = true;
        t.delayed_from_round = t.delayed_from_round || fromRound || this.state.round;
        t.updated_at = now;
        carried += 1;
        this.log.write('transfer_delayed', {
          id: t.id, from: t.from, to: t.to, resource: t.resource, amount: t.amount,
          status: t.status, from_round: t.delayed_from_round, reason,
        });
      }
      if (carried) {
        this.ticker('transfer', `${carried} accepted transfer${carried === 1 ? '' : 's'} carried over as DELAYED`, { scope: 'admin' });
        this.touch();
      }
    } else {
      kill(this.state.transfers, GameState.OPEN_TRANSFER, 'transfer_expired', 'transfers');
    }
    kill(this.state.healing, GameState.OPEN_HEALING, 'heal_expired', 'healing');
    if (n) {
      this.ticker('transfer', `${n} unfinished item${n === 1 ? '' : 's'} expired`, { scope: 'admin' });
      this.touch();
    }
    return n;
  }

  // -- tempo ------------------------------------------------------------------

  setPhase(id) {
    const def = this.phaseConfig(id);
    if (!def) return false;
    const prev = this.state.phase;
    this.state.phase_history.push({ phase: prev, ended_at: new Date().toISOString() });
    this.state.phase = def.id;
    this.state.phase_started_at = new Date().toISOString();
    // ENDED carries no round of its own: the log keeps the round the city
    // ended in, so a run ended in R5 has no phantom "Round 7" in the debrief (RND-04).
    if (this.log.setContext) this.log.setContext({ round: def.mode === 'ENDED' ? this.state.round : def.round, phase: def.id });
    // Ending the simulation never moves the round (2026-10-05): the city
    // stands in the round it was in. Every other phase IS its round.
    if (def.mode !== 'ENDED' && def.round !== this.state.round) this.setRound(def.round);
    this.setMode(def.mode);
    // The end of the simulation is the one phase that stops time. Every other
    // phase change happens underneath a running clock and a working city.
    if (def.mode === 'ENDED') this.stopLiveSystems();
    this.log.write('phase', { phase: def.id, from: prev, round: this.state.round, mode: def.mode });
    // A phase is a backend pacing marker: the facilitator is told, the room is not.
    this.ticker('phase', `${def.name.toUpperCase()}`, { scope: 'admin' });
    this.touch();
    return true;
  }

  /**
   * END OF SIMULATION. Live timers stop and the final city state stands as it
   * is: nothing is cleared, refilled, healed or scored away, and no debrief or
   * reflection screen is launched at anybody.
   */
  stopLiveSystems() {
    const clk = this.state.round_clock;
    if (clk.status === 'running') {
      clk.remaining_s = this.roundTimerRemaining(); clk.target_end_at = null;
      clk.status = clk.remaining_s > 0 ? 'paused' : 'expired';
    }
    clk.running = false;
    this.state.council_clock.running = false;
    this.touch();
  }

  /** The facilitator ending the run by hand, from wherever the phase list is. */
  endSimulation({ by = 'facilitator' } = {}) {
    const last = (this.rounds.phases || [])[(this.rounds.phases || []).length - 1];
    if (!last) return { ok: false, reason: 'no_end_phase' };
    if (this.state.phase === last.id) return { ok: true, phase: last.id, already: true };
    this.setPhase(last.id);
    this.log.write('simulation_ended', { by, phase: last.id, game_clock_s: Math.round(this.state.game_clock_s) });
    this.ticker('phase', 'SIMULATION ENDED');
    return { ok: true, phase: last.id };
  }

  nextPhase() {
    const phases = this.rounds.phases || [];
    const i = phases.findIndex((p) => p.id === this.state.phase);
    if (i < 0 || i >= phases.length - 1) return false;
    return this.setPhase(phases[i + 1].id);
  }

  /**
   * The facilitator's phase and round intents, routed through the round
   * buttons' own door: a round phase is activateRound (billed, stamped,
   * refreshed once), the end phase is endSimulation, and an unknown id is
   * refused out loud. `{ next: true }` is the phase after the current one.
   */
  goToPhase({ phase = null, round = null, next = false } = {}) {
    const phases = this.rounds.phases || [];
    let def = null;
    if (next) {
      const i = phases.findIndex((p) => p.id === this.state.phase);
      def = i >= 0 && i < phases.length - 1 ? phases[i + 1] : null;
      if (!def) return { ok: false, reason: 'no_next_phase', phase: this.state.phase };
    } else if (round) {
      const id = String(round).toUpperCase();
      def = phases.find((p) => p.round === id && p.mode !== 'ENDED') || null;
      if (!def) return { ok: false, reason: 'unknown_round', round: id };
    } else {
      def = this.phaseConfig(phase);
      if (!def) return { ok: false, reason: 'unknown_phase', phase };
    }
    if (def.mode === 'ENDED') return this.endSimulation({ by: 'facilitator' });
    if (def.id === this.state.phase && def.round === this.state.round) return { ok: true, phase: def.id, already: true };
    return this.activateRound(def.round, { by: 'facilitator' });
  }

  /**
   * A ROUND CHANGE. Moving into a round arms its timeline, loads its ROUND
   * TIMER at full length (READY, waiting for START) and — since THE ROUND IS
   * THE PERIOD (2026-09-28) — turns the period over: every allowance comes
   * back and the effects that lasted "this round" end. It charges no upkeep:
   * activateRound does that for the outgoing round, and only when moving on,
   * so the city a team has built (or broken) crosses the boundary as it stood.
   */
  setRound(id) {
    // An unknown round is refused, never read as Round 0 (2026-10-05): the
    // fallback inside roundConfig is for a snapshot's timer, not for a move.
    if (!this.rounds.rounds.some((r) => r.id === id)) {
      this.log.write('round_refused', { round: id, reason: 'unknown_round' });
      return false;
    }
    const cfg = this.roundConfig(id);
    const st = this.state;
    if (!st.timeline_archive) st.timeline_archive = {};
    if (!st.rounds_refreshed) st.rounds_refreshed = {};
    // The round being left keeps its script as it stands, fired beats and all.
    if (st.round && Array.isArray(st.timeline) && st.round !== cfg.id) st.timeline_archive[st.round] = st.timeline;
    const revisit = !!st.rounds_refreshed[cfg.id];
    const left = st.round;
    st.round = cfg.id;
    if (revisit && Array.isArray(st.timeline_archive[cfg.id])) {
      // Back to a round the city has been in: its script as the city left it,
      // so PREV then NEXT never fires the same beat twice (RND-05).
      st.timeline = st.timeline_archive[cfg.id];
      st.timeline_armed_game_s = st.game_clock_s;
    } else {
      this.armTimeline(cfg.id);
    }
    this.roundTimerLoad(cfg.id);
    // THE ROUND IS THE PERIOD (2026-09-28): a new round hands every allowance
    // back — approvals, heals, AGR's hand — and ends the effects that lasted
    // "this round". Upkeep is not charged here; activateRound does that, for
    // the outgoing round, and only when moving on.
    // Once per round (audit 2026-10-13, RND-05): going back, or returning to a
    // round already refreshed, moves the timer and nothing else — no second
    // set of allowances, no second AGR decision, no "next round" consequence
    // landing early, no upgrade finishing on a mis-click.
    if (!revisit) {
      st.rounds_refreshed[cfg.id] = new Date().toISOString();
      this.cycleRefresh({ by: 'round', from: left });
    } else {
      this.log.write('round_revisited', { round: cfg.id, refreshed: false });
    }
    // AI ATTACKS (2026-12-08): a warning belongs to the round it was raised
    // in and is called off by any move; hidden sectors come out free the first
    // time the city enters a round.
    if (left !== cfg.id) this.aiRoundChanged({ refreshed: !revisit });
    if (this.log.setContext) this.log.setContext({ round: cfg.id, phase: this.state.phase });
    this.log.write('round', { round: cfg.id, continuous: true, timer_s: this.state.round_clock.duration_s });
    // The facilitator's own feed says the number too: the round's name in
    // this file is history, and printing it is how a title reaches a screen.
    this.ticker('round', `ROUND ${this.roundOrdinal(cfg.id)}`, { scope: 'admin' });
    this.touch();
    return true;
  }

  /**
   * THE NEW ROUND'S refresh, the one beat where the city's periodic allowances
   * come back. Called by activateRound once the round has changed (2026-09-28)
   * — never by a plain phase change and never by the economy pass itself.
   */
  cycleRefresh({ by = 'cycle', from = null } = {}) {
    // A pending generator upgrade lands first: its crew must be back in the
    // pool, and its new level in place, before anything reads either.
    this.completeGeneratorUpgrades();
    // A restart crew is released on the same beat.
    for (const code of Object.keys(this.state.sectors)) {
      if (this.releaseWorkers(code, 'EMERGENCY_RESTART')) {
        this.log.write('emergency_restart_completed', { sector: code, cycle: this.state.cycle.number });
      }
    }
    // Both counters: the round is the basis, and a stale counter must never be
    // what refuses Transport its next approval.
    this.resetStamps('all', { by });
    this.resetHeals({ by });
    // Bonuses that lasted "until the period ends" end. A freight-slot offer
    // Transport never answered dies with the round it was made in — no gain,
    // no consequence, and no retroactive choice for AGR. Then AGR is dealt
    // again, the consequences scheduled for "the start of the next round"
    // land, and if this is the round the mechanic switches on, AGR is told.
    this.expireRoundEffects();
    // FALSE TELEMETRY (2026-10-06): a phantom alert lives for one round — every one fired in the
    // round that just ended goes now, and the broadcast that answered it leaves the wall.
    this.falseTelemetryRoundEnd();
    // A CITY DECISION notice (2026-10-06) was said when the decision landed; the
    // round change clears it rather than showing the affected table the same
    // decision again. Its scheduled consequences still land below, silently.
    this.agrExpireDecisionNotices();
    this.agrExpireSlotRequests({ reason: 'round_change' });
    // The scenario's round-change switches for unfinished paperwork (Admin ›
    // SETTINGS) were never called by a round change (audit TST-10): a request
    // or heal expires only if its switch is on, and an accepted transfer
    // carries over marked DELAYED.
    this.expirePendingTransfers({ reason: 'round_change', fromRound: from });
    this.agrEnsureOffer({ by });
    this.applyRoundStartEffects();
    this.agrMaybeRaiseNotice();
    this.touch();
  }

  /**
   * ROUND-START EFFECTS. The smallest reusable trigger for "at the start of
   * the next round": a scheduled effect sits in state.effects carrying the
   * round it was made in, and the first round change away from that round
   * fires it once and removes it. A restart of the same round does not count
   * — the round has not changed — so nothing lands early.
   */
  applyRoundStartEffects() {
    for (const e of [...this.state.effects]) {
      if (e.kind !== 'scheduled' || e.apply_at !== 'round_start') continue;
      if (e.scheduled_in_round === this.state.round) continue;
      this.removeEffect(e.id);
      this.agrApplyOne(e.payload, { source: e.source, card: e.card, label: e.label, when: 'round_start' });
    }
  }

  setMode(mode) {
    // The modes the engine knows; anything else is refused, not stored (audit SRV-05).
    if (!['BRIEFING', 'PLAY', 'PAUSED', 'COUNCIL', 'ENDED'].includes(mode)) return false;
    if (mode === 'COUNCIL' && !this.state.council.active) return this.callCouncil();
    if (this.state.mode === 'COUNCIL' && mode !== 'COUNCIL' && this.state.council.active) {
      this.endCouncil('mode changed');
    }
    this.state.mode = mode;
    this.log.write('mode', { mode });
    this.touch();
    return true;
  }

  /**
   * THE ROUND TIMER's controls, admin only. start (= resume) runs the timer
   * from its remaining time and is a no-op while it already runs — a second
   * START is never a second countdown. pause holds the exact time. end stops
   * it at 00:00. add and set move the time by hand, floored at 00:00; while
   * the timer runs they rearm its end time at once. reset loads the round's
   * full length again, READY. 00:00 stops the clock and moves nothing — NEXT
   * ROUND does. Every hand on the round timer writes its own audit line.
   * `which: 'council'` addresses the council sitting's clock instead.
   */
  clock(action, seconds, which = 'round', { reason = null, by = 'facilitator' } = {}) {
    // Seconds from a facilitator frame are checked here, not trusted: a string,
    // NaN or Infinity would leave a timer that never expires (audit 2026-10-13, RND-09).
    if ((action === 'add' || action === 'set') && !(Number.isFinite(Number(seconds)) && Math.abs(Number(seconds)) <= 86400)) {
      return { ok: false, reason: 'invalid_time' };
    }
    if (which === 'council') return this.councilClock(action, seconds, { reason, by });
    // After END every live timer stays stopped (audit 2026-10-13, RND-10).
    if (this.ended) return { ok: false, reason: 'run_ended' };
    const clk = this.state.round_clock;
    const before = this.roundTimerRemaining();
    const stamp = () => new Date().toISOString();
    const stop = (status) => { clk.target_end_at = null; clk.status = status; clk.running = false; };
    // Arm the end time from a remaining time; while the session is frozen the
    // time is held instead, and RESUME arms it then.
    const arm = (remaining) => {
      clk.remaining_s = remaining;
      clk.target_end_at = this.state.paused ? null : this.nowMs + remaining * 1000;
    };
    let already = false;
    if (action === 'start' || action === 'resume') {
      if (clk.status === 'running' || before <= 0) {
        already = true;
      } else {
        clk.status = 'running'; clk.running = true; clk.started = true;
        clk.started_at = stamp(); clk.paused_at = null;
        arm(before);
        // The round has been played from now on, whatever RESET does to its timer later.
        if (!this.state.rounds_played) this.state.rounds_played = {};
        this.state.rounds_played[this.state.round] = this.state.rounds_played[this.state.round] || clk.started_at;
        if (this.state.mode === 'BRIEFING') this.state.mode = 'PLAY';
        // START during a Council called in the briefing: the sitting goes on, and closes into live play.
        if (this.state.mode === 'COUNCIL' && this.state.council.mode_before === 'BRIEFING') this.state.council.mode_before = 'PLAY';
      }
    } else if (action === 'pause') {
      if (clk.status !== 'running') already = true;
      else { clk.remaining_s = before; clk.paused_at = stamp(); stop('paused'); }
    } else if (action === 'end') {
      clk.remaining_s = 0; stop('expired');
    } else if (action === 'add' || action === 'set') {
      const next = Math.max(0, action === 'add' ? before + Number(seconds || 0) : Number(seconds || 0));
      if (clk.status === 'running') {
        if (next > 0) arm(next); else { clk.remaining_s = 0; stop('expired'); }
      } else {
        clk.remaining_s = next;
        if (next === 0) clk.status = 'expired';
        else if (clk.status === 'expired') clk.status = 'paused';
      }
    } else if (action === 'reset') {
      this.roundTimerLoad();
    } else {
      return { ok: false, reason: 'unknown_clock_action' };
    }
    if (already) {
      return { ok: true, which: 'round', action, already: true, before_s: before, remaining_s: clk.remaining_s, running: !!clk.running, status: clk.status };
    }
    this.log.write('clock', { which: 'round', action, seconds: seconds ?? null, remaining_s: Math.ceil(clk.remaining_s), status: clk.status, by, reason });
    const ms = (v) => Math.round(v * 1000);
    const ctx = { by, round: this.state.round, phase: this.state.phase, run_id: this.state.run_id };
    if (action === 'add' || action === 'set') {
      this.log.write('admin_timer_adjust', { ...ctx, action, before_remaining_ms: ms(before), after_remaining_ms: ms(clk.remaining_s), delta_ms: ms(clk.remaining_s - before), reason });
    } else if (action === 'reset') {
      this.log.write('admin_timer_reset', { ...ctx, before_remaining_ms: ms(before), default_remaining_ms: ms(clk.remaining_s), reason });
    } else {
      this.log.write('admin_timer_pause_resume', { ...ctx, action, remaining_ms: ms(clk.remaining_s) });
    }
    this.touch();
    return { ok: true, which: 'round', action, before_s: before, remaining_s: clk.remaining_s, running: !!clk.running, status: clk.status };
  }

  /**
   * THE COUNCIL's clock (2026-09-29): PAUSE holds the exact time, RUN continues
   * from it, ±30 seconds move it (never below 00:00), RESET is the full minute
   * again, END is 00:00 now. Timestamp-based like the round timer, so every
   * screen counts from the same end time.
   */
  councilClock(action, seconds, { reason = null, by = 'facilitator' } = {}) {
    const c = this.state.council;
    const clk = this.state.council_clock;
    if (!c.active) return { ok: false, reason: 'council_not_active' };
    const before = this.councilRemaining();
    const arm = (remaining) => { clk.remaining_s = remaining; clk.target_end_at = this.state.paused ? null : this.nowMs + remaining * 1000; };
    const run = (remaining) => { clk.status = 'running'; clk.running = true; clk.paused_at = null; c.status = 'active'; arm(remaining); };
    const hold = () => { clk.target_end_at = null; clk.status = 'paused'; clk.running = false; clk.paused_at = new Date().toISOString(); c.status = 'paused'; };
    let already = false;
    if (action === 'start' || action === 'resume') {
      if (clk.status === 'running') already = true;
      else if (before > 0) run(before);
      else return { ok: false, reason: 'council_expired', remaining_s: 0, status: clk.status };
    } else if (action === 'pause') {
      if (clk.status !== 'running') already = true;
      else { clk.remaining_s = before; hold(); }
    } else if (action === 'end') {
      if (clk.status === 'expired') already = true;
      else this.councilExpire({ by });
    } else if (action === 'add' || action === 'set') {
      // A sitting is extended before 00:00 or not at all (2026-10-05; Charter
      // Clause 3, "it does not run over"). Once the clock has closed, more
      // Council time is CLOSE COUNCIL and a fresh CALL COUNCIL, which the log
      // counts as a second sitting — otherwise "before the close of the
      // sitting", which is what the Continuity Order deadline hangs on, would
      // mean whatever the last person to press +0:30 wanted it to mean.
      if (clk.status === 'expired') return { ok: false, reason: 'council_expired', remaining_s: 0, status: clk.status };
      const next = Math.max(0, action === 'add' ? before + Number(seconds || 0) : Number(seconds || 0));
      if (next === 0) this.councilExpire({ by });
      else if (clk.status === 'running') arm(next);
      else clk.remaining_s = next;                             // held: the new time waits for RUN
    } else if (action === 'reset') {
      // The same rule by the other button: RESET re-arms a sitting that is
      // still open. It does not reopen one that has closed.
      if (clk.status === 'expired') return { ok: false, reason: 'council_expired', remaining_s: 0, status: clk.status };
      const len = this.councilLength();
      clk.duration_s = len;
      c.warned_30 = false;
      if (clk.status === 'paused') clk.remaining_s = len; else run(len);
    } else {
      return { ok: false, reason: 'unknown_clock_action' };
    }
    if (!already) this.log.write('clock', { which: 'council', action, seconds: seconds ?? null, remaining_s: Math.ceil(clk.remaining_s), status: clk.status, by, reason });
    this.touch();
    return { ok: true, which: 'council', action, already, before_s: before, remaining_s: clk.remaining_s, running: !!clk.running, status: clk.status };
  }

  /**
   * ROUND OUTPUT (2026-09-18). A producing sector — POW, WTR — generates its
   * own output once a round by pressing the button; the stock lands in its
   * real inventory at once, and never on COM's board. Brownout, DARK, core
   * output and a supply delay shape the amount exactly as they shaped the
   * old automatic production. The stamp lives on the sector, so a refresh,
   * a reconnect or a restart cannot hand out a second output.
   */
  // -- TRN EMERGENCY MOVEMENT (P1) --------------------------------------------
  /*
   * One approval a round beyond the limit, paid for in Transport's own health.
   * The cost is what keeps the bottleneck honest: a table that spends it is
   * choosing this delivery over its own condition, and has to say so first.
   */

  trnEmergencyConfig() {
    const c = this.cfg.trn_emergency_movement || {};
    return c.enabled === false ? null : c;
  }

  trnEmergencyView() {
    const cfg = this.trnEmergencyConfig();
    const trn = this.state.sectors.TRN;
    if (!cfg || !trn) return null;
    const used = trn.emergency_movement_round === this.periodKey();
    const cost = Number(cfg.health_cost) || 5;
    return {
      // Not spent this round, and Transport can pay without going dark (ECO-16).
      available: !used && trn.status !== 'DARK' && Number(trn.integrity) > cost,
      // …and usable now: the regular approvals are spent.
      ready: !used && trn.status !== 'DARK' && Number(trn.integrity) > cost && this.stampsUsed() >= this.trnCapacity(),
      regular_left: Math.max(0, this.trnCapacity() - this.stampsUsed()),
      used_this_round: used,
      health_cost: Number(cfg.health_cost) || 5,
      trn_health: Math.round(trn.integrity),
      health_after: Math.max(0, Math.round(trn.integrity) - (Number(cfg.health_cost) || 5)),
    };
  }

  /**
   * Spend the valve on one transfer. Charged first and only once: if the
   * approval that follows is refused for some other reason, the health is
   * already gone, so the check order below puts every other refusal first.
   */
  useEmergencyMovement(id, { by = 'TRN' } = {}) {
    const cfg = this.trnEmergencyConfig();
    if (!cfg) return { ok: false, reason: 'emergency_movement_disabled' };
    const view = this.trnEmergencyView();
    if (!view.available) return { ok: false, reason: view.used_this_round ? 'emergency_used_this_round' : 'trn_unavailable' };
    const t = this.findTransfer(id);
    if (!t) return { ok: false, reason: 'unknown_transfer' };
    // The valve is the approval BEYOND the limit: while a regular one is left it
    // is not needed, and it never spends Transport's last Health — a delivery
    // approved by a Transport that the cost just switched off is not one (ECO-16).
    if (this.stampsUsed() < this.trnCapacity()) return { ok: false, reason: 'regular_approvals_left' };
    if (Number(this.state.sectors.TRN.integrity) <= (Number(cfg.health_cost) || 5)) return { ok: false, reason: 'trn_health_too_low' };

    // Everything the ordinary approval would refuse for, checked BEFORE the
    // health is spent — the valve buys capacity, not a pass on the rules.
    const dry = this.approveTransfer(id, { by, dryRunCapacity: true });
    if (!dry.ok) return dry;

    const trn = this.state.sectors.TRN;
    const cost = Number(cfg.health_cost) || 5;
    const before = Math.round(trn.integrity);
    this.setIntegrity('TRN', trn.integrity - cost);
    trn.emergency_movement_round = this.periodKey();

    const res = this.approveTransfer(id, { by, bypassCapacity: true });
    this.log.write('trn_emergency_movement_used', {
      transfer: id, by, health_cost: cost, health_before: before,
      health_after: Math.round(this.state.sectors.TRN.integrity),
      round: this.state.round, approved: !!res.ok, reason: res.ok ? null : res.reason,
    });
    this.ticker('transfer', `TRN EMERGENCY MOVEMENT — ${cost} HEALTH`);
    this.touch();
    return { ...res, emergency: true, health_cost: cost, trn_health: Math.round(this.state.sectors.TRN.integrity) };
  }

  // -- BROWNOUT: ONE THING STAYS STANDING (P1) --------------------------------
  /*
   * A brownout takes the same things it always did. What it now also does is
   * ask the sector which one of them to keep. Every option is written against
   * a penalty this engine really applies, so the choice is a trade-off rather
   * than a menu: the crew brownout holds back, the output it halves, TRN's
   * single approval, COM's telemetry, and the slow bleed under all of them.
   */

  brownoutPreserveConfig() {
    const c = this.cfg.brownout_preserve || {};
    return c.enabled === false ? null : c;
  }

  /** The options this sector may choose between, or [] when it has none. */
  brownoutOptions(code) {
    const cfg = this.brownoutPreserveConfig();
    if (!cfg) return [];
    const o = cfg.options || {};
    return o[code] || o.default || [];
  }

  /** Is `fn` in force for this sector right now? Only ever true in brownout. */
  preserving(code, fn) {
    const s = this.state.sectors[code];
    return !!s && s.status === 'BROWNOUT' && s.preserved_function === fn;
  }

  brownoutView(code) {
    const s = this.state.sectors[code];
    const cfg = this.brownoutPreserveConfig();
    if (!s || !cfg || s.status !== 'BROWNOUT') return null;
    const labels = cfg.labels || {};
    return {
      chosen: s.preserved_function,
      options: this.brownoutOptions(code).map((id) => ({ id, label: labels[id] || id })),
    };
  }

  /**
   * The sector picks, once per brownout. Changing it mid-brownout is allowed —
   * the situation changes, and a locked-in wrong guess is the kind of trap this
   * whole brief exists to remove.
   */
  chooseBrownoutFunction(code, fn, { by = code } = {}) {
    const s = this.state.sectors[code];
    if (!s) return { ok: false, reason: 'unknown_sector' };
    if (s.status !== 'BROWNOUT') return { ok: false, reason: 'not_in_brownout' };
    const allowed = this.brownoutOptions(code);
    if (!allowed.includes(fn)) return { ok: false, reason: 'invalid_function', options: allowed };
    const before = s.preserved_function;
    s.preserved_function = fn;
    this.log.write('brownout_function_selected', { sector: code, function: fn, previous: before, by, round: this.state.round });
    this.ticker('status', `${code} PRESERVES ${fn.replace('PRESERVE_', '')}`, { scope: 'admin' });
    this.touch();
    return { ok: true, chosen: fn, view: this.brownoutView(code) };
  }

  // -- THE PRESSURE REGULATOR (P0) --------------------------------------------
  /*
   * AMBER is the target: stretched, still deciding. These are the levers for
   * getting back to it from RED, and none of them fires on its own — the
   * facilitator keeps the judgement, and every use is logged with a reason so
   * the debrief can separate what a team did from what it was given.
   */

  decayFrozen() {
    const p = this.state.pressure || {};
    return Number(p.decay_freeze_until_s || 0) > Number(this.state.game_clock_s || 0);
  }

  /** What the console shows about the regulator right now. */
  pressureView() {
    const p = this.state.pressure || {};
    const left = Math.max(0, Number(p.decay_freeze_until_s || 0) - Number(this.state.game_clock_s || 0));
    return {
      faults_paused: !!p.faults_paused,
      decay_frozen: this.decayFrozen(),
      decay_freeze_remaining_s: Math.round(left),
      trn_capacity: this.trnCapacity(),
      trn_capacity_granted: this.state.effects.filter((e) => e.kind === 'trn_capacity').reduce((a, e) => a + (Number(e.delta) || 0), 0),
      next_scheduled_in_s: this.state.scheduled.length
        ? Math.max(0, Math.round(this.state.scheduled[0].at_s - (this.state.game_clock_s || 0)))
        : null,
    };
  }

  /**
   * One door for every relief action, so one event type covers them all and
   * nothing can be granted without saying why.
   */
  pressureRelief(kind, payload = {}, { by = 'facilitator', reason = '' } = {}) {
    const p = this.state.pressure;
    let detail = null;

    switch (String(kind)) {
      case 'pause_faults':
      case 'resume_faults': {
        p.faults_paused = kind === 'pause_faults';
        detail = { faults_paused: p.faults_paused };
        this.ticker('event', `FAULT INJECTION ${p.faults_paused ? 'HELD' : 'RESUMED'}`, { scope: 'admin' });
        break;
      }
      case 'freeze_decay': {
        const secs = Math.max(0, Math.round(Number(payload.seconds) || 0));
        if (!secs) return { ok: false, reason: 'seconds_required' };
        p.decay_freeze_until_s = Number(this.state.game_clock_s || 0) + secs;
        detail = { seconds: secs, until_s: p.decay_freeze_until_s };
        this.ticker('event', `HEALTH DECAY FROZEN FOR ${secs}s`, { scope: 'admin' });
        break;
      }
      case 'trn_capacity': {
        const delta = Math.round(Number(payload.delta) || 1);
        if (delta === 0) return { ok: false, reason: 'delta_required' };
        const e = this.addEffect({
          kind: 'trn_capacity', delta, expires: 'round', round: this.periodKey(),
          label: `FACILITATOR +${delta} APPROVAL`, source: 'pressure_relief',
        });
        detail = { delta, effect_id: e.id, capacity_now: this.trnCapacity() };
        this.ticker('transfer', `TRN CAPACITY +${delta} THIS ROUND`, { scope: 'admin' });
        break;
      }
      case 'delay_inject': {
        const secs = Math.max(0, Math.round(Number(payload.seconds) || 60));
        const next = this.state.scheduled[0];
        if (!next) return { ok: false, reason: 'nothing_scheduled' };
        next.at_s += secs;
        this.state.scheduled.sort((a, b) => a.at_s - b.at_s);
        detail = { seconds: secs, id: next.id, kind: next.kind, at_s: next.at_s };
        this.ticker('event', `NEXT INJECT DELAYED ${secs}s`, { scope: 'admin' });
        break;
      }
      case 'hold_fault': {
        // There are no per-fault deadlines in this engine — decay is the only
        // clock a fault has — so the equivalent relief is to stop its bleed.
        const f = this.findFault(String(payload.sector || '').toUpperCase(), String(payload.fault_code || '').toUpperCase());
        if (!f) return { ok: false, reason: 'unknown_fault' };
        f.paused = true;
        detail = { sector: payload.sector, fault_code: payload.fault_code, paused: true };
        this.ticker('fault', `${payload.fault_code} DECAY HELD`, { scope: 'admin' });
        break;
      }
      case 'agr_recovery_card': {
        const cats = payload.categories || ['health', 'workforce'];
        const r = this.agrGrantFromCategories(cats, { by });
        if (!r.ok) return r;
        detail = { card: r.card, categories: cats };
        break;
      }
      default:
        return { ok: false, reason: 'unknown_relief' };
    }

    this.log.write('facilitator_pressure_relief', {
      kind, by, reason, round: this.state.round, phase: this.state.phase, ...detail,
    });
    this.touch();
    return { ok: true, kind, ...detail, pressure: this.pressureView() };
  }

  /**
   * Put one recovery-shaped card into AGR's hand. The pools are balanced
   * properly in P1; this only guarantees the facilitator can hand one over.
   */
  agrGrantFromCategories(categories, { by = 'facilitator' } = {}) {
    const agr = this.state.agr;
    if (!agr) return { ok: false, reason: 'no_agr' };
    const pool = this.agrPool().filter((c) => c.enabled && categories.includes(c.category)
      && !(agr.offered || []).some((o) => (o.id || o) === c.id));
    if (!pool.length) return { ok: false, reason: 'no_card_available' };
    const card = pool[0];
    agr.offered = [...(agr.offered || []), card];
    this.log.write('agr_card_granted', { card: card.id, category: card.category, by });
    this.ticker('event', `AGR GRANTED ${card.title}`, { scope: 'admin' });
    this.touch();
    return { ok: true, card: card.id };
  }

  // -- EMERGENCY SHUTDOWN / RESTART (P0) --------------------------------------
  /*
   * Zero health used to be the end of a table's game: no repair, no output, no
   * approvals, no healing, and no way up. The status itself is unchanged — the
   * wall still says DARK / OFFLINE — but the sector now has one route back that
   * costs enough to be a real decision and leaves it at CRITICAL, not healthy.
   */

  emergencyRestartConfig() {
    const c = this.cfg.emergency_restart || {};
    return c.enabled === false ? null : c;
  }

  /** Everything the console needs to offer the restart, and the reducer checks. */
  emergencyRestartView(code) {
    const cfg = this.emergencyRestartConfig();
    const s = this.state.sectors[code];
    if (!cfg || !s) return null;
    if (s.status !== 'DARK') return null;
    const cost = cfg.cost || {};
    const workers = Number(cfg.workers) || 0;
    const available = this.availableWorkers(s);
    const short = {};
    for (const [k, v] of Object.entries(cost)) {
      const have = Number(s.inventory[k]) || 0;
      if (have < v) short[k] = v - have;
    }
    const running = Number((s.workforce.committed || {}).EMERGENCY_RESTART) || 0;
    const blockers = [];
    if (running) blockers.push('restart_running');
    if (Object.keys(short).length) blockers.push('insufficient_stock');
    if (available < workers) blockers.push('insufficient_crew');
    return {
      cost: { ...cost },
      workers_required: workers,
      workers_available: available,
      health_after: Number(cfg.health_after) || 20,
      short,
      running: running > 0,
      can_start: blockers.length === 0,
      blockers,
    };
  }

  /**
   * Pay, and the lights come back at the floor of CRITICAL. The crew stays on
   * the restart until the round ends — the work is not over when the power is
   * on — so the sector comes back able to act, but not able to do everything.
   */
  emergencyRestart(code, { by = code } = {}) {
    const cfg = this.emergencyRestartConfig();
    if (!cfg) return { ok: false, reason: 'restart_disabled' };
    const s = this.state.sectors[code];
    if (!s) return { ok: false, reason: 'unknown_sector' };
    if (s.status !== 'DARK') return { ok: false, reason: 'not_shut_down' };
    const view = this.emergencyRestartView(code);
    if (!view.can_start) return { ok: false, reason: view.blockers[0], blockers: view.blockers, view };

    const crew = this.commitWorkers(code, 'EMERGENCY_RESTART', view.workers_required);
    if (!crew.ok) return { ok: false, reason: crew.reason, available: crew.available };
    for (const [k, v] of Object.entries(view.cost)) {
      s.inventory[k] = Math.max(0, (Number(s.inventory[k]) || 0) - v);
    }
    // A sector the facilitator switched DARK by hand is switched back on by the
    // restart it paid for: the override goes, or the sector would stay under
    // its curtain with the bill paid (audit 2026-10-13, ECO-02).
    if (s.status_override === 'DARK') {
      s.status_override = null;
      s.brownout_by = null;
      this.log.write('status_override_cleared', { sector: code, by: 'emergency_restart', was: 'DARK' });
    }
    // The floor is set by config, and the status word follows from it as it
    // does for every other health change — no special-case state. A restart
    // never lowers Health: a sector forced DARK at 100 comes back at 100.
    this.setIntegrity(code, Math.max(Number(s.integrity) || 0, view.health_after));

    this.log.write('emergency_restart', {
      sector: code, by, cost: { ...view.cost }, workers_committed: view.workers_required,
      integrity_after: this.state.sectors[code].integrity, status_after: this.state.sectors[code].status,
      round: this.state.round,
    });
    this.ticker('status', `${code} EMERGENCY RESTART — BACK AT ${view.health_after}%`);
    this.touch();
    return {
      ok: true, integrity: this.state.sectors[code].integrity,
      status: this.state.sectors[code].status, workers_committed: view.workers_required,
    };
  }

  // -- GENERATORS (P0) ------------------------------------------------------------
  /*
   * A generator has an installed LEVEL. The level sets the base output; every
   * existing modifier still applies on top of it, so a brownout still halves a
   * Level 4 generator and POW still scales with the core. Upgrading is optional
   * — Level 2 is the production the scenario always had.
   *
   * An upgrade is not a gamble. It cannot fail, it cannot skip a level, and it
   * cannot start unless everything it needs is present. What it costs is Parts,
   * which are gone, and workers, who are held until the round ends.
   */

  generatorConfig() {
    const g = this.cfg.generator_upgrades || {};
    return g.enabled === false ? null : g;
  }

  /**
   * The sector's generator, or null. This is a READ — the projections call it
   * on every frame — so it never writes. initGenerators() does the building.
   */
  generatorFor(code) {
    const cfg = this.generatorConfig();
    const s = this.state.sectors[code];
    if (!cfg || !s) return null;
    if (!(cfg.sectors || []).includes(code)) return null;
    return s.generator || null;
  }

  /**
   * Give every generator sector a generator. Called once with the run and once
   * on restore, and safe to call again: it fills only what is missing, so a
   * scenario that turns generators on mid-run picks them up without a reset.
   */
  initGenerators() {
    const cfg = this.generatorConfig();
    if (!cfg) return 0;
    let made = 0;
    for (const code of cfg.sectors || []) {
      const s = this.state.sectors[code];
      if (!s || s.generator) continue;
      s.generator = {
        level: Number(cfg.start_level) || 2,
        upgrade_used_round: null,
        pending: null,
        confirmation: null,
      };
      made += 1;
    }
    return made;
  }

  generatorLevelInfo(level) {
    const cfg = this.generatorConfig();
    if (!cfg) return null;
    return (cfg.levels || []).find((l) => Number(l.level) === Number(level)) || null;
  }

  /** The cost row for reaching `toLevel`, or null when there is no such step. */
  generatorUpgradeCost(toLevel) {
    const cfg = this.generatorConfig();
    if (!cfg) return null;
    return (cfg.costs || []).find((c) => Number(c.to_level) === Number(toLevel)) || null;
  }

  /** Which sector must confirm support before `code` may reach `toLevel`. */
  generatorSupportFrom(code, toLevel) {
    const cost = this.generatorUpgradeCost(toLevel);
    const map = cost && cost.support_from;
    return (map && map[code]) || null;
  }

  /** The base a generator sector produces at its installed level. */
  generatorProduction(sector) {
    const g = sector && sector.generator ? sector.generator : null;
    if (!g) return null;
    const info = this.generatorLevelInfo(g.level);
    if (!info) return null;
    const keys = Object.keys(sector.production || {});
    if (keys.length !== 1) return null;   // only a single-line generator
    return { [keys[0]]: Number(info.output) || 0 };
  }

  /** Is the round far enough along for upgrades to be offered at all? */
  generatorUpgradesOpen() {
    const cfg = this.generatorConfig();
    if (!cfg) return false;
    const from = cfg.enabled_from_round;
    if (!from) return true;
    const ids = (this.rounds.rounds || []).map((r) => r.id);
    const i = ids.indexOf(this.state.round);
    const j = ids.indexOf(from);
    return i >= 0 && j >= 0 ? i >= j : true;
  }

  /**
   * Everything a screen needs to show the upgrade decision before it is taken,
   * and everything `startGeneratorUpgrade` will check. One source, so what the
   * console promises and what the reducer enforces cannot drift apart.
   */
  generatorView(code) {
    const g = this.generatorFor(code);
    if (!g) return null;
    const s = this.state.sectors[code];
    const cfg = this.generatorConfig();
    const info = this.generatorLevelInfo(g.level);
    const toLevel = g.level + 1;
    const next = this.generatorLevelInfo(toLevel);
    const cost = this.generatorUpgradeCost(toLevel);
    const supportFrom = this.generatorSupportFrom(code, toLevel);
    const available = this.availableWorkers(s);
    const parts = Number(s.inventory.parts) || 0;
    const usedThisRound = g.upgrade_used_round === this.state.round;
    const confirmed = !!(g.confirmation && g.confirmation.from === supportFrom && g.confirmation.round === this.state.round);

    const blockers = [];
    if (!this.generatorUpgradesOpen()) blockers.push('not_open_yet');
    if (s.status === 'DARK') blockers.push('sector_dark');
    if (g.pending) blockers.push('upgrade_pending');
    if (usedThisRound) blockers.push('used_this_round');
    if (!next || !cost) blockers.push('at_maximum');
    if (cost && parts < cost.parts) blockers.push('insufficient_parts');
    if (cost && available < cost.workers) blockers.push('insufficient_crew');
    if (supportFrom && !confirmed) blockers.push('missing_support');

    return {
      level: g.level,
      level_name: info ? info.name : null,
      max_level: Number(cfg.max_level) || 5,
      output_now: info ? info.output : null,
      next_level: next ? next.level : null,
      next_level_name: next ? next.name : null,
      output_next: next ? next.output : null,
      parts_required: cost ? cost.parts : null,
      workers_required: cost ? cost.workers : null,
      parts_available: parts,
      workers_available: available,
      workers_after: g.pending || !cost ? available : Math.max(0, available - cost.workers),
      used_this_round: usedThisRound,
      support_from: supportFrom,
      support_label: supportFrom ? (cfg.support_labels || {})[code] || null : null,
      support_confirmed: supportFrom ? confirmed : null,
      completes: 'END OF CURRENT ROUND',
      cancel_parts_lost: Number(cfg.cancel_parts_lost) || 1,
      can_start: blockers.length === 0,
      blockers,
      pending: g.pending ? { ...g.pending } : null,
    };
  }

  /**
   * The other sector signs off on the Level 5 step. It is an authorisation,
   * not a resource: it costs the supporter nothing but a decision, and it is
   * good for the round it was given in.
   */
  confirmGeneratorSupport(forCode, { by = 'facilitator' } = {}) {
    const g = this.generatorFor(forCode);
    if (!g) return { ok: false, reason: 'no_generator' };
    const toLevel = g.level + 1;
    const from = this.generatorSupportFrom(forCode, toLevel);
    if (!from) return { ok: false, reason: 'support_not_required' };
    const supporter = this.state.sectors[from];
    if (!supporter || supporter.status === 'DARK') return { ok: false, reason: 'supporter_unavailable' };
    g.confirmation = { from, round: this.state.round, at: new Date().toISOString(), by };
    this.log.write('generator_support_confirmed', { sector: forCode, from, to_level: toLevel, by, round: this.state.round });
    this.ticker('event', `${from} confirms support for ${forCode} generator L${toLevel}`, { scope: 'admin' });
    this.touch();
    return { ok: true, confirmation: { ...g.confirmation } };
  }

  startGeneratorUpgrade(code, { by = code } = {}) {
    const g = this.generatorFor(code);
    if (!g) return { ok: false, reason: 'no_generator' };
    const view = this.generatorView(code);
    if (!view.can_start) {
      return { ok: false, reason: view.blockers[0], blockers: view.blockers, view };
    }
    const s = this.state.sectors[code];
    const toLevel = view.next_level;
    const cost = this.generatorUpgradeCost(toLevel);

    // Parts go now and are not refundable in full; workers are held, not spent.
    const crew = this.commitWorkers(code, 'GENERATOR_UPGRADE', cost.workers);
    if (!crew.ok) return { ok: false, reason: crew.reason, available: crew.available };
    s.inventory.parts = Math.max(0, (Number(s.inventory.parts) || 0) - cost.parts);

    g.pending = {
      from_level: g.level,
      to_level: toLevel,
      parts_spent: cost.parts,
      workers_committed: cost.workers,
      started_round: this.state.round,
      started_at: new Date().toISOString(),
      required_support: view.support_from,
      support_confirmed: !!view.support_confirmed,
      by,
    };
    g.upgrade_used_round = this.state.round;
    g.confirmation = null;   // the authorisation is spent on this upgrade

    this.log.write('generator_upgrade_started', {
      sector: code, by, from_level: g.level, to_level: toLevel,
      parts_spent: cost.parts, workers_committed: cost.workers,
      round: this.state.round, support_from: view.support_from,
      workers_available_after: this.availableWorkers(s),
    });
    this.ticker('event', `${code} generator upgrade started — L${g.level} → L${toLevel}`, { scope: 'admin' });
    this.touch();
    return { ok: true, pending: { ...g.pending }, view: this.generatorView(code) };
  }

  /**
   * Cancelling returns the crew at once and all but one Part: the sunk work.
   * The round's single upgrade opportunity comes back — a team that changes its
   * mind early should not also lose the round.
   */
  cancelGeneratorUpgrade(code, { by = code } = {}) {
    const g = this.generatorFor(code);
    if (!g || !g.pending) return { ok: false, reason: 'no_pending_upgrade' };
    const cfg = this.generatorConfig();
    const s = this.state.sectors[code];
    const p = g.pending;
    const lost = Math.min(Number(cfg.cancel_parts_lost) || 1, p.parts_spent);
    const refund = Math.max(0, p.parts_spent - lost);

    const released = this.releaseWorkers(code, 'GENERATOR_UPGRADE');
    s.inventory.parts = (Number(s.inventory.parts) || 0) + refund;
    g.pending = null;
    if (cfg.cancel_returns_round_slot !== false) g.upgrade_used_round = null;

    this.log.write('generator_upgrade_cancelled', {
      sector: code, by, from_level: p.from_level, to_level: p.to_level,
      parts_refunded: refund, parts_lost: lost, workers_released: released,
      round: this.state.round, slot_returned: cfg.cancel_returns_round_slot !== false,
    });
    this.ticker('event', `${code} generator upgrade cancelled — ${lost} part lost`, { scope: 'admin' });
    this.touch();
    return { ok: true, parts_refunded: refund, parts_lost: lost, workers_released: released, view: this.generatorView(code) };
  }

  /**
   * Round end. A pending upgrade lands: the level goes up by exactly one, the
   * crew comes back, the Parts stay spent. Called from setRound before the
   * per-round allowances reset, so the new level is in place for the round
   * that is starting and the upgrade slot is fresh.
   */
  completeGeneratorUpgrades() {
    const cfg = this.generatorConfig();
    if (!cfg) return [];
    const done = [];
    for (const code of cfg.sectors || []) {
      const g = this.generatorFor(code);
      if (!g || !g.pending) continue;
      const p = g.pending;
      const max = Number(cfg.max_level) || 5;
      g.level = Math.min(max, p.from_level + 1);
      g.pending = null;
      const released = this.releaseWorkers(code, 'GENERATOR_UPGRADE');
      this.log.write('generator_upgrade_completed', {
        sector: code, from_level: p.from_level, to_level: g.level,
        parts_spent: p.parts_spent, workers_released: released,
        started_round: p.started_round, completed_round: this.state.round,
      });
      const info = this.generatorLevelInfo(g.level);
      this.ticker('event', `${code} generator now L${g.level}${info ? ` ${info.name}` : ''}`);
      done.push({ sector: code, level: g.level });
    }
    if (done.length) this.touch();
    return done;
  }

  /**
   * A named fault or a facilitator event can knock a generator down, by one
   * level at a time and never below the floor. Nothing else may move the level.
   */
  damageGeneratorLevel(code, { reason = 'event', by = 'facilitator' } = {}) {
    const g = this.generatorFor(code);
    if (!g) return { ok: false, reason: 'no_generator' };
    const cfg = this.generatorConfig();
    const floor = Number(cfg.min_level) || 1;
    if (g.level <= floor) return { ok: false, reason: 'at_minimum', level: g.level };
    const before = g.level;
    g.level = before - 1;
    const info = this.generatorLevelInfo(g.level);
    this.log.write('generator_level_damaged', { sector: code, from_level: before, to_level: g.level, reason, by });
    this.ticker('status', `${code} generator damaged — L${before} → L${g.level}`);
    this.touch();
    return { ok: true, from_level: before, to_level: g.level, level_name: info ? info.name : null };
  }

  generateOutput(code, { by = code } = {}) {
    const s = this.state.sectors[code];
    if (!s) return { ok: false, reason: 'unknown_sector' };
    if (by !== code && by !== 'facilitator') return { ok: false, reason: 'not_your_sector' };
    if (!Object.keys(s.production || {}).length) return { ok: false, reason: 'no_output' };
    if (this.cfg.round_output_manual === false) return { ok: false, reason: 'output_automatic' };
    if (this.frozen) return { ok: false, reason: 'frozen' };
    if (s.status === 'DARK') return { ok: false, reason: 'sector_dark' };
    if (s.round_output && s.round_output.round === this.periodKey()) {
      return { ok: false, reason: 'already_generated', round_output: { ...s.round_output } };
    }
    const added = economy.productionFor(this, s);
    if (!Object.values(added).some((v) => v > 0)) return { ok: false, reason: 'no_output_now' };
    const auto = !!this.cfg.auto_economy;
    if (auto) for (const [k, v] of Object.entries(added)) s.inventory[k] = (s.inventory[k] || 0) + v;
    s.round_output = { round: this.periodKey(), added, at: new Date().toISOString(), by };
    this.refreshStatus(s);
    const text = Object.entries(added).map(([k, v]) => `+${v} ${k}`).join(' ');
    this.log.write('round_output', { sector: code, round: this.state.round, added, by, moved: auto });
    this.ticker('output', `${code} generated ${text}`, { scope: code });
    this.touch();
    return { ok: true, sector: code, round: this.state.round, added, moved: auto };
  }

  /**
   * The economy pass by hand: PROCESS UPKEEP NOW charges every sector's upkeep
   * off schedule. The cycle clock is gone (2026-09-28), so the old timer's
   * other actions are refused.
   */
  cycleControl(action) {
    if (action === 'process') return economy.processCycle(this);
    this.log.write('cycle_clock', { action, refused: 'no_cycle_clock' });
    return null;
  }

  /** PAUSE freezes every timer; RESUME continues from the exact remaining times. */
  pause() {
    if (this.state.paused) return false;
    // A running round timer holds its exact time while the session is frozen…
    const clk = this.state.round_clock;
    if (clk.status === 'running') { clk.remaining_s = this.roundTimerRemaining(); clk.target_end_at = null; }
    // …and so does a running Council clock.
    const cc = this.state.council_clock;
    if (cc && cc.status === 'running') { cc.remaining_s = this.councilRemaining(); cc.target_end_at = null; }
    // …and so does an AI warning (2026-12-08).
    this.aiHold();
    this.state.paused = true;
    this.log.write('pause', { on: true });
    this.log.write('admin_timer_pause_resume', { action: 'session_pause', remaining_ms: Math.round(this.state.round_clock.remaining_s * 1000), round: this.state.round, phase: this.state.phase, run_id: this.state.run_id });
    this.ticker('pause', 'SIMULATION PAUSED');
    this.touch();
    return true;
  }

  resume() {
    if (!this.state.paused) return false;
    this.state.paused = false;
    // …and gets a fresh end time from that remaining time when the session resumes.
    const clk = this.state.round_clock;
    if (clk.status === 'running') clk.target_end_at = this.nowMs + clk.remaining_s * 1000;
    const cc = this.state.council_clock;
    if (cc && cc.status === 'running') cc.target_end_at = this.nowMs + cc.remaining_s * 1000;
    this.log.write('pause', { on: false });
    this.log.write('admin_timer_pause_resume', { action: 'session_resume', remaining_ms: Math.round(this.state.round_clock.remaining_s * 1000), round: this.state.round, phase: this.state.phase, run_id: this.state.run_id });
    this.ticker('pause', 'SIMULATION RESUMED');
    this.touch();
    return true;
  }

  // The BREATHER is gone (continuous gameflow, 2026-09-21). Live play holds no
  // scheduled rest: pressure is eased by injecting less, never by stopping the
  // city. The one full stop is pause() above, and it is an emergency.

  // -- effects ----------------------------------------------------------------

  hasEffect(kind, target = null) {
    return this.state.effects.some((e) => e.kind === kind && (target === null || e.target === target || e.target === 'ALL'));
  }

  addEffect(effect) {
    const e = { id: this.id('E'), ...effect };
    this.state.effects.push(e);
    this.log.write('effect_started', { ...e });
    this.touch();
    return e;
  }

  removeEffect(id) {
    const i = this.state.effects.findIndex((e) => e.id === id);
    if (i < 0) return false;
    const [e] = this.state.effects.splice(i, 1);
    this.log.write('effect_ended', { id: e.id, kind: e.kind, target: e.target });
    // A temporary crew leaving takes nobody's commitment with it: whatever was
    // committed beyond the real crew is trimmed on every path out, not only on
    // DEACTIVATE (audit EVT-03).
    if (e.kind === 'extra_workers' && e.target && this.sectorOf(e.target)) this.reconcileCommitments(e.target);
    // A City Event's effect ending is a fact the debrief wants by name (2026-10-06).
    if (e.source === 'city_event') this.cityEventEffectEnded(e);
    this.touch();
    return true;
  }

  /** Effects that last a number of rounds: one is spent by each economy pass. */
  expireCycleEffects() {
    for (const e of [...this.state.effects]) {
      if (e.cycles_remaining === undefined) continue;
      e.cycles_remaining -= 1;
      if (e.cycles_remaining <= 0) this.removeEffect(e.id);
    }
  }

  /**
   * COM's sensors. Hard-blind (DARK, or a comms blackout effect) hides
   * everything; a brownout with lose_telemetry hides the foreign fault feed,
   * while intelligence items follow their own hidden_in_brownout flag.
   */
  comHardBlind() {
    const com = this.state.sectors.COM;
    if (!com) return false;
    return com.status === 'DARK' || this.hasEffect('com_blind');
  }

  comBlind() {
    const com = this.state.sectors.COM;
    if (!com) return false;
    if (this.comHardBlind()) return true;
    if (this.preserving('COM', 'PRESERVE_INTELLIGENCE')) return false;
    return com.status === 'BROWNOUT' && !!economy.brownoutEffects(this.cfg, 'COM').lose_telemetry;
  }

  // -- the tick ---------------------------------------------------------------

  /**
   * Decay, clocks and countdowns. The emergency pause, BRIEFING and the end freeze
   * everything except the lockout timer — a locked console still unlocks.
   */
  tick(elapsedMs, nowMs = null) {
    const secs = elapsedMs / 1000;
    const frozen = this.frozen;
    // The engine's wall clock moves whether or not the city does. The server
    // hands it the real time so nothing accumulates; a test drives it by ticks.
    if (!Number.isFinite(this.nowMs)) this.nowMs = Date.now();
    this.nowMs = Number.isFinite(nowMs) ? nowMs : this.nowMs + elapsedMs;

    for (const sector of Object.values(this.state.sectors)) {
      const brown = sector.status === 'BROWNOUT' ? economy.brownoutEffects(this.cfg, sector.code) : null;

      for (const fault of sector.faults) {
        if (fault.resolved) continue;
        if (fault.locked_until_s > 0) {
          fault.locked_until_s = Math.max(0, fault.locked_until_s - secs);
          if (fault.locked_until_s === 0) this.touch();
        }
        if (frozen) continue;
        if (!fault.paused && !this.decayFrozen() && fault.decay_per_min > 0 && sector.status !== 'DARK') {
          // A stabilisation reward halves or pauses this fault's bleed until the round ends.
          sector.integrity = Math.max(0, sector.integrity - (fault.decay_per_min * this.decayMultiplier(fault) * secs) / 60);
        }
      }

      if (!frozen) {
        // Brownout sectors bleed slowly even with no active fault (spec §3.6).
        if (brown && !this.preserving(sector.code, 'PRESERVE_SYSTEMS')) {
          sector.integrity = Math.max(0, sector.integrity - (Number(brown.decay_per_min ?? 0) * secs) / 60);
        }
      }
      this.refreshStatus(sector);
    }

    // A Council called during the briefing keeps the city frozen, but its own
    // clock still counts down and stops at 00:00.
    if (frozen && this.state.mode === 'COUNCIL' && this.state.council.active) this.tickCouncil();

    if (!frozen) {
      this.state.game_clock_s += secs;
      rewards.tickEffects(this, secs);   // v17.3: stabilisation runs on game time, 90 s or 60 s

      // THE ROUND TIMER is measured from its end time, never by subtraction,
      // so a late or early tick cannot make it drift. At 00:00 it stops,
      // marks itself EXPIRED, says so once and moves nothing else.
      const clk = this.state.round_clock;
      if (clk.status === 'running') {
        clk.remaining_s = Math.max(0, (Number(clk.target_end_at) - this.nowMs) / 1000);
        if (clk.remaining_s === 0) {
          clk.target_end_at = null; clk.status = 'expired'; clk.running = false;
          this.log.write('round_timer_expired', { round: this.state.round, duration_s: clk.duration_s, game_clock_s: Math.round(this.state.game_clock_s) });
          this.ticker('round', 'ROUND ' + this.roundOrdinal() + ' TIME IS UP');
          this.sting('alert');
          this.touch();
        }
      }
      if (this.state.council.active) this.tickCouncil();

      // Timed effects (a STABILISER, a scenario event's duration_s) count down
      // once, in rewards.tickEffects above. A second loop here used to run them
      // at double speed (audit 2026-10-13, ECO-01).

      this.tickBlackout(secs);
      this.tickScheduled();
      this.tickTimeline();
      this.tickPaperworkTimeouts();
      this.tickSectorFocus();
      this.falseTelemetryTick();
    }

    // AI ATTACKS (2026-12-08): the warning counts down on the city's time and holds while it is frozen.
    this.aiTick();

    this.state.city_stability = economy.computeStability(this);
    this.sampleDelayed();
  }

  /**
   * EXPLICIT TIMEOUTS, the replacement for round-end expiry (2026-09-21).
   * Visible rounds are gone, so nothing unfinished may die because a backend
   * phase moved. A request or a transfer expires only if the scenario gives it
   * a timeout of its own; at the default of 0 an agreed transfer stands until
   * it is completed, cancelled or declined, and the TRN queue is never swept.
   */
  tickPaperworkTimeouts() {
    const now = this.state.game_clock_s;
    const sweep = (list, open, seconds, ev) => {
      const limit = Number(seconds || 0);
      if (!(limit > 0)) return 0;
      let n = 0;
      for (const x of list) {
        if (!open.includes(x.status)) continue;
        // Game time, like every other countdown here: an emergency pause holds
        // a timeout exactly as it holds a fault. An item raised before the
        // scenario had a timeout starts counting when the timeout appears.
        if (typeof x.timeout_from_game_s !== 'number') x.timeout_from_game_s = now;
        if (now - x.timeout_from_game_s < limit) continue;
        x.status = 'EXPIRED';
        x.expired_at = new Date().toISOString();
        x.updated_at = x.expired_at;
        x.expire_reason = 'timeout';
        n += 1;
        this.log.write(ev, {
          id: x.id, from: x.from ?? x.sector, to: x.to ?? 'MED',
          resource: x.resource ?? null, amount: x.amount ?? null,
          worker_id: x.worker_id ?? null, reason: 'timeout', timeout_s: limit,
        });
      }
      return n;
    };
    const n = sweep(this.state.requests, GameState.OPEN_REQUEST, this.cfg.request_timeout_s, 'request_expired')
      + sweep(this.state.transfers, GameState.OPEN_TRANSFER, this.cfg.transfer_timeout_s, 'transfer_expired')
      // AGR's freight-slot offer to Transport is paperwork like any other: the
      // same timeout, and when it lapses mid-round AGR is simply free to
      // choose again (agrPendingDecision reads the status).
      + sweep(this.state.slot_requests, ['REQUESTED'], this.cfg.request_timeout_s, 'agr_slot_request_expired');
    if (n) {
      this.ticker('transfer', `${n} item${n === 1 ? '' : 's'} timed out`, { scope: 'admin' });
      this.touch();
    }
    return n;
  }

  // -- the delayed city feed --------------------------------------------------

  /**
   * Other sectors are visible to participants only as they were 60 s ago.
   * The buffer is kept server-side so the live numbers never reach a
   * participant client at all (contract §2).
   */
  sampleDelayed() {
    const now = Date.now();
    const frame = { t: now, sectors: {} };
    for (const [code, s] of Object.entries(this.state.sectors)) {
      frame.sectors[code] = { integrity: Math.round(s.integrity), status: s.status, word: this.statusWord(s) };
    }
    this.delayed.push(frame);
    const cutoff = now - this.cfg.delay_window_s * 1000 * 3;
    while (this.delayed.length > 2 && this.delayed[0].t < cutoff) this.delayed.shift();
  }

  /** The newest frame at least `delay_window_s` old, or the oldest we hold. */
  delayedView() {
    const cutoff = Date.now() - this.cfg.delay_window_s * 1000;
    let chosen = null;
    for (const frame of this.delayed) {
      if (frame.t <= cutoff) chosen = frame;
      else break;
    }
    if (chosen) return chosen.sectors;

    // Early in a run nothing is old enough yet: show starting values rather
    // than leaking the present.
    const start = {};
    for (const code of Object.keys(this.content.sectors.sectors)) {
      const integrity = this.scenario.sectors[code].start_integrity;
      start[code] = { integrity, status: 'ACTIVE', word: this.statusWord({ integrity, status: 'ACTIVE' }) };
    }
    return start;
  }
}

Object.assign(GameState.prototype, require('./crisis'));
// CITY EVENTS (2026-10-06): ten facilitator-triggered city-wide events, applied through the helpers above.
Object.assign(GameState.prototype, require('./city-events'));
// FALSE TELEMETRY (2026-10-06): phantom alerts that look like faults and are not; only COM is told.
Object.assign(GameState.prototype, require('./false-telemetry'));
// AI ATTACKS (2026-12-08): the AI hunts a sector; it hides in time or loses Health.
Object.assign(GameState.prototype, require('./ai-attacks'));

module.exports = { GameState, WALL_KINDS };
