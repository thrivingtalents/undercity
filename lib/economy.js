'use strict';
/**
 * The city economy — pure functions over game state (spec §10, §35).
 *
 * Nothing in here has a number of its own: every rate, multiplier and
 * penalty comes from `game.cfg` (the scenario). Keeping the formulas in one
 * file, apart from the reducers, is what lets a facilitator retune the game
 * from Admin without touching the engine.
 */

const RESOURCES = ['power', 'water', 'parts', 'med'];

/** Brownout effect for a sector, with per-sector overrides merged in. */
function brownoutEffects(cfg, code) {
  const base = cfg.brownout_effects || {};
  const over = (base.per_sector || {})[code] || {};
  return { ...base, ...over, per_sector: undefined };
}

/**
 * CITY STABILITY 0–100.
 *
 * Automatic mode blends average sector integrity with core output, then
 * subtracts a configurable amount per unresolved critical fault, per DARK
 * sector, per BROWNOUT sector and per upkeep missed in the last round.
 * Manual mode returns the facilitator's number unchanged.
 */
function computeStability(game) {
  const st = game.cfg.stability || {};
  if (st.mode === 'manual') return clamp(Number(st.manual_value ?? 100));

  const w = st.weights || {};
  const sectors = Object.values(game.state.sectors);
  if (!sectors.length) return 100;

  const avg = sectors.reduce((a, s) => a + s.integrity, 0) / sectors.length;
  let value = avg * (w.integrity ?? 0.6) + game.state.core_integrity * (w.core_output ?? 0.4);

  let critical = 0;
  let dark = 0;
  let brownout = 0;
  for (const s of sectors) {
    if (s.status === 'DARK') dark += 1;
    else if (s.status === 'BROWNOUT') brownout += 1;
    for (const f of s.faults) {
      if (f.resolved) continue;
      if (f.severity >= 3) critical += 1;
    }
  }
  const missed = ((game.state.cycle.last_summary || {}).missed_upkeep_count) || 0;

  value -= critical * (w.critical_fault ?? 4);
  value -= dark * (w.dark_sector ?? 12);
  value -= brownout * (w.brownout_sector ?? 6);
  value -= missed * (w.missed_upkeep ?? 3);
  return clamp(value);
}

function clamp(v) {
  return Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
}

/**
 * The status WORD every screen prints (spec §5): STABLE · DEGRADED · CRITICAL
 * · BROWNOUT · DARK. The engine's own status is ACTIVE/CRITICAL/BROWNOUT/DARK;
 * STABLE vs DEGRADED is a threshold (`degraded_below`), and thresholds live in
 * the scenario — so the word is computed here, once, and never hardcoded in a
 * client.
 */
function statusWord(cfg, { integrity, status }) {
  if (status === 'DARK' || status === 'BROWNOUT' || status === 'CRITICAL') return status;
  const degradedBelow = Number((cfg || {}).degraded_below ?? 70);
  return Number(integrity) < degradedBelow ? 'DEGRADED' : 'STABLE';
}

/** What a sector will actually produce this round, after every modifier. */
function productionFor(game, sector) {
  const cfg = game.cfg;
  const out = {};
  if (sector.status === 'DARK') return out;
  if (game.hasEffect('no_production', sector.code)) return out;

  let mult = 1;
  if (sector.status === 'BROWNOUT' && !(game.preserving && game.preserving(sector.code, 'PRESERVE_PRODUCTION'))) {
    mult *= Number(brownoutEffects(cfg, sector.code).production_multiplier ?? 0.5);
  }
  if (cfg.core_scales_power_production && sector.code === 'POW') {
    mult *= game.state.core_integrity / 100;
  }
  // The installed generator level sets the base; every modifier above still
  // applies to it. A sector with no generator keeps its configured production.
  const base = (game.generatorProduction && game.generatorProduction(sector)) || sector.production;
  for (const [k, v] of Object.entries(base || {})) {
    const n = Math.floor(Number(v) * mult);
    if (n > 0) out[k] = n;
  }
  return out;
}

