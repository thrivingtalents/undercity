'use strict';
/**
 * AI ATTACKS (2026-12-08), mixed into GameState.
 *
 * THE AI is the reason HAVEN-9 lives underground, and it is still hunting.
 * The facilitator presses AI ATTACK (a target, or RANDOM); every console and
 * the wall show a warning naming the sector and count down `warning_s`
 * seconds. Only that sector may press HIDE, and only inside that window.
 * When the count reaches zero the AI arrives: a hidden sector loses nothing,
 * any other loses `health_damage` Health through setIntegrity.
 *
 * HIDDEN IS NOT DARK. DARK is the Health-zero state and pays no upkeep
 * (lib/economy.js); a hidden sector keeps its status, keeps decaying from its
 * open faults and still owes its upkeep. Hiding is its own record in
 * `state.ai.hidden`, and the router (server.js) locks the hidden sector's
 * console: no repairs, trades, requests, broadcasts or role actions until it
 * comes out.
 *
 * GETTING OUT. Three doors, all logged:
 *   UNHIDE   the hidden sector pays the first price on `unhide_costs` it can
 *            afford (1 Power, else 2 Water, else 3 Parts, else 5 Health). The
 *            Health price is refused if it would take the sector to the DARK
 *            floor: then only a rescue brings it back.
 *   RELEASE  any other sector pays `release_cost` (1 Power) from its own stock.
 *   ROUND    every hidden sector comes out free when a new round starts
 *            (`release_all_on_round_start`).
 * The facilitator may also cancel a warning or release a sector for free.
 *
 * Every number lives in the scenario (`ai_attacks`, floor in lib/rounds.json);
 * nothing fires by itself. Everything here is `this`-bound onto GameState.
 */

const RESOURCE_KEYS = ['power', 'water', 'parts', 'med'];
const RES_WORD = { power: 'POWER', water: 'WATER', parts: 'PARTS', med: 'MED', health: 'HEALTH' };
const HISTORY_MAX = 60;

/** One price, as the screens print it: "1 POWER", "2 WATER", "5 HEALTH". */
function priceText(price) {
  return Object.entries(price || {}).map(([k, v]) => `${v} ${RES_WORD[k] || k.toUpperCase()}`).join(' + ');
}

/** A price is a one-or-more key object of positive whole numbers over the known resources (and Health). */
function cleanPrice(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  for (const [k, v] of Object.entries(p)) {
    if (!RESOURCE_KEYS.includes(k) && k !== 'health') return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n <= 0) return null;
    out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}

/** The scenario's AI ATTACKS block, read defensively; null when switched off. */
function aiConfig() {
  const c = this.cfg.ai_attacks || {};
  if (c.enabled === false) return null;
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    from_round: String(c.from_round || 'R2').toUpperCase(),
    attacks_per_round: Math.max(0, Math.round(num(c.attacks_per_round, 0))),
    warning_s: Math.max(1, num(c.warning_s, 10)),
    health_damage: Math.max(0, num(c.health_damage, 0)),
    unhide_costs: (Array.isArray(c.unhide_costs) ? c.unhide_costs : []).map(cleanPrice).filter(Boolean),
    release_cost: cleanPrice(c.release_cost) || {},
    release_all_on_round_start: c.release_all_on_round_start !== false,
    result_show_s: Math.max(0, num(c.result_show_s, 6)),
  };
}

/** The run's AI bookkeeping, given its shape (a snapshot from before 2026-12-08 has none). */
function aiState() {
  const st = this.state;
  if (!st.ai || typeof st.ai !== 'object') st.ai = { used: {}, pending: null, hidden: {}, last: null, history: [] };
  const ai = st.ai;
  if (!ai.used || typeof ai.used !== 'object') ai.used = {};
  if (!ai.hidden || typeof ai.hidden !== 'object') ai.hidden = {};
  if (!Array.isArray(ai.history)) ai.history = [];
  if (ai.pending === undefined) ai.pending = null;
  if (ai.last === undefined) ai.last = null;
  return ai;
}

/** Is this sector hiding from the AI right now? A DARK sector is past hiding. */
function aiHidden(code) {
  const ai = this.aiState();
  const s = this.state.sectors[code];
  return !!(s && ai.hidden[code] && s.status !== 'DARK');
}

/** Whether attacks are allowed in this round at all. */
function aiRoundAllowed(cfg = this.aiConfig()) {
  if (!cfg) return false;
  return this.roundOrdinal(this.state.round) >= this.roundOrdinal(cfg.from_round);
}

function aiAttacksUsed(round = this.state.round) {
  return Number(this.aiState().used[round]) || 0;
}

function aiAttacksLeft() {
  const cfg = this.aiConfig();
  if (!cfg) return 0;
  return Math.max(0, cfg.attacks_per_round - this.aiAttacksUsed());
}

/** Sectors the AI can be sent at: not hidden, not DARK, not out of play. */
function aiTargetable() {
  const active = typeof this.activeSectorCodes === 'function' ? new Set(this.activeSectorCodes()) : null;
  return Object.values(this.state.sectors)
    .filter((s) => s.status !== 'DARK' && !this.aiHidden(s.code) && (!active || active.has(s.code)))
    .map((s) => s.code);
}

/**
 * The price this hidden sector would pay to come out now: the first entry on
 * the ladder it can afford, or null with the reason. Health is affordable only
 * when paying it leaves the sector above the DARK floor.
 */
function aiUnhideOffer(code) {
  const cfg = this.aiConfig();
  const s = this.state.sectors[code];
  if (!cfg || !s) return { price: null, reason: 'ai_disabled' };
  const floor = Number(this.cfg.dark_at ?? 0);
  for (const price of cfg.unhide_costs) {
    const ok = Object.entries(price).every(([k, v]) => (k === 'health'
      ? Number(s.integrity) - v > floor
      : (Number(s.inventory[k]) || 0) >= v));
    if (ok) return { price: { ...price }, text: priceText(price), reason: null };
  }
  return { price: null, text: null, reason: 'cannot_afford_unhide' };
}

/** Take a price off a sector. Only called once affordability has been checked. */
function payPrice(game, code, price) {
  const s = game.state.sectors[code];
  for (const [k, v] of Object.entries(price)) {
    if (k === 'health') game.setIntegrity(code, Number(s.integrity) - v);
    else s.inventory[k] = Math.max(0, (Number(s.inventory[k]) || 0) - v);
  }
}

function canPay(game, code, price) {
  const s = game.state.sectors[code];
  const floor = Number(game.cfg.dark_at ?? 0);
  return Object.entries(price).every(([k, v]) => (k === 'health'
    ? Number(s.integrity) - v > floor
    : (Number(s.inventory[k]) || 0) >= v));
}

function pushHistory(ai, entry) {
  ai.history.unshift(entry);
  if (ai.history.length > HISTORY_MAX) ai.history.length = HISTORY_MAX;
}

/**
 * AI ATTACK. Validates everything first and changes nothing on a refusal:
 * the feature is on, the run is live, the round allows attacks, one is left
 * this round, no other warning is running, and the target can be hit. An
 * empty target means RANDOM among the sectors that can be.
 */