/** What a sector owes at the next round. A brownout sector is on half rations. */
function upkeepFor(game, sector) {
  const out = {};
  if (sector.status === 'DARK') return out;
  const mult = sector.status === 'BROWNOUT'
    ? Number(brownoutEffects(game.cfg, sector.code).upkeep_delivery_multiplier ?? 0.5)
    : 1;
  for (const [k, v] of Object.entries(sector.upkeep_per_round || {})) {
    out[k] = Math.floor(Number(v) * mult);
  }
  // AGR DECISIONS (2026-10-04): an obligation a card created is owed on top of
  // the standing upkeep, at full count — a brownout halves the bays' ration,
  // not a debt. One economy pass retires each (cycles_remaining).
  for (const e of game.state.effects || []) {
    if (e.kind !== 'upkeep_extra' || e.target !== sector.code) continue;
    for (const [k, v] of Object.entries(e.add || {})) out[k] = (out[k] || 0) + Number(v);
  }
  // CITY EVENTS (2026-10-06): a modifier may lower a requirement (UTILITY
  // RESERVE RELEASED is -1 Power), never below nothing.
  for (const k of Object.keys(out)) out[k] = Math.max(0, out[k]);
  return out;
}

/**
 * THE ECONOMY PASS (spec §35's PROCESS CYCLE), in this order:
 *   1 production · 2 upkeep · 3 shortage penalties · 4 fault decay (continuous,
 *   nothing to do here) · 5 worker recovery · 6 brownout effects (applied
 *   continuously; counted here) · 7 stability · 8 the next period.
 *
 * Returns the summary shown to the facilitator. With `auto_economy` off,
 * nothing moves: the pass is still counted and logged, but chits stay the
 * source of truth (the original contract §3.5 behaviour).
 */