function aiLaunch(target = null, { by = 'facilitator' } = {}) {
  const cfg = this.aiConfig();
  if (!cfg) return { ok: false, reason: 'ai_disabled' };
  if (this.ended) return { ok: false, reason: 'run_ended' };
  if (!this.aiRoundAllowed(cfg)) return { ok: false, reason: 'ai_not_this_round', from_round: this.roundOrdinal(cfg.from_round) };
  const ai = this.aiState();
  if (ai.pending) return { ok: false, reason: 'ai_attack_running', target: ai.pending.target };
  if (this.aiAttacksLeft() <= 0) return { ok: false, reason: 'ai_no_attacks_left', per_round: cfg.attacks_per_round };
  const pool = this.aiTargetable();
  let code = target ? String(target).toUpperCase() : null;
  let picked = 'facilitator';
  if (code) {
    if (!this.state.sectors[code]) return { ok: false, reason: 'unknown_sector', target: code };
    if (this.aiHidden(code)) return { ok: false, reason: 'ai_target_hidden', target: code };
    if (!pool.includes(code)) return { ok: false, reason: 'ai_target_unavailable', target: code };
  } else {
    if (!pool.length) return { ok: false, reason: 'ai_no_target' };
    code = pool[Math.floor(Math.random() * pool.length)];
    picked = 'random';
  }

  const round = this.state.round;
  ai.used[round] = this.aiAttacksUsed(round) + 1;
  const id = this.id('AI');
  ai.pending = {
    id, target: code, round, by, picked,
    started_at: new Date().toISOString(),
    warning_s: cfg.warning_s,
    remaining_s: cfg.warning_s,
    target_end_at: this.frozen ? null : this.nowMs + cfg.warning_s * 1000,
    damage: cfg.health_damage,
    hid_at: null,
    number: ai.used[round],
  };
  this.log.write('ai_attack_warning', {
    id, target: code, round, by, picked, warning_s: cfg.warning_s, damage: cfg.health_damage,
    attack_number: ai.used[round], attacks_per_round: cfg.attacks_per_round,
  });
  this.ticker('event', `AI ATTACK INCOMING — ${code}`);
  this.sting('alert');
  this.touch();
  return { ok: true, id, target: code, picked, warning_s: cfg.warning_s, attacks_left: this.aiAttacksLeft() };
}

/** HIDE: the target, inside its warning, and only once. */
function aiHide(code, { by = code } = {}) {
  if (!this.aiConfig()) return { ok: false, reason: 'ai_disabled' };
  const ai = this.aiState();
  const p = ai.pending;
  if (!p || p.target !== code) return { ok: false, reason: 'ai_not_targeted' };
  if (this.aiHidden(code)) return { ok: false, reason: 'ai_already_hidden' };
  const s = this.state.sectors[code];
  if (!s || s.status === 'DARK') return { ok: false, reason: 'sector_dark' };
  const t = new Date().toISOString();
  ai.hidden[code] = { since: t, since_game_s: this.state.game_clock_s, round: this.state.round, attack_id: p.id, by };
  p.hid_at = t;
  p.hid_with_s = Math.max(0, Math.round(aiRemaining(this, p) * 10) / 10);
  this.log.write('ai_hide', { sector: code, attack: p.id, round: this.state.round, remaining_s: p.hid_with_s, by });
  this.ticker('event', `${code} HAS GONE INTO HIDING`);
  this.touch();
  return { ok: true, sector: code, attack: p.id };
}

/** Seconds left on a warning, measured from its end time while it runs. */
function aiRemaining(game, p) {
  if (!p) return 0;
  if (p.target_end_at !== null && p.target_end_at !== undefined && !game.frozen) {
    return Math.max(0, (Number(p.target_end_at) - game.nowMs) / 1000);
  }
  return Math.max(0, Number(p.remaining_s) || 0);
}

/** The AI arrives. A hidden target loses nothing; anyone else loses the damage. */
function aiStrike() {
  const ai = this.aiState();
  const p = ai.pending;
  if (!p) return null;
  ai.pending = null;
  const s = this.state.sectors[p.target];
  const t = new Date().toISOString();
  const before = s ? Math.round(s.integrity) : null;
  let outcome;
  if (!s || s.status === 'DARK') outcome = 'MISSED';
  else if (this.aiHidden(p.target)) outcome = 'HID';
  else outcome = 'HIT';
  if (outcome === 'HIT' && p.damage > 0) this.setIntegrity(p.target, Number(s.integrity) - p.damage);
  const after = s ? Math.round(s.integrity) : null;
  const result = {
    id: p.id, target: p.target, round: p.round, outcome, damage: outcome === 'HIT' ? p.damage : 0,
    health_before: before, health_after: after, status_after: s ? s.status : null,
    hid_with_s: p.hid_with_s ?? null, by: p.by, picked: p.picked, number: p.number, at: t,
  };
  ai.last = result;
  pushHistory(ai, { kind: 'attack', ...result });
  this.log.write(outcome === 'HIT' ? 'ai_attack_hit' : outcome === 'HID' ? 'ai_attack_evaded' : 'ai_attack_missed', result);
  this.ticker('event', outcome === 'HIT' ? `THE AI STRUCK ${p.target} — ${p.damage} HEALTH LOST`
    : outcome === 'HID' ? `THE AI FOUND ${p.target} HIDDEN — NO DAMAGE`
      : `THE AI FOUND ${p.target} ALREADY DARK`);
  this.sting(outcome === 'HIT' ? 'critical' : 'chime');
  this.touch();
  return result;
}

/**
 * Called by every tick, frozen or not. While the city is frozen the warning
 * holds its exact remaining time (like the round timer); when it runs again
 * it gets a fresh end time from that. At zero the AI strikes. A hidden sector
 * that went DARK has nothing left to hide: its record goes.
 */
function aiTick() {
  const ai = this.aiState();
  const p = ai.pending;
  if (p) {
    if (this.frozen) {
      this.aiHold();
    } else {
      if (p.target_end_at === null || p.target_end_at === undefined) {
        p.target_end_at = this.nowMs + (Number(p.remaining_s) || 0) * 1000;
        this.touch();
      }
      p.remaining_s = Math.max(0, (Number(p.target_end_at) - this.nowMs) / 1000);
      if (p.remaining_s <= 0) this.aiStrike();
    }
  }
  for (const code of Object.keys(ai.hidden)) {
    const s = this.state.sectors[code];
    if (!s || s.status === 'DARK') aiEndHiding(this, code, 'dark', { free: true });
  }
}

/** Hold a running warning at its exact second (SESSION PAUSE calls this at the press, the tick on any other freeze). */
function aiHold() {
  const p = this.aiState().pending;
  if (!p || p.target_end_at === null || p.target_end_at === undefined) return false;
  p.remaining_s = Math.max(0, (Number(p.target_end_at) - this.nowMs) / 1000);
  p.target_end_at = null;
  this.touch();
  return true;
}

/** Take a sector out of hiding and write it down. */
function aiEndHiding(game, code, how, { by = null, paid = null, payer = null, free = false } = {}) {
  const ai = game.aiState();
  const rec = ai.hidden[code];
  if (!rec) return null;
  delete ai.hidden[code];
  const hidden_s = Math.max(0, Math.round((Number(game.state.game_clock_s) || 0) - (Number(rec.since_game_s) || 0)));
  const entry = {
    kind: how, sector: code, by, payer, paid: paid ? { ...paid } : null, free,
    hidden_s, since: rec.since, round: game.state.round, at: new Date().toISOString(),
  };
  pushHistory(ai, entry);
  game.log.write(how === 'unhide' ? 'ai_unhide' : how === 'release' ? 'ai_release' : 'ai_hidden_cleared', entry);
  game.touch();
  return entry;
}

/** UNHIDE: the hidden sector pays its own way out, at the cheapest price it can afford. */
function aiUnhide(code, { by = code } = {}) {
  if (!this.aiConfig()) return { ok: false, reason: 'ai_disabled' };
  if (!this.aiHidden(code)) return { ok: false, reason: 'ai_not_hidden' };
  const ai = this.aiState();
  if (ai.pending && ai.pending.target === code) return { ok: false, reason: 'ai_still_coming' };
  const offer = this.aiUnhideOffer(code);
  if (!offer.price) return { ok: false, reason: offer.reason || 'cannot_afford_unhide' };
  payPrice(this, code, offer.price);
  const entry = aiEndHiding(this, code, 'unhide', { by, paid: offer.price, payer: code });
  this.ticker('event', `${code} CAME OUT OF HIDING — PAID ${offer.text}`);
  return { ok: true, sector: code, paid: offer.price, paid_text: offer.text, hidden_s: entry.hidden_s };
}