function processCycle(game, { round = game.state.round } = {}) {
  // THE ECONOMY PASS. Since 2026-09-28 the round is the period: this runs for
  // the outgoing round when the next one is activated (or by hand from Admin),
  // reports what each sector generated, charges upkeep and its shortfall, and
  // lets MED recover injured workers. The allowances come back with the new
  // round (cycleRefresh), not here.
  const cfg = game.cfg;
  const number = game.state.cycle.number;
  const period = game.periodKey ? game.periodKey() : round;
  const summary = { cycle: number, period, round, t: new Date().toISOString(), sectors: {}, missed_upkeep_count: 0 };
  const auto = !!cfg.auto_economy;
  // ONCE PER SECTOR PER ROUND (2026-10-05). The pass for a round that has
  // already been charged is not run again: a refresh, a reconnect, a second
  // press, a round re-entered after PREV, or PROCESS UPKEEP NOW followed by
  // the activation all meet this guard. Only a full run reset clears it.
  game.state.upkeep_results = game.state.upkeep_results || {};
  if (game.state.upkeep_results[round]) {
    game.log.write('upkeep_already_charged', { round });
    game.ticker('cycle', `ROUND ${game.roundOrdinal ? game.roundOrdinal(round) : round} UPKEEP ALREADY CHARGED`, { scope: 'admin' });
    return { cycle: number, period, round, t: new Date().toISOString(), sectors: {}, missed_upkeep_count: 0, repeated: true };
  }
  const results = {};
  // Since 2026-09-18 a producing sector generates its output by hand, once a
  // round (generateOutput); the pass only reports what it generated. The old
  // automatic production remains behind a scenario switch.
  const manual = cfg.round_output_manual !== false;

  for (const sector of Object.values(game.state.sectors)) {
    const line = { produced: {}, upkeep: {}, shortfall: {}, integrity_delta: 0, recovered: 0, notes: [] };
    summary.sectors[sector.code] = line;

    if (sector.status === 'DARK') {
      line.notes.push('DARK — no economy');
      // A dark sector pays nothing, its obligations included, and the effects
      // that carried them are consumed below like everyone else's — so the
      // waiver is written down rather than lost (audit ECO-20).
      const owed = game.state.effects.filter((e) => e.kind === 'upkeep_extra' && e.target === sector.code);
      if (owed.length) {
        game.log.write('upkeep_waived_dark', { sector: sector.code, round: round || null, obligations: owed.map((e) => ({ id: e.id, add: e.add, source: e.source || null })) });
      }
      continue;
    }

    // 1. production — what the sector generated this round, or automatic on the legacy switch
    const generated = sector.round_output && sector.round_output.round === period ? { ...sector.round_output.added } : null;
    const produced = manual ? (generated || {}) : productionFor(game, sector);
    line.produced = produced;
    if (auto && !manual) for (const [k, v] of Object.entries(produced)) sector.inventory[k] = (sector.inventory[k] || 0) + v;
    if (manual && !generated && Object.keys(sector.production || {}).length) line.notes.push('OUTPUT NOT GENERATED');
    if (game.hasEffect('no_production', sector.code)) line.notes.push('SUPPLY DELAYED');

    // 2 + 3. upkeep: the whole bill or none of it (2026-10-05). A sector that
    // can pay the full requirement pays it and is PAID; one that cannot pays
    // nothing, keeps its stock, and loses a flat UPKEEP SHORTFALL penalty of
    // Sector Health (its Integrity — the same value) once, however many units
    // it was short. 0 Health is the existing DARK behaviour.
    const upkeep = upkeepFor(game, sector);
    line.upkeep = upkeep;
    let missing = 0;
    for (const [k, v] of Object.entries(upkeep)) {
      const short = Math.max(0, v - (sector.inventory[k] || 0));
      if (short > 0) line.shortfall[k] = short;
      missing += short;
    }
    const healthBefore = Math.round(sector.integrity);
    const result = {
      round, sector: sector.code, upkeep_required: { ...upkeep }, upkeep_status: missing > 0 ? 'UNPAID' : 'PAID',
      resources_deducted: {}, health_before: healthBefore, health_penalty: 0, health_after: healthBefore, t: summary.t, charged: auto,
    };
    if (missing === 0) {
      if (auto) {
        for (const [k, v] of Object.entries(upkeep)) {
          if (!v) continue;
          sector.inventory[k] = (sector.inventory[k] || 0) - v;
          result.resources_deducted[k] = v;
        }
      }
      line.paid = true;
      line.notes.push('UPKEEP PAID');
    } else {
      const penalty = Number(cfg.upkeep_shortfall_health_penalty ?? 10);
      if (auto) {
        sector.integrity = Math.max(0, sector.integrity - penalty);
        result.health_penalty = penalty;
        result.health_after = Math.round(sector.integrity);
        line.integrity_delta -= healthBefore - result.health_after;
      }
      line.paid = false;
      line.notes.push(`UPKEEP SHORTFALL (${missing} short) · −${auto ? penalty : 0} HEALTH`);
      summary.missed_upkeep_count += 1;
      game.ticker('cycle', `${sector.code} upkeep shortfall −${auto ? penalty : 0} health`, { scope: null });
      game.log.write('upkeep_missed', { sector: sector.code, short: missing, penalty: auto ? penalty : 0 });
    }
    line.status = result.upkeep_status;
    results[sector.code] = result;
    game.log.write('upkeep_result', result);
  }

  // 5. worker recovery — MED spends med supplies to return injured workers.
  const med = game.state.sectors.MED;
  const perCycle = Number(cfg.injured_recovery_per_round ?? cfg.injured_recovery_per_cycle ?? 0);
  const cost = Number(cfg.injured_recovery_costs_med ?? 1);
  if (auto && med && med.status !== 'DARK' && perCycle > 0) {
    let budget = perCycle;
    for (const sector of Object.values(game.state.sectors)) {
      while (budget > 0 && sector.workforce.injured > 0 && (med.inventory.med || 0) >= cost) {
        sector.workforce.injured -= 1;
        sector.workforce.active += 1;
        med.inventory.med -= cost;
        summary.sectors[sector.code].recovered += 1;
        budget -= 1;
        game.log.write('worker_recovered', { sector: sector.code, by: 'MED', med_spent: cost });
      }
      // A worker recovered on the round's beat no longer needs the healing
      // request filed for them; it closes instead of waiting for ever (audit ECO-15).
      if (summary.sectors[sector.code].recovered > 0 && game.closeOrphanHealing) game.closeOrphanHealing(sector.code);
    }
  }

  // 6. brownout / temporary effects that count in rounds (one economy pass each)
  game.expireCycleEffects();
  for (const sector of Object.values(game.state.sectors)) {
    if (sector.status === 'BROWNOUT') summary.sectors[sector.code].notes.push('BROWNOUT');
    sector.transfers_this_cycle = 0;
    game.refreshStatus(sector);
  }
  // 7. stability and the pass counter — and the round's record, which is what
  // makes a second pass for the same round a no-op.
  game.state.upkeep_results[round] = results;
  game.state.cycle.last_round = round;
  game.state.cycle.number += 1;
  game.state.cycle.last_summary = summary;
  game.state.cycle.processed_at = summary.t;
  game.state.city_stability = computeStability(game);

  game.ticker('cycle', `ROUND ${game.roundOrdinal ? game.roundOrdinal(round) : round} UPKEEP CHARGED`);
  game.log.write('cycle_processed', { cycle: number, round, summary });
  game.sting('cycle');
  return summary;
}

module.exports = {
  RESOURCES, computeStability, processCycle, productionFor, upkeepFor, brownoutEffects, clamp, statusWord,
};