/** RELEASE: another sector pays to bring a hidden one back. */
function aiRelease(target, { by, rescuer } = {}) {
  const cfg = this.aiConfig();
  if (!cfg) return { ok: false, reason: 'ai_disabled' };
  const code = String(target || '').toUpperCase();
  const from = String(rescuer || '').toUpperCase();
  if (!this.state.sectors[code]) return { ok: false, reason: 'unknown_sector' };
  if (!this.state.sectors[from]) return { ok: false, reason: 'unknown_sector' };
  if (code === from) return { ok: false, reason: 'ai_release_self' };
  if (!this.aiHidden(code)) return { ok: false, reason: 'ai_not_hidden' };
  if (this.aiHidden(from)) return { ok: false, reason: 'sector_hidden' };
  if (this.state.sectors[from].status === 'DARK') return { ok: false, reason: 'sector_dark' };
  const ai = this.aiState();
  if (ai.pending && ai.pending.target === code) return { ok: false, reason: 'ai_still_coming' };
  const price = cfg.release_cost;
  if (!canPay(this, from, price)) return { ok: false, reason: 'cannot_afford_release', price, price_text: priceText(price) };
  payPrice(this, from, price);
  const entry = aiEndHiding(this, code, 'release', { by: by || from, paid: price, payer: from });
  this.ticker('event', `${from} RELEASED ${code} FROM HIDING — PAID ${priceText(price)}`);
  return { ok: true, sector: code, rescuer: from, paid: price, paid_text: priceText(price), hidden_s: entry.hidden_s };
}

/** The facilitator's free release. */
function aiFacilitatorRelease(target, { by = 'facilitator' } = {}) {
  const code = String(target || '').toUpperCase();
  if (!this.aiHidden(code)) return { ok: false, reason: 'ai_not_hidden' };
  const ai = this.aiState();
  if (ai.pending && ai.pending.target === code) return { ok: false, reason: 'ai_still_coming' };
  const entry = aiEndHiding(this, code, 'facilitator_release', { by, free: true });
  this.ticker('event', `${code} RELEASED FROM HIDING`, { scope: 'admin' });
  return { ok: true, sector: code, hidden_s: entry.hidden_s };
}

/** The facilitator calls a warning off: nothing strikes, and the attack is given back to the round. */
function aiCancel({ by = 'facilitator', reason = 'facilitator', refund = true } = {}) {
  const ai = this.aiState();
  const p = ai.pending;
  if (!p) return { ok: false, reason: 'ai_no_attack_running' };
  ai.pending = null;
  if (refund && ai.used[p.round]) ai.used[p.round] = Math.max(0, ai.used[p.round] - 1);
  const entry = { kind: 'cancelled', id: p.id, target: p.target, round: p.round, by, reason, refunded: !!refund, at: new Date().toISOString() };
  pushHistory(ai, entry);
  ai.last = { id: p.id, target: p.target, round: p.round, outcome: 'CANCELLED', damage: 0, at: entry.at };
  this.log.write('ai_attack_cancelled', entry);
  this.ticker('event', `AI ATTACK ON ${p.target} CALLED OFF`, reason === 'facilitator' ? {} : { scope: 'admin' });
  this.touch();
  return { ok: true, id: p.id, target: p.target };
}

/**
 * The round changed (setRound). A warning still running is called off — it
 * belonged to the round that ended — and, the first time the city enters a
 * round, every hidden sector comes out free.
 */
function aiRoundChanged({ refreshed = true } = {}) {
  const cfg = this.aiConfig();
  const ai = this.aiState();
  if (ai.pending) this.aiCancel({ by: 'system', reason: 'round_change', refund: false });
  if (refreshed && (!cfg || cfg.release_all_on_round_start)) {
    for (const code of Object.keys(ai.hidden)) aiEndHiding(this, code, 'round_release', { by: 'round_start', free: true });
  }
  ai.last = null;
}

/** The warning as every screen draws it: who, how long, and whether they are already hidden. */
function pendingView(game, p) {
  if (!p) return null;
  const s = game.state.sectors[p.target];
  const running = !game.frozen && p.target_end_at !== null && p.target_end_at !== undefined;
  return {
    id: p.id, target: p.target, target_name: s ? s.name : p.target,
    warning_s: p.warning_s, remaining_s: Math.ceil(aiRemaining(game, p)), running,
    target_end_at: running ? Number(p.target_end_at) : null,
    damage: p.damage, hidden: game.aiHidden(p.target), number: p.number,
  };
}

/**
 * The AI block on every participant frame and the wall: the warning, the
 * sectors in hiding (public — the room watched them hide), the last result
 * for a few seconds, and the price of a rescue. A sector frame adds its own
 * HIDE and UNHIDE state.
 */
function aiView(forSector = null) {
  const cfg = this.aiConfig();
  if (!cfg) return { enabled: false };
  const ai = this.aiState();
  const last = ai.last;
  const age = last && last.at ? (Date.now() - Date.parse(last.at)) / 1000 : Infinity;
  const out = {
    enabled: true,
    pending: pendingView(this, ai.pending),
    hidden: Object.keys(ai.hidden).filter((c) => this.aiHidden(c)),
    last: last && age < cfg.result_show_s && last.outcome !== 'CANCELLED' ? { ...last, age_s: Math.round(age), show_s: cfg.result_show_s } : null,
    release_cost: { ...cfg.release_cost },
    release_text: priceText(cfg.release_cost),
    damage: cfg.health_damage,
  };
  if (forSector && this.state.sectors[forSector]) {
    const hidden = this.aiHidden(forSector);
    const offer = hidden ? this.aiUnhideOffer(forSector) : null;
    const targeted = !!(ai.pending && ai.pending.target === forSector);
    const rec = ai.hidden[forSector];
    out.mine = {
      hidden,
      hidden_since: hidden && rec ? rec.since : null,
      targeted,
      can_hide: targeted && !hidden && this.state.sectors[forSector].status !== 'DARK',
      can_unhide: hidden && !targeted && !!(offer && offer.price),
      unhide_price: offer && offer.price ? offer.price : null,
      unhide_text: offer && offer.text ? offer.text : null,
      unhide_blocked: hidden ? (targeted ? 'ai_still_coming' : offer && offer.reason) : null,
      can_release: !hidden && this.state.sectors[forSector].status !== 'DARK' && canPay(this, forSector, cfg.release_cost),
      ladder: cfg.unhide_costs.map((p) => priceText(p)),
    };
  }
  return out;
}

/** The control frame's AI ATTACKS panel. */
function aiControlView() {
  const cfg = this.aiConfig();
  const ai = this.aiState();
  if (!cfg) return { enabled: false, history: ai.history.slice(0, 20) };
  return {
    enabled: true,
    config: { ...cfg, unhide_text: cfg.unhide_costs.map(priceText), release_text: priceText(cfg.release_cost) },
    round_allowed: this.aiRoundAllowed(cfg),
    from_round_number: this.roundOrdinal(cfg.from_round),
    used: this.aiAttacksUsed(),
    left: this.aiAttacksLeft(),
    per_round: cfg.attacks_per_round,
    targetable: this.aiTargetable(),
    pending: pendingView(this, ai.pending),
    hidden: Object.entries(ai.hidden).filter(([c]) => this.aiHidden(c)).map(([code, r]) => ({
      code, since: r.since, round: r.round,
      hidden_s: Math.max(0, Math.round((Number(this.state.game_clock_s) || 0) - (Number(r.since_game_s) || 0))),
      unhide: this.aiUnhideOffer(code).text || 'CANNOT PAY — NEEDS A RESCUE',
    })),
    last: ai.last ? { ...ai.last } : null,
    history: ai.history.slice(0, 20).map((h) => ({ ...h })),
  };
}

module.exports = {
  aiConfig, aiState, aiHidden, aiRoundAllowed, aiAttacksUsed, aiAttacksLeft, aiTargetable, aiUnhideOffer,
  aiLaunch, aiHide, aiStrike, aiTick, aiHold, aiUnhide, aiRelease, aiFacilitatorRelease, aiCancel, aiRoundChanged,
  aiView, aiControlView,
};
