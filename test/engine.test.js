'use strict';
/**
 * The game control layer: phases, the city cycle, decay, transfers,
 * council and the Continuity Order, rolling blackout, events, the timeline,
 * pause, configuration and the debrief analytics.
 *
 * Every number asserted here comes from config/scenarios/haven9-standard.json
 * — the engine has none of its own.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { newGame, logEvents, loadContent, rounds } = require('./helpers');
const { submitCode } = require('../lib/resolve');
const { forSector, forBigscreen, forControl } = require('../lib/visibility');
const { analyse } = require('../lib/analytics');
const { ScenarioLibrary, deepMerge } = require('../lib/config');
const { Store } = require('../lib/db');

/** The phase id for round 2, looked up rather than spelled out. */
const PHASE_R2 = (rounds.phases || []).find((p) => p.round === 'R2').id;

const SECTORS = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];

/** A game in ROUND_2 with the clock running. */
function running() {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.clock('start');
  return game;
}

/** Move the city into the next round the plain way: the period turns over, nothing is dealt or charged. */
function nextRound(game) {
  const ids = rounds.rounds.map((r) => r.id);
  const i = ids.indexOf(game.state.round);
  game.setRound(ids[Math.min(ids.length - 1, i + 1)]);
}

// -- phases -------------------------------------------------------------------

test('the phases ARE the rounds: ROUND_0 → ROUND_7, and then the end', () => {
  const game = newGame();
  assert.equal(game.state.phase, 'ROUND_0');
  assert.equal(game.phaseConfig().mode, 'BRIEFING');
  const seen = [];
  while (game.nextPhase()) seen.push(game.state.phase);
  assert.deepEqual(seen, ['ROUND_1', 'ROUND_2', 'ROUND_3', 'ROUND_4', 'ROUND_5', 'ROUND_6', 'ROUND_7', 'ENDED']);
  assert.ok(!seen.some((id) => /DEBRIEF|REST|BREATHER|REFLECT/.test(id)), 'no scheduled break is a phase');
  assert.equal(game.state.round, 'R7');
  assert.equal(game.state.mode, 'ENDED');
  assert.equal(game.nextPhase(), false, 'ENDED is the end');
  const phases = logEvents(game, 'phase');
  assert.equal(phases.length, 8);
  assert.ok(phases.every((p) => p.t && p.phase && p.round), 'every phase change is timestamped');
});

test('CT-001/CT-002/CT-004: an internal phase change interrupts nothing and resets nothing', () => {
  const game = running();                                  // INTERDEPENDENCE, clock running
  game.fireFault('F-201', 'POW');
  game.injure('MED', 1);
  const pow = game.state.sectors.POW;
  pow.integrity = 41;
  pow.inventory.parts = 7;
  const before = {
    time: game.state.round_clock.remaining_s,
    running: game.state.round_clock.running,
    cycle: game.state.cycle.number,
    integrity: pow.integrity,
    parts: pow.inventory.parts,
    injured: game.state.sectors.MED.workforce.injured,
    faults: pow.faults.filter((f) => !f.resolved).length,
  };
  game.tick(1000);
  before.integrity = pow.integrity;      // an open fault bleeds; that is gameplay, not a reset
  for (const [id, len] of [['ROUND_3', 720], ['ROUND_4', 480]]) {
    assert.equal(game.setPhase(id), true);
    assert.equal(game.frozen, false, `${id}: nothing is frozen`);
    // the one thing a round change does reset: its own timer, loaded fresh and waiting for START
    assert.deepEqual([game.state.round_clock.status, game.state.round_clock.remaining_s, game.state.round_clock.running], ['ready', len, false], `${id}: the round timer did not load fresh`);
  }
  assert.equal(game.state.cycle.number, before.cycle, 'no phase charged an upkeep pass');
  assert.ok(pow.integrity <= before.integrity && pow.integrity < 100, 'health is not restored');
  assert.equal(pow.inventory.parts, before.parts, 'stock is not refilled');
  assert.equal(game.state.sectors.MED.workforce.injured, before.injured, 'injured workers stay injured');
  assert.equal(pow.faults.filter((f) => !f.resolved).length, before.faults, 'the fault stays open');
});

test('START runs the round timer; frozen states stop it', () => {
  const game = newGame();
  game.setPhase('ROUND_1');
  game.clock('start');
  assert.equal(game.state.mode, 'PLAY');
  assert.equal(game.state.round_clock.started, true);
  assert.equal(game.state.round_clock.remaining_s, 900, 'Round 1 runs on its own 15:00');
  const before = { round: game.state.round_clock.remaining_s };
  game.tick(5000);
  assert.equal(game.state.round_clock.remaining_s, before.round - 5);

  game.pause();
  game.tick(60000);
  assert.equal(game.state.round_clock.remaining_s, before.round - 5, 'paused: nothing moves');
  game.resume();
  game.tick(1000);
  assert.equal(game.state.round_clock.remaining_s, before.round - 6, 'resumes from the exact remaining time');
});

test('pause freezes decay and the council clock but not the lockout', () => {
  const game = running();
  game.fireFault('F-201', 'POW');
  const fault = game.findFault('POW', 'F-201');
  for (let i = 0; i < 3; i += 1) submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-000', workers_assigned: 2 });
  assert.equal(fault.locked_until_s, 20);
  game.callCouncil();
  game.pause();
  const integrity = game.state.sectors.POW.integrity;
  game.tick(25000);
  assert.equal(game.state.sectors.POW.integrity, integrity);
  assert.equal(Math.round(game.councilRemaining()), 60, 'the Council clock ran while paused');
  assert.equal(fault.locked_until_s, 0, 'a locked console still unlocks while paused');
  const frame = forSector(game, 'POW');
  assert.equal(frame.paused, true);
  assert.equal(frame.round_clock.running, false, 'clients must not interpolate while frozen');
});

// -- faults: decay is the only clock ------------------------------------------------

test('opening a card and submitting both count as the first action', () => {
  const game = running();
  game.fireFault('F-201', 'POW');
  game.openFault('POW', 'F-201');
  const f = game.state.sectors.POW.faults[0];
  assert.ok(f.opened_at && f.first_action_at);
  assert.equal(logEvents(game, 'fault_opened').length, 1);
  game.openFault('POW', 'F-201');
  assert.equal(logEvents(game, 'fault_opened').length, 1, 'opened once');
});

test('brownout holds workers back and adds its own bleed to an open fault', () => {
  const game = running();
  game.setStatus('POW', 'BROWNOUT');
  game.fireFault('F-201', 'POW');
  const f = game.findFault('POW', 'F-201');
  assert.equal('deadline_s' in f, false);
  assert.equal(game.availableWorkers(game.state.sectors.POW), 5 - game.cfg.brownout_effects.worker_penalty);
  const before = game.state.sectors.POW.integrity;
  game.tick(60000);
  assert.ok(before - game.state.sectors.POW.integrity >= 1.5 - 0.05, 'the fault stopped bleeding in brownout');
});

// -- faults: decay is the only clock ------------------------------------------------
//
// There is no deadline. A fault has no countdown, no expiry, no penalty at a
// moment in time; it bleeds the sector's health at its decay rate until it is
// solved. The screen tells the team WHAT is wrong; the binder tells them HOW.

const DEADLINE_KEYS = ['deadline', 'deadline_s', 'deadline_remaining_s', 'deadline_at', 'time_remaining', 'time_limit',
  'integrity_penalty', 'expired', 'expired_at', 'warned_30'];
const DEADLINE_EVENTS = ['deadline_expired', 'fault_failed', 'deadline_started', 'deadline_warning', 'fault_timeout', 'deadline_reset'];
const SECTOR_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'index.html'), 'utf8');
const SECTOR_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'sector.js'), 'utf8');
const SECTOR_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'sector.css'), 'utf8');

test('a fired fault carries no deadline fields, and F-302 / F-304 / F-404 have no countdown', () => {
  const game = running();
  for (const [code, sector] of [['F-201', 'POW'], ['F-302', 'WTR'], ['F-304', 'TRN'], ['F-404', 'TRN']]) {
    game.fireFault(code, sector);
    const f = game.findFault(sector, code);
    for (const k of DEADLINE_KEYS) assert.equal(k in f, false, `${code} carries ${k}`);
    assert.ok(f.decay_per_min > 0, `${code} has no decay`);
  }
  // the content's old deadline_s on the three special faults is inert
  const content = loadContent().faults.faults;
  assert.equal(content.find((f) => f.code === 'F-302').deadline_s, 480, 'the content still says 480 — and the engine ignores it');
  game.tick(15 * 60 * 1000);   // long past every old limit
  for (const [code, sector] of [['F-302', 'WTR'], ['F-304', 'TRN'], ['F-404', 'TRN']]) {
    const f = game.findFault(sector, code);
    assert.ok(f && !f.resolved, `${code} was closed by a clock`);
    assert.equal(f.status, 'ACTIVE');
  }
  for (const ev of DEADLINE_EVENTS) assert.equal(logEvents(game, ev).length, 0, `${ev} was logged`);
  assert.equal(logEvents(game, 'fault_fired').every((e) => !('deadline_s' in e)), true, 'fault_fired still logs a deadline');
});

test('decay bleeds the owner every second, stacks across faults, and stops the moment a fault is solved', () => {
  const game = running();
  game.fireFault('F-201', 'POW');            // 1.5 / min
  game.fireFault('F-202', 'POW');            // 1.0 / min
  const before = game.state.sectors.POW.integrity;
  game.tick(60000);
  assert.ok(Math.abs(game.state.sectors.POW.integrity - (before - 2.5)) < 0.01, 'two faults did not stack');
  const res = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-340', workers_assigned: 2 });
  assert.equal(res.accepted, true);
  const after = game.state.sectors.POW.integrity;
  game.tick(60000);
  assert.ok(Math.abs(game.state.sectors.POW.integrity - (after - 1.0)) < 0.01, 'the solved fault kept bleeding');
  game.pauseFault('POW', 'F-202', true);
  const paused = game.state.sectors.POW.integrity;
  game.tick(60000);
  assert.equal(game.state.sectors.POW.integrity, paused, 'a paused fault still bled');
});

test('the tick never expires, penalises or fails a fault, however long it runs', () => {
  const game = running();
  game.fireFault('F-101', 'POW');            // an incident: 0.8 / min, no old deadline
  game.fireFault('F-302', 'WTR');            // 3.0 / min, old 8:00 limit
  const pow = game.state.sectors.POW.integrity;
  const wtr = game.state.sectors.WTR.integrity;
  game.tick(9 * 60 * 1000);
  assert.ok(Math.abs(game.state.sectors.POW.integrity - (pow - 0.8 * 9)) < 0.05, 'POW lost more than decay');
  assert.ok(Math.abs(game.state.sectors.WTR.integrity - (wtr - 3.0 * 9)) < 0.05, 'WTR lost more than decay: a hidden penalty');
  assert.equal(game.findFault('WTR', 'F-302').status, 'ACTIVE');
  assert.equal(game.state.sectors.WTR.faults.some((f) => f.status === 'FAILED' || f.status === 'EXPIRED'), false);
  assert.equal(logEvents(game, 'deadline_expired').length + logEvents(game, 'fault_failed').length, 0);
});

test('a saved run from the deadline era loads with its clocks dead and its faults still open', () => {
  const game = running();
  game.fireFault('F-302', 'WTR');
  const snap = JSON.parse(JSON.stringify(game.serialise()));
  const f = snap.state.sectors.WTR.faults[0];
  Object.assign(f, { deadline_s: 480, deadline_remaining_s: 3, integrity_penalty: 15, expired: false, warned_30: false });
  snap.state.sectors.POW.faults.push({ ...f, id: 'F-legacy', code: 'F-201', deadline_remaining_s: 0, expired: true, expired_at: 'x', status: 'EXPIRED', resolved: false });
  const back = newGame();
  assert.equal(back.restore(snap), true);
  const wtr = back.findFault('WTR', 'F-302');
  const pow = back.findFault('POW', 'F-201');
  for (const k of DEADLINE_KEYS) { assert.equal(k in wtr, false, `restored fault carries ${k}`); assert.equal(k in pow, false, `legacy fault carries ${k}`); }
  assert.equal(pow.status, 'ACTIVE', 'a legacy EXPIRED-but-open fault is simply open');
  const integrity = back.state.sectors.WTR.integrity;
  back.tick(10000);
  assert.ok(back.state.sectors.WTR.integrity > integrity - 1, 'a legacy clock fired a penalty');
  for (const ev of DEADLINE_EVENTS) assert.equal(logEvents(back, ev).length, 0);
  // and the snapshot the new engine writes has nothing to migrate
  const fresh = JSON.parse(JSON.stringify(back.serialise()));
  for (const k of DEADLINE_KEYS) assert.equal(k in fresh.state.sectors.WTR.faults[0], false, `new snapshot writes ${k}`);
});

test('the sector is told what is wrong and what it pays — never crew, materials, procedure or where to look', () => {
  const game = running();
  game.patchConfig({ card_shows_dependency: true });   // even with the old hint switch on
  game.fireFault('F-201', 'POW');                       // flavour: "…; needs reservoir rating from WTR."
  const f = forSector(game, 'POW').sectors.POW.faults[0];
  for (const k of ['crew_required', 'resources_required', 'procedure', 'spec_refs', 'valid_codes', 'binder', 'table', ...DEADLINE_KEYS]) {
    assert.equal(k in f, false, `the sector frame carries ${k}`);
  }
  assert.equal(f.flavour, 'Turbine coolant pressure collapsing.', 'the dependency half leaked');
  assert.ok(!/WTR|reservoir rating|Appendix|binder|procedure/i.test(f.flavour));
  assert.equal(typeof f.decay_per_min, 'number');
  const dealt = game.state.sectors.POW.faults[0].reward;
  assert.equal(f.reward.text, dealt.display_label, 'the preview is the exact reward this instance was dealt');
  assert.ok(!/PARTS REQUIRED|CREW|MATERIAL/i.test(f.reward.text));
  assert.equal(typeof f.attempts, 'number');
  // the facilitator still sees the whole line
  const c = forControl(game).sectors.POW.faults[0];
  assert.equal(c.crew_required, 2);
  assert.deepEqual(c.resources_required, { parts: 2, water: 1 });
  assert.ok(/WTR/.test(c.flavour));
});

test('refusals name the problem and never the answer', () => {
  const game = running();
  game.patchConfig({ resolve_requires_resources: true });
  game.fireFault('F-201', 'POW');                       // crew 2; parts 2, water 1
  const crew = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-340', workers_assigned: 1 });
  assert.equal(crew.accepted, false);
  assert.equal(crew.reason, 'insufficient_crew');
  for (const k of ['crew_required', 'workforce_active', 'short', 'needed', 'missing']) assert.equal(k in crew, false, `crew refusal carries ${k}`);
  const many = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-340', workers_assigned: 99 });
  assert.equal(many.reason, 'invalid_workers');
  game.setInventory('POW', { parts: 0 });
  const mats = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-340', workers_assigned: 2 });
  assert.equal(mats.reason, 'insufficient_resources');
  for (const k of ['short', 'crew_required', 'resources_required']) assert.equal(k in mats, false, `materials refusal carries ${k}`);
  game.setInventory('POW', { parts: 3 });
  const wrong = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-999', workers_assigned: 2 });
  assert.equal(wrong.reason, 'invalid_code');
  for (const k of ['valid_codes', 'procedure', 'hint']) assert.equal(k in wrong, false);
  // the debrief still gets the numbers, in the log only
  const logged = logEvents(game, 'submit').find((e) => e.reason === 'insufficient_crew');
  assert.equal(logged.crew_required, 2);
  assert.equal(logged.workforce_active, 5);
  // and the screen's words for them
  for (const word of ['RESOLUTION REJECTED', 'INSUFFICIENT CREW', 'MATERIALS NOT READY', 'WORKER ASSIGNMENT INVALID']) {
    assert.ok(SECTOR_JS.includes(word), `the screen lacks "${word}"`);
  }
  assert.ok(!/needs \$\{v\.crew_required\}|Insufficient resources: \$\{/.test(SECTOR_JS), 'the screen still prints the numbers');
});

test('the reward is unchanged by the removal: previewed before, paid once after', () => {
  const game = running();
  game.fireFault('F-002', 'WTR');
  const inst = game.state.sectors.WTR.faults[0];
  const view = forSector(game, 'WTR').sectors.WTR.faults[0].reward;
  assert.ok(view && view.text === inst.reward.text && view.display === 'REPAIR REWARD: +1 PARTS', 'no exact preview before completion');
  assert.equal(view.claimed, false);
  const { res } = repair(game, 'F-002', 'WTR');
  assert.equal(res.accepted, true, res.reason);
  assert.equal(game.state.sectors.WTR.inventory.parts, 1, 'the reward part did not land');
  assert.equal(logEvents(game, 'reward_awarded').length, 1);
  assert.equal(forSector(game, 'WTR').sectors.WTR.recently_resolved[0].reward.result_text, '+1 PARTS');
});

test('the wall and the facilitator get no deadline either; the wall ranks faults by severity then age', () => {
  const game = running();
  game.fireFault('F-101', 'POW');   // sev 1
  game.fireFault('F-201', 'POW');   // sev 2
  const w = forBigscreen(game).sectors.POW.top_fault;
  assert.equal(w.code, 'F-201');
  for (const k of DEADLINE_KEYS) assert.equal(k in w, false, `the wall's fault carries ${k}`);
  const c = forControl(game).sectors.POW.faults[0];
  for (const k of DEADLINE_KEYS) assert.equal(k in c, false, `the facilitator's fault carries ${k}`);
  assert.equal('deadline_default_s' in game.cfg, false, 'the scenario still carries deadline defaults');
  assert.equal('deadline_penalty' in game.cfg, false);
  assert.equal('expired_faults_remain_solvable' in game.cfg, false);
});

test('the fault screen has one expanded card, compact rows, a status row and one action area — and nothing about deadlines or the answer', () => {
  // one card, one console: several faults are rows that swap the card, never stacked cards
  assert.equal((SECTOR_HTML.match(/id="card"/g) || []).length, 1);
  assert.equal((SECTOR_HTML.match(/id="code-input"/g) || []).length, 1);
  assert.ok(/id="fault-list"/.test(SECTOR_HTML));
  // nothing about deadlines, in markup, script or style
  for (const bad of ['card-deadline', 'card-time', 'card-penalty', 'NO DEADLINE', 'DEADLINE', 'Time remaining', 'card-hints', 'card-meta',
    'FAULT INDEX', 'TECHNICAL OPERATIONS BINDER', 'CREW REQUIRED', 'SPEND']) {
    assert.equal(SECTOR_HTML.includes(bad), false, `markup still has "${bad}"`);
    assert.equal(SECTOR_JS.includes(bad), false, `script still has "${bad}"`);
  }
  for (const bad of ['deadline', 'card-time', 'card-clock', 'card-penalty', 'card-hints', 'card-meta', 'fr-dl']) {
    assert.equal(SECTOR_CSS.includes(bad), false, `style still has "${bad}"`);
  }
  // the status row holds severity, decay and reward only; the action area the four controls
  const status = SECTOR_HTML.match(/<div class="card-status">([\s\S]*?)<\/div>\s*<!--/);
  assert.ok(status, 'no status row');
  assert.deepEqual((status[1].match(/id="([^"]+)"/g) || []).map((m) => m.slice(4, -1)), ['card-sev', 'card-decay', 'card-reward', 'card-reward-text', 'card-armed']);
  const console_ = SECTOR_HTML.match(/<div class="console" id="console">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/);
  assert.ok(console_, 'no action area');
  assert.deepEqual((console_[1].match(/id="([^"]+)"/g) || []).map((m) => m.slice(4, -1)), ['code-input', 'workers-select', 'submit-btn', 'console-msg', 'card-attempts']);
  // the code and title appear once each in the card
  const card = SECTOR_HTML.match(/<div class="panel card" id="card" hidden>([\s\S]*?)<\/section>/)[1];
  assert.equal((card.match(/id="card-code"/g) || []).length, 1);
  assert.equal((card.match(/id="card-name"/g) || []).length, 1);
  assert.equal((card.match(/id="card-sev"/g) || []).length, 1);
  // the decay chip reads the way the spec wants
  assert.ok(/DECAY −\$\{[^}]+\} HEALTH \/ MIN/.test(SECTOR_JS), 'decay is not printed as DECAY −rate HEALTH / MIN');
  // a fresh selection assigns one worker, not the answer
  assert.ok(!/Number\(f\.crew_required\)/.test(SECTOR_JS), 'the worker selector still defaults to the required crew');
});

// -- the city cycle ------------------------------------------------------------------

test('the upkeep pass: generated output, upkeep, shortage penalty, recovery, summary', () => {
  const game = running();
  const pow = game.state.sectors.POW;
  const wtr = game.state.sectors.WTR;
  pow.inventory = { power: 0, water: 0, parts: 3, med: 1 };   // will miss 1 water, after generating +3 power
  wtr.workforce.injured = 2; wtr.workforce.active = 6;
  game.state.sectors.MED.inventory.med = 3;
  // Output is generated by hand (v10): POW and WTR press the button before the round ends.
  assert.equal(game.generateOutput('POW', { by: 'POW' }).ok, true);
  assert.equal(game.generateOutput('WTR', { by: 'WTR' }).ok, true);

  const summary = game.cycleControl('process');
  assert.deepEqual(summary.sectors.POW.produced, { power: 3 }, 'the pass reports what POW generated');
  assert.equal(summary.round, 'R2');
  // POW: +3 power generated, then upkeep 2 power 1 water with no water at all →
  // UNPAID (2026-10-05): nothing is deducted, the stock stays, and the sector
  // loses a flat 10 Health once.
  assert.equal(pow.inventory.power, 3, 'a partial deduction was made');
  assert.equal(pow.inventory.water, 0);
  assert.deepEqual(summary.sectors.POW.shortfall, { water: 1 });
  assert.equal(summary.sectors.POW.status, 'UNPAID');
  assert.equal(summary.sectors.POW.integrity_delta, -game.cfg.upkeep_shortfall_health_penalty);
  assert.equal(summary.missed_upkeep_count, 1);
  assert.equal(summary.sectors.WTR.status, 'PAID');
  // WTR produced water and MED spent med to recover one injured worker
  assert.equal(wtr.inventory.water, 3 + 3 - 1);
  assert.equal(wtr.workforce.injured, 1);
  assert.equal(summary.sectors.WTR.recovered, 1);
  assert.equal(game.state.sectors.MED.inventory.med, 3 - 1, 'MED made nothing and spent 1');
  assert.equal(game.state.cycle.number, 2);
  const ev = logEvents(game, 'cycle_processed');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].summary.cycle, 1);
});

test('CT-005/CT-006: no clock charges upkeep — a paused city charges nothing, and activating the next round charges the outgoing one', () => {
  const game = running();
  game.pause();
  game.tick(600000);
  assert.equal(game.state.cycle.number, 1, 'a paused city charged upkeep');
  game.resume();
  game.tick(600000);
  assert.equal(game.state.cycle.number, 1, 'a clock charged upkeep');
  assert.equal(game.activateRound('R3').charged, 'R2');
  assert.equal(game.state.cycle.number, 2, 'the next round did not charge the outgoing one');
});

test('with auto_economy off the cycle is logged but moves nothing (contract §3.5)', () => {
  const game = running();
  game.patchConfig({ auto_economy: false });
  const before = JSON.stringify(game.state.sectors.POW.inventory);
  game.state.sectors.POW.inventory.power = 0;
  const snapshot = JSON.stringify(game.state.sectors.POW.inventory);
  const summary = game.cycleControl('process');
  assert.equal(JSON.stringify(game.state.sectors.POW.inventory), snapshot);
  assert.equal(summary.sectors.POW.integrity_delta, 0, 'no penalty either');
  assert.notEqual(before, snapshot);
});

test('brownout halves production and upkeep; DARK has no economy; a supply delay skips production', () => {
  const game = running();
  game.setStatus('WTR', 'BROWNOUT');
  game.setStatus('TRN', 'DARK');
  game.fireEvent('supply_delay', { target: 'POW' });
  const frame = forControl(game);
  assert.deepEqual(frame.sectors.WTR.production_next, { water: 1 }, 'floor(3 × 0.5)');
  assert.deepEqual(frame.sectors.WTR.upkeep_delivery, { power: 1, water: 0 });
  assert.deepEqual(frame.sectors.TRN.production_next, {});
  assert.deepEqual(frame.sectors.POW.production_next, {}, 'the delayed sector still shows production');
  assert.deepEqual(frame.sectors.MED.production_next, {}, 'MED never produces');
  game.cycleControl('process');
  assert.equal(game.hasEffect('no_production', 'POW'), false, 'the one-cycle effect is spent');
});

test('MED produces nothing: medical stock is finite, and no scenario falls back to a med line', () => {
  const content = loadContent();
  assert.equal(content.sectors.sectors.MED.produces, null, 'the content still says MED produces med');
  const lib = new ScenarioLibrary({ rounds, content });
  assert.deepEqual(lib.resolve('haven9-standard').sectors.MED.production, {});
  assert.deepEqual(lib.resolve('haven9-demo').sectors.MED.production, {});
  const game = running();
  const med = game.state.sectors.MED;
  assert.deepEqual(forSector(game, 'MED').sectors.MED.production_next, {});
  med.inventory.med = 2;
  game.cycleControl('process');                       // nobody injured: nothing spent, nothing made
  assert.equal(med.inventory.med, 2, 'a cycle made med');
  game.state.sectors.WTR.workforce.injured = 1;
  game.state.sectors.WTR.workforce.active = 7;
  // A round is charged once (2026-10-05), so the second pass is the next round's.
  game.setPhase('ROUND_3'); game.clock('start');
  game.cycleControl('process');                       // one recovery costs one med, and nothing refills it
  assert.equal(med.inventory.med, 1);
  assert.equal(game.state.sectors.WTR.workforce.injured, 0);
});

test('city stability: automatic formula reacts to damage; manual mode holds a number', () => {
  const game = running();
  const start = game.state.city_stability;
  assert.equal(start, 100);
  game.setStatus('AGR', 'BROWNOUT');
  game.setIntegrity('MED', 0);
  game.fireFault('F-301', 'POW');
  game.tick(1000);
  const w = game.cfg.stability.weights;
  assert.ok(game.state.city_stability < start - w.brownout_sector - w.dark_sector);
  game.setStability({ mode: 'manual', value: 55 });
  game.tick(1000);
  assert.equal(game.state.city_stability, 55);
  assert.equal(forControl(game).city_stability, 55, 'the facilitator sees the score');
  assert.equal(forBigscreen(game).city_stability, undefined, 'the wall is not sent an aggregate city figure');
  assert.equal(forSector(game, 'POW').city_stability, undefined, 'nor is a laptop');
});

// -- requests, transfers, TRN approval and MED healing --------------------------------
//
// The chain the room walks: a sector ASKS, the supplier FULFILS by raising a
// transfer, the Liaisons sign the paper, TRANSPORT APPROVES and only then does
// stock move. Healing is a separate chain that Transport has no part in: any
// sector asks, and only MEDICAL heals. Three approvals and three heals a round.

const ALL_SIX = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];

/** Ask, have the supplier fulfil it, and put the chit in Transport's hand. */
function readyTransfer(game, { from, to, resource, amount }) {
  const r = game.requestTransfer({ from, to, resource, amount, by: to });
  assert.equal(r.ok, true, 'request refused');
  const f = game.fulfillRequest(r.request.id, { by: from });
  assert.equal(f.ok, true, `fulfil refused: ${f.reason}`);
  assert.equal(game.confirmChit(f.transfer.id, true, { by: 'TRN' }).ok, true);
  return f.transfer;
}

test('every one of the six sectors can raise a resource request', () => {
  const game = running();
  for (const code of ALL_SIX) {
    const supplier = code === 'POW' ? 'WTR' : 'POW';
    const r = game.requestTransfer({ from: supplier, to: code, resource: 'parts', amount: 1, by: code });
    assert.equal(r.ok, true, `${code} could not request`);
    assert.equal(r.request.status, 'REQUESTED');
    assert.equal(r.request.requester, code);
    assert.equal(r.request.supplier, supplier);
    assert.equal(forSector(game, code).requests.some((x) => x.id === r.request.id), true, `${code} cannot see it`);
  }
  assert.equal(logEvents(game, 'request_created').length, 6);
});

test('every one of the six sectors can raise a resource transfer of its own stock', () => {
  const game = running();
  for (const code of ALL_SIX) {
    const receiver = code === 'POW' ? 'WTR' : 'POW';
    const t = game.createTransfer({ from: code, to: receiver, resource: 'parts', amount: 1, by: code });
    assert.equal(t.ok, true, `${code} could not transfer`);
    assert.equal(t.transfer.status, 'PENDING_TRN_APPROVAL');
    assert.equal(t.transfer.created_by, code);
  }
  // …but only its OWN stock.
  assert.equal(game.createTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'AGR' }).reason, 'not_supplier');
  assert.equal(forSector(game, 'TRN').transfer_queue.items.length, 6, 'all six land in the approval queue');
});

test('a request moves no stock and spends no allowance', () => {
  const game = running();
  const before = { pow: game.state.sectors.POW.inventory.power, med: game.state.sectors.MED.inventory.power };
  game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  assert.equal(game.state.sectors.POW.inventory.power, before.pow);
  assert.equal(game.state.sectors.MED.inventory.power, before.med);
  assert.equal(game.stampsUsed(), 0);
  assert.equal(forSector(game, 'TRN').transfer_queue.items.length, 0, 'a request is not Transport business');
});

test('creating a transfer moves no stock and spends no allowance', () => {
  const game = running();
  const before = game.state.sectors.POW.inventory.power;
  game.createTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'POW' });
  assert.equal(game.state.sectors.POW.inventory.power, before);
  assert.equal(game.stampsUsed(), 0);
});

test('the supplier can decline a request, and only the supplier can', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  assert.equal(game.declineRequest(r.request.id, { by: 'MED' }).reason, 'not_supplier');
  assert.equal(game.declineRequest(r.request.id, { by: 'WTR' }).reason, 'not_supplier');
  const d = game.declineRequest(r.request.id, { by: 'POW' });
  assert.equal(d.ok, true);
  assert.equal(d.request.status, 'DECLINED_BY_SUPPLIER');
  assert.equal(logEvents(game, 'request_declined').length, 1);
});

test('the supplier fulfils a request by raising a linked transfer, which is not approval', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  assert.equal(game.fulfillRequest(r.request.id, { by: 'MED' }).reason, 'not_supplier',
    'the requester cannot fulfil its own ask');

  const before = game.state.sectors.POW.inventory.power;
  const f = game.fulfillRequest(r.request.id, { by: 'POW' });
  assert.equal(f.ok, true);
  assert.equal(f.request.status, 'TRANSFER_CREATED');
  assert.equal(f.request.transfer_id, f.transfer.id);
  assert.equal(f.transfer.request_id, r.request.id);
  assert.equal(f.transfer.status, 'PENDING_TRN_APPROVAL', 'supplier consent is NOT approval');
  assert.equal(f.transfer.approved_at, null);
  assert.equal(game.state.sectors.POW.inventory.power, before, 'fulfilment moves nothing');
  assert.equal(game.stampsUsed(), 0, 'fulfilment spends no Transport allowance');
  assert.equal(logEvents(game, 'request_fulfilled').length, 1);
});

test('a supplier short of stock cannot fulfil', () => {
  const game = running();
  game.setInventory('POW', { power: 1 });
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  const f = game.fulfillRequest(r.request.id, { by: 'POW' });
  assert.equal(f.ok, false);
  assert.equal(f.reason, 'insufficient_stock_accept');
  assert.equal(game.findRequest(r.request.id).status, 'REQUESTED');
  assert.equal(game.state.sectors.MED.inventory.power, 3);
});

test('no sector but Transport can approve a transfer', () => {
  const game = running();
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 2 });
  for (const code of ALL_SIX.filter((c) => c !== 'TRN')) {
    const a = game.approveTransfer(t.id, { by: code });
    assert.equal(a.ok, false, `${code} approved a transfer`);
    assert.equal(a.reason, 'approval_trn_only');
  }
  assert.equal(game.state.sectors.MED.inventory.power, 3, 'nothing moved');
  assert.equal(game.stampsUsed(), 0, 'and no allowance was spent');
  assert.equal(game.approveTransfer(t.id, { by: 'TRN' }).ok, true);
});

test('only Transport is sent an approval queue, and only Medical a healing queue', () => {
  const game = running();
  game.injure('AGR', 1);
  game.requestHealing('AGR', { by: 'AGR' });
  readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  for (const code of ALL_SIX) {
    const f = forSector(game, code);
    assert.equal(!!f.transfer_queue, code === 'TRN', `${code} approval queue wrong`);
    assert.equal(!!f.healing_queue, code === 'MED', `${code} healing queue wrong`);
  }
});

test('a successful approval moves the full amount atomically and spends exactly one', () => {
  const game = running();
  const before = { pow: game.state.sectors.POW.inventory.power, med: game.state.sectors.MED.inventory.power };
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 2 });

  const a = game.approveTransfer(t.id, { by: 'TRN' });
  assert.equal(a.ok, true);
  assert.equal(a.transfer.status, 'DELIVERED');
  assert.equal(a.transfer.approved_by, 'TRN');
  assert.equal(game.state.sectors.POW.inventory.power, before.pow - 2);
  assert.equal(game.state.sectors.MED.inventory.power, before.med + 2);
  assert.equal(a.transfer.moved, 2);
  assert.equal(game.stampsUsed(), 1);
  assert.equal(a.transfer.round_approved, 'R2');

  const log = logEvents(game, 'transfer_approved')[0];
  assert.equal(log.moved, 2);
  assert.equal(log.used_after, 1);
  assert.equal(log.facilitator_override, false);
  assert.ok(log.t && log.round);
});

test('a failed approval moves zero and spends no allowance', () => {
  const game = running();
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 3 });
  game.setInventory('POW', { power: 2 });

  const a = game.approveTransfer(t.id, { by: 'TRN' });
  assert.equal(a.ok, false);
  assert.equal(a.reason, 'insufficient_stock_stamp');
  assert.equal(game.state.sectors.POW.inventory.power, 2, 'zero moved, not two');
  assert.equal(game.state.sectors.MED.inventory.power, 3);
  assert.equal(game.stampsUsed(), 0);
  assert.equal(game.findTransfer(t.id).status, 'PENDING_TRN_APPROVAL', 'still waiting');

  // The old part-delivery is still available as configuration.
  game.patchConfig({ insufficient_stock_behavior: 'legacy_partial_if_supported' });
  assert.equal(game.approveTransfer(t.id, { by: 'TRN' }).ok, true);
  assert.equal(game.state.sectors.POW.inventory.power, 0);
  assert.equal(game.state.sectors.MED.inventory.power, 5, 'two moved, not three');
});

test('Transport approves only three transfers in a round by default', () => {
  const game = running();
  game.setInventory('POW', { power: 10 });
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id);
  for (let i = 0; i < 3; i += 1) assert.equal(game.approveTransfer(ids[i], { by: 'TRN' }).ok, true);
  assert.equal(game.stampsUsed(), 3);

  const fourth = game.approveTransfer(ids[3], { by: 'TRN' });
  assert.equal(fourth.ok, false);
  assert.equal(fourth.reason, 'capacity');
  assert.equal(fourth.capacity, 3);
  assert.equal(game.findTransfer(ids[3]).status, 'PENDING_TRN_APPROVAL', 'it just waits');
  assert.equal(game.stampsUsed(), 3, 'the refusal cost nothing');
});

test('a new round restores Transport approvals; the economy pass alone does not', () => {
  const game = running();
  game.setInventory('POW', { power: 10 });
  for (let i = 0; i < 3; i += 1) {
    game.approveTransfer(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id, { by: 'TRN' });
  }
  assert.equal(game.stampsUsed(), 3);

  game.cycleControl('process');
  assert.equal(game.stampsUsed(), 3, 'the economy pass is not a refresh');
  assert.equal(forSector(game, 'TRN').transfer_queue.remaining, 0);

  game.setPhase('ROUND_3');
  assert.equal(game.stampsUsed(), 0, 'the new round hands the approvals back');
  assert.equal(forSector(game, 'TRN').transfer_queue.remaining, 3);
  assert.ok(logEvents(game, 'trn_approval_counter_reset').some((e) => e.by === 'round'));
});

test('Transport can decline a transfer, and that costs no allowance', () => {
  const game = running();
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 2 });
  assert.equal(game.declineTransfer(t.id, { by: 'AGR' }).reason, 'approval_trn_only');
  const d = game.declineTransfer(t.id, { by: 'TRN' });
  assert.equal(d.ok, true);
  assert.equal(d.transfer.status, 'DECLINED_BY_TRN');
  assert.equal(game.stampsUsed(), 0);
  assert.equal(game.state.sectors.MED.inventory.power, 3);
  assert.equal(forSector(game, 'TRN').transfer_queue.items.length, 0);
});

test('no approval until Transport confirms the physical chit', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  const f = game.fulfillRequest(r.request.id, { by: 'POW' });

  const early = game.approveTransfer(f.transfer.id, { by: 'TRN' });
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'chit_required');
  assert.equal(game.stampsUsed(), 0);

  game.confirmChit(f.transfer.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(f.transfer.id, { by: 'TRN' }).ok, true);
  assert.equal(logEvents(game, 'transfer_chit')[0].confirmed, true);
});

test('CT-001: unfinished paperwork survives an internal phase change, and expires only on an explicit timeout', () => {
  const game = running();
  const delivered = readyTransfer(game, { from: 'WTR', to: 'POW', resource: 'water', amount: 1 });
  game.approveTransfer(delivered.id, { by: 'TRN' });
  const openRequest = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' });
  const openTransfer = game.createTransfer({ from: 'AGR', to: 'MED', resource: 'parts', amount: 1, by: 'AGR' });
  game.injure('COM', 1);
  const openHeal = game.requestHealing('COM', { by: 'COM' });
  game.injure('WTR', 1);
  const healed = game.requestHealing('WTR', { by: 'WTR' });
  game.healWorker(healed.healing.id, { by: 'MED' });

  // The phase moves under the room. Nothing unfinished notices.
  game.setPhase('ROUND_3');
  assert.equal(game.findRequest(openRequest.request.id).status, 'REQUESTED', 'a phase change swept the queue');
  assert.equal(game.findHealing(openHeal.healing.id).status, 'WAITING_FOR_MED');
  assert.equal(game.findTransfer(delivered.id).status, 'DELIVERED', 'history is not rewritten');
  assert.equal(game.findHealing(healed.healing.id).status, 'HEALED');
  assert.equal(game.state.sectors.WTR.workforce.injured, 0, 'a healed worker stays healed');
  assert.equal(forSector(game, 'MED').healing_queue.items.length, 1, 'the open heal is still queued');

  // An operating cycle is not a sweep either: an agreed transfer stands until
  // it is completed, cancelled or declined.
  game.cycleControl('process');
  assert.equal(game.findRequest(openRequest.request.id).status, 'REQUESTED');
  const carried = game.findTransfer(openTransfer.transfer.id);
  assert.equal(carried.status, 'PENDING_TRN_APPROVAL', 'an accepted transfer was erased by the clock');
  const queue = forSector(game, 'TRN').transfer_queue.items;
  assert.equal(queue.length, 1, 'the transfer left the queue');

  // It completes through the ordinary flow — the chit is still required — and
  // it spends one of the slots the cycle just handed back.
  assert.equal(game.stampsUsed(), 0, 'the operating cycle returned the approvals');
  assert.equal(game.approveTransfer(carried.id, { by: 'TRN' }).reason, 'chit_required',
    'a carried transfer skipped the physical chit');
  assert.equal(game.confirmChit(carried.id, true, { by: 'TRN' }).ok, true);
  assert.equal(game.approveTransfer(carried.id, { by: 'TRN' }).ok, true);
  assert.equal(game.stampsUsed(), 1, 'a carried transfer did not consume a slot');

  // Expiry now needs an explicit timeout, and nothing else brings it on.
  game.patchConfig({ request_timeout_s: 60 });
  game.tick(61000);
  assert.equal(game.findRequest(openRequest.request.id).status, 'EXPIRED', 'the timeout did not fire');
  assert.equal(logEvents(game, 'request_expired').some((e) => e.reason === 'timeout'), true);
});

test('the facilitator can force an approval, and it is flagged as an override', () => {
  const game = running();
  game.setInventory('POW', { power: 10 });
  for (let i = 0; i < 3; i += 1) {
    game.approveTransfer(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id, { by: 'TRN' });
  }
  // Neither chit-confirmed nor within the allowance.
  const t = game.createTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'POW' });
  assert.equal(game.approveTransfer(t.transfer.id, { by: 'TRN' }).ok, false);

  const forced = game.approveTransfer(t.transfer.id, { by: 'facilitator', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.transfer.facilitator_override, true);
  assert.equal(logEvents(game, 'transfer_approved').at(-1).facilitator_override, true);
  assert.equal(logEvents(game, 'facilitator_force_transfer').length, 1);

  // The override is not a licence to invent stock.
  game.setInventory('POW', { power: 0 });
  const empty = game.createTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'POW' });
  assert.equal(game.approveTransfer(empty.transfer.id, { force: true }).reason, 'insufficient_stock_stamp');
});

test('the facilitator can reset the approval allowance by hand, and it is logged', () => {
  const game = running();
  game.setInventory('POW', { power: 10 });
  for (let i = 0; i < 3; i += 1) {
    game.approveTransfer(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id, { by: 'TRN' });
  }
  assert.equal(game.resetStamps('all', { by: 'facilitator' }).ok, true);
  assert.equal(game.stampsUsed(), 0);
  assert.equal(forControl(game).transfer_capacity.remaining, 3);
  assert.ok(logEvents(game, 'trn_approval_counter_reset').some((e) => e.by === 'facilitator'));
});

test('Transport capacity still bends to brownout and to temporary effects', () => {
  const game = running();
  assert.equal(game.trnCapacity(), 3);
  game.setStatus('TRN', 'BROWNOUT');
  assert.equal(game.trnCapacity(), game.cfg.brownout_effects.per_sector.TRN.transfer_capacity);
  game.setStatus('TRN', 'ACTIVE');
  game.fireEvent('transport_gridlock');
  assert.equal(game.trnCapacity(), 0);
  game.tick(181000);
  assert.equal(game.trnCapacity(), 3, 'the effect expires');
});

test('a worker loan moves people and is tracked as loaned/borrowed', () => {
  const game = running();
  const t = readyTransfer(game, { from: 'AGR', to: 'MED', resource: 'workers', amount: 2 });
  game.approveTransfer(t.id, { by: 'TRN' });
  assert.equal(game.state.sectors.AGR.workforce.active, 3);
  assert.equal(game.state.sectors.AGR.workforce.loaned, 2);
  assert.equal(game.state.sectors.MED.workforce.active, 7);
  assert.equal(forSector(game, 'AGR').sectors.AGR.workforce.total, 5);
});

test('a worker loan draws only on free workers: committed, brownout-held and temporary crew stay home', () => {
  const game = running();
  const pow = game.state.sectors.POW;
  assert.equal(game.transferableWorkers(pow), 5);

  // three of five committed to an upgrade: two can leave, not three
  assert.equal(game.commitWorkers('POW', 'GENERATOR_UPGRADE', 3).ok, true);
  assert.equal(game.transferableWorkers(pow), 2);
  assert.equal(forSector(game, 'POW').sectors.POW.workforce.transferable, 2);
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'workers', amount: 3, by: 'MED' });
  assert.equal(r.ok, true);
  const f = game.fulfillRequest(r.request.id, { by: 'POW' });
  assert.deepEqual([f.ok, f.reason, f.have, f.need], [false, 'insufficient_stock_accept', 2, 3]);

  // a temporary crew counts for a repair, never for a transfer
  deal(game, 'AGR_RELIEF_CREW');
  assert.equal(game.agrActivate('AGR_RELIEF_CREW', { by: 'AGR', target: { sector: 'POW' } }).ok, true);
  assert.equal(game.availableWorkers(pow), 3);
  assert.equal(game.transferableWorkers(pow), 2, 'a temporary worker was offered for transfer');

  // the two free workers can go, and the claim never outgrows the workers left behind
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'workers', amount: 2 });
  assert.equal(game.approveTransfer(t.id, { by: 'TRN' }).ok, true);
  assert.equal(pow.workforce.active, 3);
  assert.equal(game.committedWorkers(pow), 3);
  assert.equal(game.transferableWorkers(pow), 0);
  assert.ok(game.committedWorkers(pow) <= pow.workforce.active, 'more workers are committed than are left');

  // a brownout holds its two back as well
  game.releaseWorkers('POW', 'GENERATOR_UPGRADE');
  game.setStatus('POW', 'BROWNOUT');
  assert.equal(game.transferableWorkers(pow), 3 - game.cfg.brownout_effects.worker_penalty);
});

test('a sector sees only its own paperwork', () => {
  const game = running();
  game.requestTransfer({ from: 'WTR', to: 'POW', resource: 'water', amount: 2, by: 'POW' });
  game.createTransfer({ from: 'AGR', to: 'COM', resource: 'parts', amount: 1, by: 'AGR' });
  assert.equal(forSector(game, 'POW').requests.length, 1);
  assert.equal(forSector(game, 'POW').transfers.length, 0);
  assert.equal(forSector(game, 'MED').requests.length, 0);
  assert.equal(forSector(game, 'MED').transfers.length, 0);
  assert.equal(forSector(game, 'COM').transfers.length, 1);
});

// -- healing ---------------------------------------------------------------------------

test('any sector with an injured worker can ask, and the target is always Medical', () => {
  const game = running();
  for (const code of ALL_SIX) {
    game.injure(code, 1);
    const h = game.requestHealing(code, { by: code });
    assert.equal(h.ok, true, `${code} could not ask`);
    assert.equal(h.healing.target_sector, 'MED', `${code} aimed elsewhere`);
    assert.equal(h.healing.sector, code);
    assert.ok(h.healing.worker_id && h.healing.worker_label);
  }
  assert.equal(forSector(game, 'MED').healing_queue.items.length, 6);
  assert.equal(logEvents(game, 'heal_requested').length, 6);
  // There is no target to choose: the reducer takes a sector, never a target.
  assert.equal(logEvents(game, 'heal_requested').every((e) => e.target === 'MED'), true);
});

test('a healthy sector cannot put a worker forward, and nor can it ask twice for one worker', () => {
  const game = running();
  assert.equal(game.state.sectors.AGR.workforce.injured, 0);
  const none = game.requestHealing('AGR', { by: 'AGR' });
  assert.equal(none.ok, false);
  assert.equal(none.reason, 'worker_not_injured');

  game.injure('AGR', 1);
  assert.equal(game.requestHealing('AGR', { by: 'AGR' }).ok, true);
  const twice = game.requestHealing('AGR', { by: 'AGR' });
  assert.equal(twice.ok, false, 'one injured worker, one request');
  assert.equal(twice.reason, 'worker_not_injured');
  // A sector cannot ask on another sector's behalf.
  game.injure('COM', 1);
  assert.equal(game.requestHealing('COM', { by: 'AGR' }).reason, 'not_own_sector');
});

test('no sector but Medical can heal', () => {
  const game = running();
  game.injure('AGR', 1);
  const h = game.requestHealing('AGR', { by: 'AGR' });
  for (const code of ALL_SIX.filter((c) => c !== 'MED')) {
    const r = game.healWorker(h.healing.id, { by: code });
    assert.equal(r.ok, false, `${code} healed a worker`);
    assert.equal(r.reason, 'heal_med_only');
  }
  assert.equal(game.state.sectors.AGR.workforce.injured, 1, 'still injured');
  assert.equal(game.medHealsUsed(), 0, 'and no capacity was spent');
});

test('Medical heals an injured worker, spending exactly one heal', () => {
  const game = running();
  game.injure('COM', 1);
  const before = { injured: game.state.sectors.COM.workforce.injured, active: game.state.sectors.COM.workforce.active };
  const h = game.requestHealing('COM', { by: 'COM' });

  const done = game.healWorker(h.healing.id, { by: 'MED' });
  assert.equal(done.ok, true);
  assert.equal(done.healing.status, 'HEALED');
  assert.equal(done.healing.healed_by, 'MED');
  assert.equal(game.state.sectors.COM.workforce.injured, before.injured - 1);
  assert.equal(game.state.sectors.COM.workforce.active, before.active + 1);
  assert.equal(game.medHealsUsed(), 1);
  const log = logEvents(game, 'worker_healed')[0];
  assert.equal(log.sector, 'COM');
  assert.equal(log.used_after, 1);
  assert.ok(log.t && log.round);
});

test('a failed heal spends no capacity', () => {
  const game = running();
  game.injure('AGR', 1);
  const h = game.requestHealing('AGR', { by: 'AGR' });
  // The facilitator gets there first, through the existing recover path.
  game.recover('AGR', 1);
  const late = game.healWorker(h.healing.id, { by: 'MED' });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'worker_not_injured');
  assert.equal(game.medHealsUsed(), 0);
  assert.equal(logEvents(game, 'heal_refused').length, 1);
});

test('Medical heals only three a round by default', () => {
  const game = running();
  const ids = [];
  for (const code of ['POW', 'WTR', 'AGR', 'COM']) {
    game.injure(code, 1);
    ids.push(game.requestHealing(code, { by: code }).healing.id);
  }
  for (let i = 0; i < 3; i += 1) assert.equal(game.healWorker(ids[i], { by: 'MED' }).ok, true);
  assert.equal(game.medHealsUsed(), 3);

  const fourth = game.healWorker(ids[3], { by: 'MED' });
  assert.equal(fourth.ok, false);
  assert.equal(fourth.reason, 'med_capacity');
  assert.equal(fourth.capacity, 3);
  assert.equal(game.state.sectors.COM.workforce.injured, 1, 'the fourth is still hurt');
  assert.equal(game.medHealsUsed(), 3, 'the refusal cost nothing');
  assert.equal(forSector(game, 'MED').healing_queue.remaining, 0);
});

test('a new round restores healing capacity; the economy pass alone does not', () => {
  const game = running();
  // Keep the cycle's own MED recovery out of it — this is about the counter.
  game.patchConfig({ injured_recovery_per_round: 0 });
  for (const code of ['POW', 'WTR']) {
    game.injure(code, 1);
    game.healWorker(game.requestHealing(code, { by: code }).healing.id, { by: 'MED' });
  }
  assert.equal(game.medHealsUsed(), 2);

  game.cycleControl('process');
  assert.equal(game.medHealsUsed(), 2, 'the economy pass is not a refresh');
  assert.equal(forSector(game, 'MED').healing_queue.remaining, 1);

  game.setPhase('ROUND_3');
  assert.equal(game.medHealsUsed(), 0);
  assert.equal(forSector(game, 'MED').healing_queue.remaining, 3);
  assert.ok(logEvents(game, 'med_healing_counter_reset').some((e) => e.by === 'round'));
});

test('Medical can decline a healing request, and that costs no capacity', () => {
  const game = running();
  game.injure('AGR', 1);
  const h = game.requestHealing('AGR', { by: 'AGR' });
  assert.equal(game.declineHealing(h.healing.id, { by: 'AGR' }).reason, 'heal_med_only');
  const d = game.declineHealing(h.healing.id, { by: 'MED' });
  assert.equal(d.ok, true);
  assert.equal(d.healing.status, 'DECLINED_BY_MED');
  assert.equal(game.medHealsUsed(), 0);
  assert.equal(game.state.sectors.AGR.workforce.injured, 1);
  assert.equal(forSector(game, 'MED').healing_queue.items.length, 0);
});

test('Medical may ask for healing for its own injured worker, and heal it', () => {
  const game = running();
  game.injure('MED', 1);
  const h = game.requestHealing('MED', { by: 'MED' });
  assert.equal(h.ok, true);
  assert.equal(h.healing.sector, 'MED');
  assert.equal(h.healing.target_sector, 'MED');
  assert.equal(game.healWorker(h.healing.id, { by: 'MED' }).ok, true);
  assert.equal(game.state.sectors.MED.workforce.injured, 0);
  const log = logEvents(game, 'worker_healed')[0];
  assert.equal(log.sector, 'MED', 'the requester is recorded');
  assert.equal(log.healed_by, 'MED', 'and so is the healer');
});

test('the facilitator can force a heal and reset the healing allowance, both logged', () => {
  const game = running();
  for (const code of ['POW', 'WTR', 'AGR']) {
    game.injure(code, 1);
    game.healWorker(game.requestHealing(code, { by: code }).healing.id, { by: 'MED' });
  }
  assert.equal(game.medHealsUsed(), 3);
  game.injure('COM', 1);
  const h = game.requestHealing('COM', { by: 'COM' });
  assert.equal(game.healWorker(h.healing.id, { by: 'MED' }).reason, 'med_capacity');

  const forced = game.healWorker(h.healing.id, { by: 'facilitator', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.healing.facilitator_override, true);
  assert.equal(logEvents(game, 'facilitator_force_heal').length, 1);
  assert.equal(game.state.sectors.COM.workforce.injured, 0);

  assert.equal(game.resetHeals({ by: 'facilitator' }).ok, true);
  assert.equal(game.medHealsUsed(), 0);
  assert.ok(logEvents(game, 'med_healing_counter_reset').some((e) => e.by === 'facilitator'));
  assert.equal(forControl(game).healing_capacity.remaining, 3);
});

test('a dark Medical Bay heals nobody, and a dark Transport approves nothing', () => {
  const game = running();
  game.setStatus('MED', 'DARK');
  assert.equal(game.medCapacity(), 0);
  game.injure('AGR', 1);
  const h = game.requestHealing('AGR', { by: 'AGR' });
  assert.equal(game.healWorker(h.healing.id, { by: 'MED' }).reason, 'med_capacity');
  game.setStatus('TRN', 'DARK');
  assert.equal(game.trnCapacity(), 0);
});

test('the debrief keeps the whole chain: requests, fulfilment, approvals, heals and overrides', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  const f = game.fulfillRequest(r.request.id, { by: 'POW' });
  game.confirmChit(f.transfer.id, true, { by: 'TRN' });
  game.approveTransfer(f.transfer.id, { by: 'TRN' });
  const declined = game.requestTransfer({ from: 'WTR', to: 'MED', resource: 'water', amount: 1, by: 'MED' });
  game.declineRequest(declined.request.id, { by: 'WTR' });
  game.injure('AGR', 2);
  const h1 = game.requestHealing('AGR', { by: 'AGR' });
  game.healWorker(h1.healing.id, { by: 'MED' });
  const h2 = game.requestHealing('AGR', { by: 'AGR' });
  game.declineHealing(h2.healing.id, { by: 'MED' });

  const d = analyse(game.log.readAll(), { runId: 'test-run' }).rounds.R2;
  assert.equal(d.requests.created, 2);
  assert.equal(d.requests.fulfilled, 1);
  assert.equal(d.requests.declined, 1);
  assert.equal(d.transfers.created, 1);
  assert.equal(d.transfers.approved, 1);
  assert.equal(d.transfers.delivered, 1);
  assert.equal(d.healing.requested, 2);
  assert.equal(d.healing.healed, 1);
  assert.equal(d.healing.declined, 1);
  assert.ok(d.transfers.list.some((x) => x.status === 'DELIVERED'));
  assert.ok(d.healing.list.some((x) => x.status === 'HEALED'));
});

test('a snapshot from the one-array build is split into requests and transfers on restore', () => {
  const game = running();
  const legacy = {
    state: {
      ...game.state,
      requests: undefined,
      healing: undefined,
      trn_approvals_used_this_round: undefined,
      med_heals_used_this_round: undefined,
      stamps_this_round: 2,
      transfers: [
        { id: 'T-1', from: 'POW', to: 'MED', resource: 'power', amount: 2, status: 'REQUESTED', requested_at: new Date().toISOString() },
        { id: 'T-2', from: 'WTR', to: 'POW', resource: 'water', amount: 1, status: 'AGREED', requested_at: new Date().toISOString() },
        { id: 'T-3', from: 'AGR', to: 'MED', resource: 'parts', amount: 1, status: 'STAMPED', stamped_at: new Date().toISOString(), requested_at: new Date().toISOString() },
      ],
    },
  };
  assert.equal(game.restore(legacy), true);
  assert.equal(game.findRequest('T-1').status, 'REQUESTED');
  assert.equal(game.findRequest('T-1').supplier, 'POW');
  assert.equal(game.findTransfer('T-2').status, 'PENDING_TRN_APPROVAL');
  assert.equal(game.findTransfer('T-3').status, 'APPROVED');
  // The basis is the operating cycle now, so the legacy per-round counter is
  // no longer what Transport is measured by; the restored paperwork is.
  assert.equal(game.state.trn_approvals_used_this_round, 2, 'the old counter was dropped');
  assert.equal(game.medHealsUsed(), 0);
  assert.equal(game.state.stamps_this_round, undefined);
});

const economy = require('../lib/economy');
const economyFor = (game, code) => economy.productionFor(game, game.state.sectors[code]);

// -- COM: the city broadcast ------------------------------------------------------------
//
// The big screen's resource board is a public information layer COM keeps by
// hand. It is never read from inventory, never written to it, and it goes
// stale on purpose: freshness is a round count, never a clock.

const BOARD_ROLES = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];

test('only COM can edit the public big screen; the facilitator overrides and is logged as such', () => {
  const game = running();
  for (const code of BOARD_ROLES.filter((c) => c !== 'COM')) {
    const r = game.setBroadcastRow('POW', { power: 8 }, { by: code });
    assert.equal(r.ok, false, `${code} edited the board`);
    assert.equal(r.reason, 'com_edit_forbidden');
    assert.equal(game.setBroadcastAnnouncement({ headline: 'X' }, { by: code }).reason, 'com_edit_forbidden');
  }
  assert.equal(game.setBroadcastRow('POW', { power: 8 }, { by: 'COM' }).ok, true);
  const f = game.setBroadcastRow('WTR', { water: 1 }, { by: 'facilitator' });
  assert.equal(f.ok, true);
  assert.equal(logEvents(game, 'com_row_updated').at(-1).facilitator_override, true);
  assert.equal(logEvents(game, 'facilitator_com_override').length, 1);
  // Only COM's frame says the board is editable.
  for (const code of BOARD_ROLES) assert.equal(forSector(game, code).broadcast.editable, code === 'COM', `${code} editable wrong`);
});

test('changing COM displayed stock never changes real inventory', () => {
  const game = running();
  game.setInventory('POW', { power: 2 });
  const r = game.setBroadcastRow('POW', { power: 8, water: 9, med: 9, parts: 9 }, { by: 'COM' });
  assert.equal(r.ok, true);
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 8, 'the wall shows what COM reported');
  assert.equal(game.state.sectors.POW.inventory.power, 2, 'real stock untouched');
  assert.deepEqual(game.state.sectors.POW.inventory, { ...game.state.sectors.POW.inventory, power: 2 });
});

test('a COM save stamps the current round, and players see a round, not a clock', () => {
  const game = running();
  game.setPhase('ROUND_3');
  const r = game.setBroadcastRow('POW', { power: 2 }, { by: 'COM' });
  assert.equal(r.row.round, 'R3');
  assert.equal(r.freshness, 'CURRENT');
  const row = forBigscreen(game).broadcast.rows.POW;
  assert.equal(forSector(game, 'WTR').broadcast.rows, undefined, 'a table is not sent the board');
  assert.equal(row.round_number, 3);
  assert.equal(row.freshness, 'CURRENT');
  // The player-facing projection carries no timestamp field of any kind.
  for (const key of Object.keys(row)) assert.ok(!/(_at|time|stamp)/i.test(key), `player row leaks ${key}`);
  const a = game.setBroadcastAnnouncement({ headline: 'HOLD POWER', message: 'MED needs 2 power' }, { by: 'COM' });
  assert.equal(a.announcement.round, 'R3');
  for (const key of Object.keys(forBigscreen(game).broadcast.announcement)) assert.ok(!/(_at|time|stamp)/i.test(key), `announcement leaks ${key}`);
  // The audit trail keeps the backend timestamp.
  assert.ok(logEvents(game, 'com_row_updated')[0].t);
});

test('displayed values do not auto-sync after production, a transfer, or an AGR card', () => {
  const game = running();
  game.setBroadcastRow('POW', { power: 5 }, { by: 'COM' });
  game.setBroadcastRow('AGR', { parts: 1 }, { by: 'COM' });
  game.setInventory('POW', { power: 3 });
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 5, 'a stock change did not move the board');

  game.cycleControl('process');                                              // production + upkeep
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 5, 'production did not move the board');

  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  game.approveTransfer(t.id, { by: 'TRN' });
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 5, 'a transfer did not move the board');

  game.state.agr.offered = ['AGR_EMERGENCY_PARTS', 'AGR_POWER_SURGE', 'AGR_WATER_RESERVE'];
  assert.equal(game.agrActivate('AGR_EMERGENCY_PARTS', { by: 'AGR' }).ok, true);
  assert.equal(game.state.sectors.AGR.inventory.parts, 6, 'the card changed real stock');
  assert.equal(forBigscreen(game).broadcast.rows.AGR.parts, 1, 'but not the board');
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 5);
});

test('a row from last round is STALE, two rounds old is OUTDATED, never set is NOT UPDATED', () => {
  const game = running();
  game.setBroadcastRow('POW', { power: 5 }, { by: 'COM' });
  assert.equal(forBigscreen(game).broadcast.rows.POW.freshness, 'CURRENT');
  assert.equal(forBigscreen(game).broadcast.rows.WTR.freshness, 'NOT UPDATED');
  game.cycleControl('process');
  assert.equal(forBigscreen(game).broadcast.rows.POW.freshness, 'CURRENT', 'the economy pass aged the board');
  game.setPhase('ROUND_3');
  assert.equal(forBigscreen(game).broadcast.rows.POW.freshness, 'STALE');
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 5, 'values survive the round unchanged');
  game.setPhase('ROUND_4');
  assert.equal(forBigscreen(game).broadcast.rows.POW.freshness, 'OUTDATED');
  assert.equal(forBigscreen(game).broadcast.rows.POW.round_number, 2);
  assert.equal(forBigscreen(game).broadcast.round_number, 4);
});

test('COM publishes one priority announcement, replaces it, and clears it; nothing else moves', () => {
  const game = running();
  for (const code of BOARD_ROLES) forSector(game, code);     // the first projection settles lazy state
  const snap = JSON.stringify({ s: game.state.sectors, t: game.state.transfers, h: game.state.healing });
  assert.equal(game.setBroadcastAnnouncement({}, { by: 'COM' }).reason, 'empty_announcement');
  assert.equal(game.setBroadcastAnnouncement({ headline: 'MED NEEDS POWER', message: 'Send 2 power via TRN' }, { by: 'COM' }).ok, true);
  assert.equal(forSector(game, 'COM').broadcast.announcement.headline, 'MED NEEDS POWER');
  assert.equal(forSector(game, 'POW').broadcast.announcement_active, true, 'a table is told one exists');
  assert.equal(forSector(game, 'POW').broadcast.announcement, undefined, 'but never the words');
  game.setBroadcastAnnouncement({ headline: 'A'.repeat(60), message: 'B'.repeat(200) }, { by: 'COM' });
  const a = forBigscreen(game).broadcast.announcement;
  assert.equal(a.headline.length, 40, 'headline capped at 40');
  assert.equal(a.message.length, 160, 'message capped at 160');
  assert.equal(game.clearBroadcastAnnouncement({ by: 'AGR' }).reason, 'com_edit_forbidden');
  assert.equal(game.clearBroadcastAnnouncement({ by: 'COM' }).ok, true);
  assert.equal(forBigscreen(game).broadcast.announcement, null);
  assert.equal(JSON.stringify({ s: game.state.sectors, t: game.state.transfers, h: game.state.healing }), snap, 'the world is untouched');
  assert.equal(logEvents(game, 'com_announcement_published').length, 2);
  assert.equal(logEvents(game, 'com_announcement_cleared').length, 1);
});

// -- AGR: the random draw ----------------------------------------------------------------

test('exactly three unique cards are dealt for the round, from the enabled pool only', () => {
  const game = running();
  const agr = game.state.agr;
  assert.equal(agr.round, 'R2');
  assert.equal(agr.offered.length, 3);
  assert.equal(new Set(agr.offered).size, 3, 'duplicates dealt');
  const enabled = new Set(game.agrEnabledIds());
  for (const id of agr.offered) assert.ok(enabled.has(id), `${id} is not enabled`);
  assert.ok(!agr.offered.includes('AGR_WORKFORCE_RECOVERY'), 'the disabled card was dealt');
  assert.equal(forSector(game, 'AGR').agr_cards.offered.length, 3);
  assert.ok(logEvents(game, 'agr_random_offer_generated').some((e) => e.round === 'R2'));
});

test('a refresh, a reconnect and a reopened screen all show the same hand', () => {
  const game = running();
  const hand = [...game.state.agr.offered];
  // A "refresh"/"reconnect"/"reopen" is a new projection of the same state.
  for (let i = 0; i < 5; i += 1) assert.deepEqual(forSector(game, 'AGR').agr_cards.offered.map((c) => c.id), hand);
  // A restart from snapshot keeps the hand too.
  const again = newGame({ runId: 'agr-restore' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.deepEqual(again.state.agr.offered, hand, 'a restore redealt');
  // Two hands were dealt on the way here — Round 0's at the reset, Round 2's with the round — and none since.
  assert.equal(logEvents(game, 'agr_random_offer_generated').length, 2, 'a refresh, a reconnect or a restore dealt');
});

test('a new round deals a new hand, archives the old one, and last round\'s cards sit it out', () => {
  const game = running();
  // The draw rules under test, over the whole pool: the per-round risk pools
  // (2026-10-04) are their own test and are switched off here.
  game.patchConfig({ agr_risk_pool_by_round: { R2: [], R3: [], R4: [] } });
  game.state.agr.offered = []; game.agrEnsureOffer();
  const c1 = [...game.state.agr.offered];
  game.setPhase('ROUND_3');
  const c2 = [...game.state.agr.offered];
  assert.equal(c2.length, 3);
  assert.notDeepEqual(c2, c1);
  for (const id of c2) assert.ok(!c1.includes(id), `${id} repeated from the cycle before`);
  assert.deepEqual(game.state.agr.previous, c1);
  assert.equal(game.state.agr.history[0].round, 'R2');
  assert.ok(logEvents(game, 'agr_round_offer_archived').some((e) => e.round === 'R2'));
  // Two rounds back is fair game again.
  game.setPhase('ROUND_4');
  const c3 = game.state.agr.offered;
  for (const id of c3) assert.ok(!c2.includes(id), `${id} repeated from C2`);
});

test('the fallback fills from last round when fewer than three fresh cards remain', () => {
  const game = running();
  // Five enabled cards: three dealt this cycle leave two fresh for the next.
  const keep = ['AGR_POWER_SURGE', 'AGR_WATER_RESERVE', 'AGR_EMERGENCY_PARTS', 'AGR_CITY_RECOVERY', 'AGR_LOGISTICS_BOOST'];
  const all = game.agrPool().map((c) => c.id);
  game.patchConfig({ agr_disabled_cards: all.filter((id) => !keep.includes(id)), agr_risk_pool_by_round: { R2: [], R3: [], R4: [] } });
  game.setPhase('ROUND_3');
  const r3 = [...game.state.agr.offered];
  assert.equal(r3.length, 3);
  game.setPhase('ROUND_4');
  const r4 = game.state.agr.offered;
  assert.equal(r4.length, 3, 'still three');
  assert.equal(new Set(r4).size, 3, 'still unique');
  const fresh = keep.filter((id) => !r3.includes(id));
  for (const id of fresh) assert.ok(r4.includes(id), `fresh card ${id} was not dealt first`);
  assert.equal(r4.filter((id) => r3.includes(id)).length, 1, 'exactly one slot came from last cycle');
  for (const id of r4) assert.ok(keep.includes(id), 'a disabled card was dealt');
});

test('the same run and round deal the same hand; a different run deals differently', () => {
  const a = newGame({ runId: 'seeded-run' }); a.setPhase('ROUND_2');
  const b = newGame({ runId: 'seeded-run' }); b.setPhase('ROUND_2');
  const c = newGame({ runId: 'another-run' }); c.setPhase('ROUND_2');
  assert.deepEqual(a.state.agr.offered, b.state.agr.offered);
  const differs = ['ROUND_3', 'ROUND_4'].some((ph) => { a.setPhase(ph); c.setPhase(ph); return JSON.stringify(a.state.agr.offered) !== JSON.stringify(c.state.agr.offered); })
    || JSON.stringify(a.state.agr.offered) !== JSON.stringify(c.state.agr.offered);
  assert.ok(differs, 'two different runs dealt identical hands every cycle');
  assert.ok(logEvents(a, 'agr_random_offer_generated').every((e) => typeof e.seed === 'number'));
});

// -- AGR: selection and activation -------------------------------------------------------

test('AGR activates exactly one card a round; a second is refused, and only AGR may play', () => {
  const game = running();
  game.state.agr.offered = ['AGR_POWER_SURGE', 'AGR_WATER_RESERVE', 'AGR_EMERGENCY_PARTS'];
  for (const code of ['POW', 'WTR', 'MED', 'TRN', 'COM']) {
    assert.equal(game.agrActivate('AGR_POWER_SURGE', { by: code }).reason, 'agr_only', `${code} played a card`);
  }
  assert.equal(game.agrSelect('AGR_POWER_SURGE', { by: 'AGR' }).ok, true);
  const first = game.agrActivate('AGR_POWER_SURGE', { by: 'AGR' });
  assert.equal(first.ok, true);
  assert.equal(game.state.agr.used, true);
  assert.equal(game.state.agr.selected, 'AGR_POWER_SURGE');
  const second = game.agrActivate('AGR_WATER_RESERVE', { by: 'AGR' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'agr_card_already_used');
  assert.equal(game.state.sectors.WTR.inventory.water, 3, 'the second card did nothing');
  assert.equal(game.agrSelect('AGR_EMERGENCY_PARTS', { by: 'AGR' }).reason, 'agr_card_already_used');
  assert.equal(forSector(game, 'AGR').agr_cards.used, true);
});

test('a card not in the hand cannot be played; a failed activation does not spend the round', () => {
  const game = running();
  game.state.agr.offered = ['AGR_STABILISE_SECTOR', 'AGR_POWER_SURGE', 'AGR_WATER_RESERVE'];
  assert.equal(game.agrActivate('AGR_EMERGENCY_STOCKPILE', { by: 'AGR' }).reason, 'agr_card_not_in_offer');
  // Needs a target: refused, nothing spent.
  const noTarget = game.agrActivate('AGR_STABILISE_SECTOR', { by: 'AGR' });
  assert.equal(noTarget.reason, 'agr_target_required');
  // Bad target: refused, nothing spent.
  game.setStatus('COM', 'DARK');
  const dark = game.agrActivate('AGR_STABILISE_SECTOR', { by: 'AGR', target: { sector: 'COM' } });
  assert.equal(dark.reason, 'agr_invalid_target');
  assert.equal(game.state.agr.used, false, 'a refusal consumed the round');
  assert.equal(logEvents(game, 'agr_card_activation_refused').length, 3);
  // The same round's choice is still live.
  assert.equal(game.agrActivate('AGR_STABILISE_SECTOR', { by: 'AGR', target: { sector: 'POW' } }).ok, true);
  assert.equal(game.state.agr.used, true);
});

test('a new round clears the selection and deals again', () => {
  const game = running();
  const hand = [...game.state.agr.offered];
  game.state.agr.offered = ['AGR_POWER_SURGE', 'AGR_WATER_RESERVE', 'AGR_EMERGENCY_PARTS'];
  game.agrActivate('AGR_POWER_SURGE', { by: 'AGR' });
  assert.equal(game.state.agr.used, true);
  assert.equal(game.agrActivate('AGR_WATER_RESERVE', { by: 'AGR' }).reason, 'agr_card_already_used');
  game.setPhase('ROUND_3');
  assert.equal(game.state.agr.used, false);
  assert.equal(game.state.agr.selected, null);
  assert.equal(game.state.agr.round, 'R3');
  assert.notDeepEqual(game.state.agr.offered, hand);
  assert.equal(game.state.agr.offered.length, 3);
});

// -- AGR: the cards themselves -----------------------------------------------------------

/** Put a card in the hand so it can be played, whatever the draw was. */
function deal(game, ...ids) {
  game.state.agr.offered = ids.concat(['AGR_POWER_SURGE', 'AGR_WATER_RESERVE', 'AGR_EMERGENCY_PARTS']).slice(0, 3);
  if (!game.state.agr.offered.includes(ids[0])) game.state.agr.offered[0] = ids[0];
}

test('CITY RECOVERY: +10 to every active sector, capped at 100, and 0/DARK stays at 0', () => {
  const game = running();
  game.setIntegrity('POW', 60);
  game.setIntegrity('WTR', 95);
  game.setIntegrity('COM', 0);
  assert.equal(game.state.sectors.COM.status, 'DARK');
  deal(game, 'AGR_CITY_RECOVERY');
  const r = game.agrActivate('AGR_CITY_RECOVERY', { by: 'AGR' });
  assert.equal(r.ok, true);
  assert.equal(game.state.sectors.POW.integrity, 70);
  assert.equal(game.state.sectors.WTR.integrity, 100);
  assert.equal(game.state.sectors.COM.integrity, 0);
  assert.equal(game.state.sectors.COM.status, 'DARK');
  assert.equal(game.state.sectors.MED.integrity, 100, 'a full sector stays full');
  assert.equal(r.before.POW, 60); assert.equal(r.after.POW, 70);
  assert.equal(game.state.sectors.AGR.workforce.injured, 0, 'health, not workers');
});

test('EMERGENCY STOCKPILE: +5 power, +5 water, +2 med, +1 parts to AGR and nobody else', () => {
  const game = running();
  const before = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(game.state.sectors).map(([c, s]) => [c, s.inventory]))));
  deal(game, 'AGR_EMERGENCY_STOCKPILE');
  assert.equal(game.agrActivate('AGR_EMERGENCY_STOCKPILE', { by: 'AGR' }).ok, true);
  const agr = game.state.sectors.AGR.inventory;
  assert.equal(agr.power, before.AGR.power + 5);
  assert.equal(agr.water, before.AGR.water + 5);
  assert.equal(agr.med, before.AGR.med + 2);
  assert.equal(agr.parts, before.AGR.parts + 1);
  for (const code of Object.keys(before).filter((c) => c !== 'AGR')) {
    assert.deepEqual(game.state.sectors[code].inventory, before[code], `${code} changed`);
  }
  assert.equal(game.stampsUsed(), 0, 'no Transport allowance spent');
});

test('WORKFORCE RECOVERY: refuses an injured worker and finds no eligible one; MED stays required', () => {
  const game = running();
  game.injure('AGR', 1);
  game.patchConfig({ agr_disabled_cards: [] });
  deal(game, 'AGR_WORKFORCE_RECOVERY');
  const injured = game.agrActivate('AGR_WORKFORCE_RECOVERY', { by: 'AGR', target: { worker_id: 'AGR-W1', injured: true } });
  assert.equal(injured.ok, false);
  assert.equal(injured.reason, 'agr_injured_worker_blocked');
  const none = game.agrActivate('AGR_WORKFORCE_RECOVERY', { by: 'AGR', target: { worker_id: 'AGR-W9' } });
  assert.equal(none.reason, 'agr_no_valid_worker');
  assert.equal(game.state.sectors.AGR.workforce.injured, 1, 'still hurt');
  assert.equal(game.state.agr.used, false, 'the refusal cost nothing');
  // Medical still heals it.
  const h = game.requestHealing('AGR', { by: 'AGR' });
  assert.equal(game.healWorker(h.healing.id, { by: 'MED' }).ok, true);
  // And the card is out of the default draw.
  const fresh = running();
  assert.ok(fresh.cfg.agr_disabled_cards.includes('AGR_WORKFORCE_RECOVERY'));
  assert.equal(forSector(game, 'AGR').agr_cards.offered.find((c) => c.id === 'AGR_WORKFORCE_RECOVERY').workers.length, 0);
});

test('POWER SURGE and WATER RESERVE add exactly +3 once, and production is unchanged', () => {
  const game = running();
  const prodPow = JSON.stringify(economyFor(game, 'POW'));
  const prodWtr = JSON.stringify(economyFor(game, 'WTR'));
  deal(game, 'AGR_POWER_SURGE');
  assert.equal(game.agrActivate('AGR_POWER_SURGE', { by: 'AGR' }).ok, true);
  assert.equal(game.state.sectors.POW.inventory.power, 6);
  assert.equal(JSON.stringify(economyFor(game, 'POW')), prodPow, 'POW production changed');
  nextRound(game);                                       // a new round: a new hand
  const water = game.state.sectors.WTR.inventory.water;
  deal(game, 'AGR_WATER_RESERVE');
  assert.equal(game.agrActivate('AGR_WATER_RESERVE', { by: 'AGR' }).ok, true);
  assert.equal(game.state.sectors.WTR.inventory.water, water + 3);
  assert.equal(JSON.stringify(economyFor(game, 'WTR')), prodWtr, 'WTR production changed');
});

test('MEDICAL REINFORCEMENT: +1 heal this round only, and AGR still cannot heal', () => {
  const game = running();
  assert.equal(game.medCapacity(), 3);
  deal(game, 'AGR_MEDICAL_REINFORCEMENT');
  assert.equal(game.agrActivate('AGR_MEDICAL_REINFORCEMENT', { by: 'AGR' }).ok, true);
  assert.equal(game.medCapacity(), 4);
  assert.equal(forSector(game, 'MED').healing_queue.capacity, 4);
  game.injure('POW', 1);
  const h = game.requestHealing('POW', { by: 'POW' });
  assert.equal(game.healWorker(h.healing.id, { by: 'AGR' }).reason, 'heal_med_only');
  assert.equal(game.healWorker(h.healing.id, { by: 'MED' }).ok, true);
  nextRound(game);
  assert.equal(game.medCapacity(), 3, 'the round change did not end the bonus');
  assert.ok(logEvents(game, 'effect_ended').some((e) => e.kind === 'med_capacity'));
});

test('LOGISTICS BOOST: +1 approval this round only, and AGR still cannot approve', () => {
  const game = running();
  assert.equal(game.trnCapacity(), 3);
  deal(game, 'AGR_LOGISTICS_BOOST');
  // From Round 2 (AGR decisions, 2026-10-04) the slot is Transport's to
  // accept: the activation raises a proposal and nothing moves until TRN says so.
  const proposed = game.agrActivate('AGR_LOGISTICS_BOOST', { by: 'AGR' });
  assert.equal(proposed.ok && proposed.pending, true);
  assert.equal(game.trnCapacity(), 3, 'TRN gained before agreeing');
  assert.equal(game.agrSlotRespond(proposed.request.id, { accept: true, by: 'TRN' }).ok, true);
  assert.equal(game.trnCapacity(), 4);
  assert.equal(forSector(game, 'TRN').transfer_queue.capacity, 4);
  game.setInventory('POW', { power: 10 });
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id);
  assert.equal(game.approveTransfer(ids[0], { by: 'AGR' }).reason, 'approval_trn_only');
  for (const id of ids) assert.equal(game.approveTransfer(id, { by: 'TRN' }).ok, true, 'the fourth approval failed');
  nextRound(game);
  assert.equal(game.trnCapacity(), 2, 'the borrowed slot was not paid back next round');
  nextRound(game);
  assert.equal(game.trnCapacity(), 3, 'the bonus outlived the round');
});

test('CRISIS RESPONSE: +20 to the lowest active sector; AGR chooses among ties; DARK is skipped', () => {
  const game = running();
  game.setIntegrity('POW', 40);
  game.setIntegrity('WTR', 55);
  game.setIntegrity('COM', 0);
  deal(game, 'AGR_CRISIS_RESPONSE');
  assert.equal(game.agrActivate('AGR_CRISIS_RESPONSE', { by: 'AGR' }).ok, true);
  assert.equal(game.state.sectors.POW.integrity, 60);
  assert.equal(game.state.sectors.COM.integrity, 0, 'DARK is not the lowest');
  // A tie needs AGR's pick — in a new round, with a fresh hand.
  nextRound(game);
  game.setIntegrity('POW', 30);
  game.setIntegrity('WTR', 30);
  deal(game, 'AGR_CRISIS_RESPONSE');
  assert.deepEqual(forSector(game, 'AGR').agr_cards.offered[0].ties, ['POW', 'WTR']);
  const tie = game.agrActivate('AGR_CRISIS_RESPONSE', { by: 'AGR' });
  assert.equal(tie.reason, 'agr_target_required');
  assert.deepEqual(tie.ties, ['POW', 'WTR']);
  assert.equal(game.agrActivate('AGR_CRISIS_RESPONSE', { by: 'AGR', target: { sector: 'MED' } }).reason, 'agr_invalid_target');
  assert.equal(game.agrActivate('AGR_CRISIS_RESPONSE', { by: 'AGR', target: { sector: 'WTR' } }).ok, true);
  assert.equal(game.state.sectors.WTR.integrity, 50);
  assert.equal(game.state.sectors.POW.integrity, 30);
});

test('STABILISE SECTOR: +15 to one chosen active sector, capped at 100', () => {
  const game = running();
  game.setIntegrity('MED', 90);
  deal(game, 'AGR_STABILISE_SECTOR');
  assert.equal(game.agrActivate('AGR_STABILISE_SECTOR', { by: 'AGR', target: { sector: 'MED' } }).ok, true);
  assert.equal(game.state.sectors.MED.integrity, 100);
  assert.equal(game.state.sectors.POW.integrity, 100, 'only the chosen sector');
});

test('EMERGENCY PARTS: +3 parts to AGR only', () => {
  const game = running();
  deal(game, 'AGR_EMERGENCY_PARTS');
  assert.equal(game.agrActivate('AGR_EMERGENCY_PARTS', { by: 'AGR' }).ok, true);
  assert.equal(game.state.sectors.AGR.inventory.parts, 6);
  assert.equal(game.state.sectors.POW.inventory.parts, 3);
});

test('RELIEF CREW: one temporary worker for a chosen sector until the round turns', () => {
  const game = running();
  const pow = game.state.sectors.POW;
  const base = game.availableWorkers(pow);
  deal(game, 'AGR_RELIEF_CREW');
  assert.equal(game.agrActivate('AGR_RELIEF_CREW', { by: 'AGR', target: { sector: 'POW' } }).ok, true);
  assert.equal(game.availableWorkers(pow), base + 1);
  assert.equal(pow.workforce.active, 5, 'the base count is untouched');
  assert.equal(forSector(game, 'POW').sectors.POW.workforce.available, base + 1);
  nextRound(game);
  assert.equal(game.availableWorkers(pow), base, 'the round change did not end it');
  assert.equal(pow.workforce.injured, 0, 'nothing to do with injury');
});

test('RESERVE CACHE: exactly the one resource AGR chose', () => {
  const game = running();
  deal(game, 'AGR_RESERVE_CACHE');
  assert.equal(game.agrActivate('AGR_RESERVE_CACHE', { by: 'AGR' }).reason, 'agr_target_required');
  assert.equal(game.agrActivate('AGR_RESERVE_CACHE', { by: 'AGR', target: { resource: 'gold' } }).reason, 'agr_invalid_target');
  assert.equal(game.agrActivate('AGR_RESERVE_CACHE', { by: 'AGR', target: { resource: 'med' } }).ok, true);
  const inv = game.state.sectors.AGR.inventory;
  assert.equal(inv.med, 3);
  assert.equal(inv.power, 3); assert.equal(inv.water, 3); assert.equal(inv.parts, 3);
});

// -- AGR: across systems -----------------------------------------------------------------

test('resources a card created still need Transport to leave AGR', () => {
  const game = running();
  deal(game, 'AGR_EMERGENCY_STOCKPILE');
  game.agrActivate('AGR_EMERGENCY_STOCKPILE', { by: 'AGR' });
  const t = game.createTransfer({ from: 'AGR', to: 'MED', resource: 'power', amount: 2, by: 'AGR' });
  assert.equal(t.ok, true);
  assert.equal(t.transfer.status, 'PENDING_TRN_APPROVAL');
  assert.equal(game.state.sectors.MED.inventory.power, 3, 'nothing moved yet');
  assert.equal(game.approveTransfer(t.transfer.id, { by: 'AGR' }).reason, 'approval_trn_only');
  game.confirmChit(t.transfer.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(t.transfer.id, { by: 'TRN' }).ok, true);
  assert.equal(game.state.sectors.MED.inventory.power, 5);
  assert.equal(game.stampsUsed(), 1);
});

test('the facilitator can reroll, force a card, and disable one, each logged as an override', () => {
  const game = running();
  const before = [...game.state.agr.offered];
  assert.equal(game.agrReroll({ by: 'AGR' }).reason, 'agr_only');
  assert.equal(game.agrReroll({ by: 'facilitator' }).ok, true);
  assert.notDeepEqual(game.state.agr.offered, before);
  assert.equal(game.state.agr.offered.length, 3);
  assert.equal(logEvents(game, 'agr_admin_reroll').length, 1);

  game.agrActivate(game.state.agr.offered[0], { by: 'facilitator', force: true, target: { sector: 'POW', resource: 'power' } });
  assert.equal(game.state.agr.used, true);
  assert.equal(logEvents(game, 'agr_admin_force_activate').length, 1);
  assert.equal(logEvents(game, 'agr_card_activated').at(-1).facilitator_override, true);
  assert.equal(game.agrReroll({ by: 'facilitator' }).reason, 'agr_card_already_used', 'no reroll after the choice is spent');

  assert.equal(game.agrSetCardEnabled('AGR_POWER_SURGE', false).ok, true);
  assert.ok(!game.agrEnabledIds().includes('AGR_POWER_SURGE'));
  game.setRound('R3');
  assert.ok(!game.state.agr.offered.includes('AGR_POWER_SURGE'));
  assert.equal(forControl(game).agr.pool.find((c) => c.id === 'AGR_POWER_SURGE').enabled, false);
});

test('the wall is sent the movement it may watch, never what anyone holds, and nothing when the scenario says so', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 2, by: 'MED' });
  let w = forBigscreen(game);
  assert.equal(w.requests.length, 1);
  assert.equal(w.requests[0].status, 'REQUESTED');
  assert.equal(w.transfers.length, 0);
  const f = game.fulfillRequest(r.request.id, { by: 'POW' });
  game.confirmChit(f.transfer.id, true, { by: 'TRN' });
  game.approveTransfer(f.transfer.id, { by: 'TRN' });
  w = forBigscreen(game);
  const t = w.transfers.find((x) => x.id === f.transfer.id);
  assert.equal(t.status, 'DELIVERED', 'a just-delivered transfer is still shown so the wall can animate it');
  assert.deepEqual(Object.keys(t).sort(), ['amount', 'approved_at', 'from', 'id', 'request_id', 'resource', 'status', 'to', 'updated_at']);
  assert.equal(w.sectors.POW.inventory === undefined || typeof w.sectors.POW.inventory === 'object', true);
  game.patchConfig({ show_completed_transfer_on_wall: false });
  w = forBigscreen(game);
  assert.equal(w.requests.length + w.transfers.length, 0, 'the scenario switch keeps movement off the wall');
});

test('only AGR is dealt the hand, and nobody is shown the deck', () => {
  const game = running();
  for (const code of BOARD_ROLES) assert.equal(!!forSector(game, code).agr_cards, code === 'AGR', `${code} hand wrong`);
  assert.equal(forSector(game, 'AGR').agr_cards.pool, undefined, 'AGR sees the deck');
  assert.equal(forBigscreen(game).agr_cards, undefined);
  assert.ok(forControl(game).agr.pool.length >= 12);
});

test('the debrief keeps COM edits, announcements, AGR offers, activations, refusals and rerolls', () => {
  const game = running();
  game.setBroadcastRow('POW', { power: 2 }, { by: 'COM' });
  game.setBroadcastAnnouncement({ headline: 'HOLD', message: 'x' }, { by: 'COM' });
  game.agrReroll({ by: 'facilitator' });
  deal(game, 'AGR_STABILISE_SECTOR');
  game.agrActivate('AGR_STABILISE_SECTOR', { by: 'AGR' });                       // refused: no target
  game.agrActivate('AGR_STABILISE_SECTOR', { by: 'AGR', target: { sector: 'POW' } });
  const d = analyse(game.log.readAll(), { runId: 'test-run' }).rounds.R2;
  assert.ok(d, 'the run log still folds by backend round');
  assert.equal(d.broadcast.row_updates, 1);
  assert.equal(d.broadcast.announcements, 1);
  // The hand is dealt by the operating cycle, not by entering a round, so the
  // offer for this one was dealt before R2 began; the reroll is R2's.
  assert.ok(d.agr.offers >= 0);
  assert.equal(d.agr.rerolls, 1);
  assert.equal(d.agr.refused, 1);
  assert.equal(d.agr.activations, 1);
  assert.equal(d.agr.cards.AGR_STABILISE_SECTOR, 1);
  assert.ok(d.agr.list.some((x) => x.kind === 'activated' && x.before && x.after));
});

// -- v9: the city board lives on the wall ---------------------------------------------
//
// A table's console is local truth. The city's reported figures are COM's to
// publish and the wall's to show; a laptop gets the round and one flag.

const SECTOR_INDEX = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'index.html'), 'utf8');
const SECTOR_SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'sector.js'), 'utf8');

test('a sector under 30 washes its console red, and the console still works through it', () => {
  // THE TRIGGER. The server's CRITICAL is the usual road in, and it is the
  // scenario's own threshold — but a BROWNOUT sector keeps the word BROWNOUT
  // however badly hurt it is, so the health band counts too. A sector at 0 is
  // DARK and gets the offline curtain instead of a warning.
  const game = newGame();
  assert.equal(game.cfg.critical_below, 30, 'the threshold this is written against moved');
  const word = (code) => forSector(game, code).sectors[code].status_word;
  game.setIntegrity('POW', 30);
  assert.notEqual(word('POW'), 'CRITICAL', '30 is not yet under 30');
  game.setIntegrity('POW', 29);
  assert.equal(word('POW'), 'CRITICAL', 'the server does not call 29 critical');
  game.setIntegrity('POW', 0);
  assert.equal(word('POW'), 'DARK');

  const branch = SECTOR_SCRIPT.slice(SECTOR_SCRIPT.indexOf('const critical = word'), SECTOR_SCRIPT.indexOf("body.classList.toggle('is-brownout'"));
  assert.ok(/word !== 'DARK'/.test(branch), 'a DARK sector would be washed as well as curtained');
  assert.ok(/word === 'CRITICAL'/.test(branch), "the server's own word does not light it");
  assert.ok(/U\.integrityClass\(Number\(mine\.integrity\)\) === 'critical'/.test(branch),
    'a brownout sector under 30 would never light it');
  assert.ok(/show\(\$\('critical-overlay'\), critical\)/.test(SECTOR_SCRIPT), 'nothing shows the wash');
  assert.ok(/id="critical-overlay"/.test(SECTOR_INDEX), 'the console has no wash to show');

  // THE PROMISE. It is a warning, not a curtain: no clicks, no content, and a
  // gradient that is fully transparent through the middle of the screen where
  // the figures and the repair field are.
  const rule = SECTOR_CSS.match(/\.critical-overlay \{([^}]*)\}/)[1];
  assert.ok(/pointer-events: none/.test(rule), 'the wash eats the clicks underneath it');
  assert.ok(/rgba\(232, 90, 90, 0\) 3\d%/.test(rule), 'the middle of the wash is not clear');
  assert.ok(!/rgba\([^)]*\)\s*0%/.test(rule), 'the wash is opaque at its centre');
  assert.equal(SECTOR_INDEX.match(/id="critical-overlay"[^>]*>([\s\S]*?)<\/div>/)[1].trim(), '',
    'the wash carries content that would cover the console');

  // It sits under the curtain and under the facilitator's emergency.
  const z = (sel) => Number((SECTOR_CSS.match(new RegExp(`\\${sel} \\{[^}]*z-index: (\\d+)`, 's')) || [])[1]);
  assert.ok(z('.critical-overlay') < z('.overlay'), 'the wash outranks the offline curtain');
  assert.ok(SECTOR_CSS.indexOf('.critical-overlay {') > SECTOR_CSS.indexOf('.overlay {'),
    'the base overlay rule would override the wash');
});

test('POW, WTR, MED, TRN and AGR are not sent the six-sector board; COM and the wall are', () => {
  const game = running();
  game.setBroadcastRow('POW', { power: 5 }, { by: 'COM' });
  game.setBroadcastAnnouncement({ headline: 'HOLD', message: 'Route parts to POW' }, { by: 'COM' });
  for (const code of ['POW', 'WTR', 'MED', 'TRN', 'AGR']) {
    const b = forSector(game, code).broadcast;
    assert.equal(b.rows, undefined, `${code} carries the board`);
    assert.equal(b.announcement, undefined, `${code} carries the announcement text`);
    assert.equal(b.editable, false);
    assert.equal(b.announcement_active, true);
    assert.equal(typeof b.round_number, 'number');
    assert.ok(!JSON.stringify(forSector(game, code)).includes('Route parts to POW'), `${code}'s frame carries the message`);
  }
  const com = forSector(game, 'COM').broadcast;
  assert.deepEqual(Object.keys(com.rows).sort(), ['AGR', 'COM', 'MED', 'POW', 'TRN', 'WTR']);
  assert.equal(com.editable, true);
  assert.equal(com.announcement.headline, 'HOLD');
  const wall = forBigscreen(game).broadcast;
  assert.deepEqual(Object.keys(wall.rows).sort(), ['AGR', 'COM', 'MED', 'POW', 'TRN', 'WTR']);
  assert.equal(wall.rows.POW.power, 5);
  assert.equal(wall.rows.POW.freshness, 'CURRENT');
  assert.equal(wall.rows.WTR.freshness, 'NOT UPDATED');
  assert.equal(wall.announcement.headline, 'HOLD');
  assert.equal(forControl(game).broadcast.editable, true, 'the facilitator keeps the override editor');
});

test('no sector screen is told the phase; it gets the round number and the round timer', () => {
  const game = running();
  for (const code of BOARD_ROLES) {
    const f = forSector(game, code);
    assert.equal(f.round, undefined, `${code} was told the round`);
    assert.equal(f.round_name, undefined);
    assert.equal(f.phase, undefined, `${code} was told the phase`);
    assert.equal(f.phase_name, undefined);
    assert.equal(f.period_number, 2);
    assert.equal(f.broadcast.round_number, 2);
  }
  game.setPhase('ROUND_3');
  assert.equal(forSector(game, 'AGR').broadcast.round_number, 3);
  assert.ok(!/id="hdr-phase"/.test(SECTOR_INDEX), 'the header still counts down to a cycle');
});

test("a sector sees its own real stock and never another sector's", () => {
  const game = running();
  game.setInventory('POW', { power: 7 });
  const pow = forSector(game, 'POW').sectors;
  assert.equal(pow.POW.inventory.power, 7);
  for (const code of BOARD_ROLES.filter((c) => c !== 'POW')) {
    assert.equal(pow[code].inventory, undefined, `POW can see ${code}'s stock`);
    assert.equal(forSector(game, code).sectors.POW.inventory, undefined, `${code} can see POW's stock`);
  }
});

test("the board is COM's report, untouched by production, upkeep, a transfer, a reward, a card or a round", () => {
  const game = running();
  game.setBroadcastRow('POW', { power: 9, water: 9, parts: 9 }, { by: 'COM' });
  game.setBroadcastRow('AGR', { parts: 9 }, { by: 'COM' });
  const wall = () => forBigscreen(game).broadcast.rows;
  game.cycleControl('process');                                   // production and upkeep
  assert.equal(wall().POW.power, 9, 'the cycle moved the board');
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  game.approveTransfer(t.id, { by: 'TRN' });
  assert.equal(wall().POW.power, 9, 'a transfer moved the board');
  const def = loadContent().faults.faults.find((f) => f.code === 'F-001');
  game.fireFault('F-001', 'POW');
  submitCode(game, { sector: 'POW', fault_code: 'F-001', code: def.valid_codes[0], workers_assigned: def.crew_required });
  assert.equal(wall().POW.water, 9, 'a reward moved the board');
  game.state.agr.offered = ['AGR_EMERGENCY_PARTS', 'AGR_POWER_SURGE', 'AGR_WATER_RESERVE'];
  assert.equal(game.agrActivate('AGR_EMERGENCY_PARTS', { by: 'AGR' }).ok, true);
  assert.equal(wall().AGR.parts, 9, 'a card moved the board');
  game.setRound('R3');
  assert.equal(wall().POW.power, 9, 'the round change moved the board');
  assert.equal(wall().POW.freshness, 'STALE');
  assert.notEqual(game.state.sectors.POW.inventory.power, 9, 'real stock and the board have parted, as they should');
});

test('the sector features survive the removal: faults, upkeep, healing, approvals, cards, stock', () => {
  const game = running();
  game.fireFault('F-201', 'POW');
  game.injure('AGR', 1);
  game.requestHealing('AGR', { by: 'AGR' });
  readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  const pow = forSector(game, 'POW');
  assert.equal(pow.sectors.POW.faults.length, 1);
  assert.ok(pow.sectors.POW.upkeep_delivery && pow.sectors.POW.inventory && pow.sectors.POW.workforce);
  assert.equal(forSector(game, 'MED').healing_queue.items.length, 1);
  assert.equal(forSector(game, 'TRN').transfer_queue.items.length, 1);
  assert.equal(forSector(game, 'AGR').agr_cards.offered.length, 3);
  for (const code of BOARD_ROLES) {
    assert.equal(forSector(game, code).broadcast.rows === undefined, code !== 'COM', `${code} board presence wrong`);
  }
});

test("the sector markup has no city table, no legend, an announcement nudge, and COM's controls", () => {
  assert.equal(SECTOR_INDEX.includes('bc-key'), false, 'the legend is still there');
  assert.equal(SECTOR_SCRIPT.includes('bc-v'), false, 'the read-only board cells are still built');
  assert.equal(SECTOR_SCRIPT.includes("'CITY BIG SCREEN'"), false, 'a read-only board title remains');
  assert.ok(/id="banner-city"/.test(SECTOR_INDEX), 'no announcement nudge');
  assert.ok(/CITY ANNOUNCEMENT UPDATED/.test(SECTOR_INDEX));
  assert.ok(/id="bc-rows"/.test(SECTOR_INDEX) && /id="bc-publish"/.test(SECTOR_INDEX) && /id="bc-clear"/.test(SECTOR_INDEX), 'COM lost a control');
  assert.ok(/CITY BIG SCREEN CONTROL/.test(SECTOR_INDEX));
  // The panel became a page (2026-09-24): the deck offers it to COMM alone.
  assert.ok(/show\(\$\('deck-bigscreen'\), editable\)/.test(SECTOR_SCRIPT), 'the page is not gated to COM');
  assert.ok(/show\(\$\('intel-block'\), SECTOR === 'COM'/.test(SECTOR_SCRIPT), 'intelligence is not gated to COM');
  assert.ok(/show\(\$\('banner-city'\), !!\(b && !editable && b\.announcement_active\)\)/.test(SECTOR_SCRIPT), 'the nudge is not gated to non-COM');
});

// -- v10: one clock, the round's ------------------------------------------------------
//
// Upkeep falls due when the round ends; POW and WTR generate their output by
// hand, once a round; the word CYCLE leaves the tables' screens and stays in
// the charter's history.

const KIT_JS = fs.readFileSync(path.join(__dirname, '..', 'tools', 'kit', 'build_kit.js'), 'utf8');
const BINDER_JS = fs.readFileSync(path.join(__dirname, '..', 'tools', 'kit', 'build_binders.js'), 'utf8');

test('the sector screen: the round as a number and ROUND TIME as its clock; nothing counts down to a cycle', () => {
  // What the room reads: comments and element ids are not on the screen.
  const visible = SECTOR_INDEX.replace(/<!--[\s\S]*?-->/g, '').replace(/\s(?:id|class)="[^"]*"/g, '');
  assert.ok(/Current round/.test(visible), 'the header lost the round');
  // The number, never a name, and never the old per-round mechanics wording.
  for (const bad of ['NEXT CYCLE UPKEEP', 'THIS CYCLE', 'CYCLE OUTPUT', '/ CYCLE', 'OPERATING CYCLE']) {
    assert.ok(!SECTOR_SCRIPT.includes(bad), `sector.js still carries ${bad}`);
  }
  for (const good of ['Round time', 'NEXT UPKEEP', 'ROUND OUTPUT', 'HEALING THIS ROUND',
    'TRANSFER APPROVALS', 'INTERVENTIONS THIS ROUND', 'CITY BIG SCREEN CONTROL', 'OUTPUT ALREADY GENERATED THIS ROUND']) {
    assert.ok(SECTOR_INDEX.includes(good), `index.html lacks ${good}`);
  }
  for (const bad of ['BREATHER', 'DEBRIEF', 'REFLECTION', 'REST PERIOD']) {
    assert.ok(!SECTOR_INDEX.includes(bad), `index.html still offers ${bad}`);
    assert.ok(!SECTOR_SCRIPT.includes(bad), `sector.js still offers ${bad}`);
  }
  assert.ok(!/Core output/.test(SECTOR_INDEX), 'CORE OUTPUT is still on the generic top bar');
});

test("the charter's history keeps its Cycles; the scenario phases keep their names", () => {
  assert.ok(KIT_JS.includes('Ratified Cycle 12 · Amended Cycle 31'));
  assert.ok(/Non-Routine Authorisation/.test(fs.readFileSync(path.join(__dirname, '..', 'tools', 'kit', 'binder_compact.js'), 'utf8')), 'the binder lost its Appendix C');
  const game = running();
  const ids = (game.rounds.phases || []).map((p) => p.id);
  assert.ok(ids.includes('ROUND_0') && ids.includes('ROUND_4'), 'the phases are not the rounds');
  // The round's own name survives in the data file as history for the
  // facilitator's runbook — and reaches no screen. See round-flow.test.js.
  assert.equal(game.roundConfig('R2').name, 'Round 2');   // a round is its number since 2026-10-05: no title, not even in the table
});

test('MED sees the round timer and no production line', () => {
  const game = running();
  const f = forSector(game, 'MED');
  assert.equal(f.round, undefined);
  assert.equal(f.period_number, 2);
  assert.equal(f.master_clock.running, true);
  assert.equal(f.round_clock.running, true);
  assert.ok(f.round_clock.remaining_s > 0);
  assert.equal(f.sectors.MED.round_output, null, 'MED has no output panel');
  assert.deepEqual(f.sectors.MED.production_next, {});
  assert.ok(!/id="hdr-phase"/.test(SECTOR_INDEX) && /id="hdr-round-clock"/.test(SECTOR_INDEX));
  assert.ok(!/production-next/.test(SECTOR_INDEX), 'the upkeep panel still has a production row');
});

test('MED: HEALING THIS ROUND reads 0 / 3 USED · 3 LEFT when unused, and the queue still heals', () => {
  const game = running();
  let q = forSector(game, 'MED').healing_queue;
  assert.equal(q.used, 0); assert.equal(q.capacity, 3); assert.equal(q.remaining, 3);
  game.injure('POW', 1);
  const h = game.requestHealing('POW', { by: 'POW' });
  assert.equal(game.healWorker(h.healing.id, { by: 'MED' }).ok, true);
  q = forSector(game, 'MED').healing_queue;
  assert.equal(q.used, 1); assert.equal(q.remaining, 2);
  assert.ok(/USED · \$\{left\} LEFT/.test(SECTOR_SCRIPT), 'the capacity line is not USED · LEFT');
});

test('POW: ROUND OUTPUT is +3 power, generated once a round, into the real tray', () => {
  const game = running();
  const pow = game.state.sectors.POW;
  let ro = forSector(game, 'POW').sectors.POW.round_output;
  assert.deepEqual(ro.base, { power: 3 });
  assert.deepEqual(ro.amount, { power: 3 });
  assert.equal(ro.used, false); assert.equal(ro.available, true); assert.equal(ro.manual, true);
  const before = pow.inventory.power;
  const r = game.generateOutput('POW', { by: 'POW' });
  assert.equal(r.ok, true); assert.deepEqual(r.added, { power: 3 });
  assert.equal(pow.inventory.power, before + 3);
  ro = forSector(game, 'POW').sectors.POW.round_output;
  assert.equal(ro.used, true); assert.equal(ro.available, false); assert.deepEqual(ro.added, { power: 3 });
  assert.equal(game.generateOutput('POW', { by: 'POW' }).reason, 'already_generated');
  assert.equal(pow.inventory.power, before + 3, 'a second press added nothing');
  assert.equal(game.generateOutput('POW', { by: 'WTR' }).reason, 'not_your_sector');
  assert.equal(game.generateOutput('MED', { by: 'MED' }).reason, 'no_output');
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, null, "COM's board did not move");
  const ev = logEvents(game, 'round_output');
  assert.equal(ev.length, 1); assert.equal(ev[0].sector, 'POW');
});

test('WTR: ROUND OUTPUT is +3 water, once a round; the next round opens it again', () => {
  const game = running();
  const wtr = game.state.sectors.WTR;
  const before = wtr.inventory.water;
  assert.deepEqual(game.generateOutput('WTR', { by: 'WTR' }).added, { water: 3 });
  assert.equal(wtr.inventory.water, before + 3);
  assert.equal(game.generateOutput('WTR', { by: 'WTR' }).reason, 'already_generated');
  game.cycleControl('process');                       // the economy pass reports it and re-opens nothing
  assert.equal(forSector(game, 'WTR').sectors.WTR.round_output.used, true, 'the economy pass re-opened the output');
  game.setPhase('ROUND_3');
  assert.equal(forSector(game, 'WTR').sectors.WTR.round_output.used, false, 'a new round, a new output');
  const afterUpkeep = wtr.inventory.water;
  assert.equal(game.generateOutput('WTR', { by: 'WTR' }).ok, true);
  assert.equal(wtr.inventory.water, afterUpkeep + 3);
});

test('a refresh, a reconnect and a restart never hand out a second output', () => {
  const game = running();
  game.generateOutput('POW', { by: 'POW' });
  for (let i = 0; i < 3; i += 1) assert.equal(forSector(game, 'POW').sectors.POW.round_output.used, true);
  const again = newGame({ runId: 'output-restore' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.equal(again.state.sectors.POW.round_output.round, 'R2');
  assert.equal(again.generateOutput('POW', { by: 'POW' }).reason, 'already_generated');
  assert.equal(forSector(again, 'POW').sectors.POW.round_output.used, true);
});

test('NEXT ROUND UPKEEP: the exact requirement and READY or SHORTFALL from the real tray', () => {
  const game = running();
  let pow = forSector(game, 'POW').sectors.POW;
  assert.deepEqual(pow.upkeep_delivery, { power: 2, water: 1 });
  assert.equal(pow.upkeep_status, 'READY');
  assert.deepEqual(pow.upkeep_short, {});
  game.setInventory('POW', { power: 1 });
  game.setBroadcastRow('POW', { power: 9, water: 9 }, { by: 'COM' });   // the board says plenty; the tray decides
  pow = forSector(game, 'POW').sectors.POW;
  assert.equal(pow.upkeep_status, 'SHORTFALL');
  assert.deepEqual(pow.upkeep_short, { power: 1 });
  assert.equal(pow.upkeep_due, 'NEXT_ROUND', 'upkeep is due at the next round');
  assert.ok(/NEXT UPKEEP/.test(SECTOR_INDEX) && !/NEXT CYCLE UPKEEP/.test(SECTOR_INDEX));   // the panel's title since 2026-10-05
});

test('upkeep is charged when the next round is activated — once, for a round that was played — and never by a plain phase change', () => {
  const game = running();                                 // Round 2, its clock started
  const pow = game.state.sectors.POW;
  const passes = game.state.cycle.number;

  // A plain phase change charges nothing and moves no stock.
  game.setPhase('ROUND_3');
  assert.equal(game.state.cycle.number, passes, 'a phase change charged an upkeep pass');
  assert.deepEqual(pow.inventory, { power: 3, water: 3, parts: 3, med: 1 });
  game.setPhase('ROUND_2'); game.clock('start');

  // Activating the next round charges the outgoing one.
  const res = game.activateRound('R3');
  assert.equal(res.charged, 'R2');
  assert.equal(game.state.cycle.number, passes + 1, 'the activation did not charge the outgoing round');
  assert.deepEqual(pow.inventory, { power: 1, water: 2, parts: 3, med: 1 });
  const ev = logEvents(game, 'cycle_processed');
  assert.equal(ev[ev.length - 1].summary.period, 'R2');
  assert.equal(ev[ev.length - 1].round, 'R2');
  // Round 3 was loaded READY and never started: moving on charges nothing.
  assert.equal(game.activateRound('R4').charged, null);
  assert.equal(game.state.cycle.number, passes + 1);
  // Going back charges nothing either.
  assert.equal(game.activateRound('R2').charged, null);
  // Round 0 is charged like any other round (2026-09-29): the first bill of
  // the run lands when Round 1 is activated, for the Round 0 just played.
  const fresh = newGame(); fresh.clock('start'); fresh.tick(1000);
  const powFresh = fresh.state.sectors.POW;
  const stock = { ...powFresh.inventory };
  assert.equal(fresh.activateRound('R1').charged, 'R0', 'orientation was forgiven its upkeep');
  assert.deepEqual(powFresh.inventory, { ...stock, power: stock.power - 2, water: stock.water - 1 },
    "Round 0's upkeep did not come off the tray");
  // …but only once its clock had run. A run clicked through from cold is not invoiced.
  const cold = newGame();
  assert.equal(cold.activateRound('R1').charged, null, 'an unplayed Round 0 was charged');
});

test('the tables no longer render the City Feed or an Announcements panel; the wall still has the city', () => {
  assert.ok(!/id="announce-block"/.test(SECTOR_INDEX), 'the announcements panel is still there');
  assert.ok(!/renderAnnouncements/.test(SECTOR_SCRIPT));
  assert.ok(/id="city-block" hidden/.test(SECTOR_INDEX), 'the feed is not hidden by default');
  assert.ok(/show\(\$\('city-block'\), SECTOR === 'COM'/.test(SECTOR_SCRIPT), 'the feed is not gated to COM');
  const game = running();
  game.announce('Evacuate Tunnel 7', { sector: 'TRN' });
  game.setBroadcastAnnouncement({ headline: 'HOLD', message: 'Hold the line' }, { by: 'COM' });
  const wall = forBigscreen(game);
  assert.equal(Object.keys(wall.sectors).length, 6);
  assert.ok(Object.values(wall.sectors).every((s) => typeof s.integrity === 'number' && s.status_word));
  assert.equal(wall.broadcast.announcement.headline, 'HOLD');
  assert.ok(wall.broadcast.rows.POW);
  assert.equal(forSector(game, 'TRN').announcements.some((a) => a.sector === 'TRN'), true, 'a notice to one table still reaches it');
  assert.equal(forSector(game, 'POW').announcements.some((a) => a.sector === 'TRN'), false);
});

test('the role queues, the cards, the board and the faults all still work after the redesign', () => {
  const game = running();
  game.setInventory('POW', { power: 9 });
  let tq = forSector(game, 'TRN').transfer_queue;
  assert.equal(tq.used, 0); assert.equal(tq.capacity, 3);
  game.approveTransfer(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id, { by: 'TRN' });
  tq = forSector(game, 'TRN').transfer_queue;
  assert.equal(tq.used, 1); assert.equal(tq.remaining, 2);
  const hand = forSector(game, 'AGR').agr_cards.offered.map((c) => c.id);
  assert.equal(hand.length, 3);
  assert.deepEqual(forSector(game, 'AGR').agr_cards.offered.map((c) => c.id), hand, 'a reprojection rerolled');
  game.setBroadcastRow('WTR', { water: 4 }, { by: 'COM' });
  assert.equal(forBigscreen(game).broadcast.rows.WTR.water, 4);
  game.fireFault('F-201', 'POW');
  const f = forSector(game, 'POW').sectors.POW.faults[0];
  assert.equal(f.code, 'F-201');
  assert.equal(f.crew_required, undefined); assert.equal(f.resources_required, undefined);
  assert.ok(typeof f.decay_per_min === 'number');
});

// -- v11: Transport's approval queue, as cards ----------------------------------------
//
// Route, item, chit, one strong APPROVE. Oldest first. The rules underneath
// do not move: the same counter, the same paper chit, the same refusals.

test('the approval queue is oldest first, stable, and survives a restart in that order', () => {
  const game = running();
  game.setInventory('POW', { power: 9, parts: 9 });
  const a = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  game.findTransfer(a.id).created_at = '2026-09-18T01:00:00.000Z';
  const b = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'parts', amount: 1 });
  game.findTransfer(b.id).created_at = '2026-09-18T01:00:05.000Z';
  const c = readyTransfer(game, { from: 'WTR', to: 'AGR', resource: 'water', amount: 2 });
  game.findTransfer(c.id).created_at = '2026-09-18T01:00:09.000Z';
  const order = () => forSector(game, 'TRN').transfer_queue.items.map((t) => t.id);
  assert.deepEqual(order(), [a.id, b.id, c.id], 'newest-first storage, oldest-first queue');
  assert.deepEqual(game.state.transfers.map((t) => t.id).slice(0, 3), [c.id, b.id, a.id], 'storage order untouched');
  for (let i = 0; i < 3; i += 1) assert.deepEqual(order(), [a.id, b.id, c.id], 'a reprojection (refresh) keeps the order');
  const again = newGame({ runId: 'queue-order' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.deepEqual(forSector(again, 'TRN').transfer_queue.items.map((t) => t.id), [a.id, b.id, c.id], 'a restart keeps the order');
  assert.equal(forSector(again, 'TRN').transfer_queue.used, 0, 'and the counter');
});

test('every queue item carries route, item and quantity, for stock and for workers alike', () => {
  const game = running();
  const w = game.createTransfer({ from: 'POW', to: 'MED', resource: 'workers', amount: 2, by: 'POW' });
  assert.equal(w.ok, true);
  const r = readyTransfer(game, { from: 'WTR', to: 'AGR', resource: 'water', amount: 1 });
  const items = forSector(game, 'TRN').transfer_queue.items;
  for (const t of items) {
    assert.ok(t.from && t.to && t.resource && Number(t.amount) > 0, `${t.id} lacks route or item`);
    assert.ok(t.created_at, `${t.id} has no creation time to wait from`);
    assert.equal(typeof t.chit_confirmed, 'boolean');
    assert.equal(typeof t.supplier_ok, 'boolean');
  }
  const worker = items.find((t) => t.id === w.transfer.id);
  assert.equal(worker.resource, 'workers'); assert.equal(worker.amount, 2); assert.equal(worker.chit_confirmed, false);
  assert.equal(items.find((t) => t.id === r.id).chit_confirmed, true);
});

test('a worker transfer spends the same allowance as a resource transfer', () => {
  const game = running();
  const w = game.createTransfer({ from: 'POW', to: 'MED', resource: 'workers', amount: 1, by: 'POW' }).transfer;
  game.confirmChit(w.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(w.id, { by: 'TRN' }).ok, true);
  assert.equal(game.stampsUsed(), 1);
  assert.equal(game.state.sectors.MED.workforce.borrowed, 1);
  assert.equal(forSector(game, 'TRN').transfer_queue.remaining, 2);
});

test('the chit is one honest boolean: TRN says the paper is in hand, and APPROVE waits for it', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' });
  const t = game.fulfillRequest(r.request.id, { by: 'POW' }).transfer;
  let item = forSector(game, 'TRN').transfer_queue.items.find((x) => x.id === t.id);
  assert.equal(item.chit_confirmed, false);
  assert.equal(forSector(game, 'TRN').transfer_queue.requires_chit, true);
  const refused = game.approveTransfer(t.id, { by: 'TRN' });
  assert.equal(refused.reason, 'chit_required');
  assert.equal(game.stampsUsed(), 0, 'the refusal spent nothing');
  assert.equal(game.state.sectors.MED.inventory.power, 3, 'and moved nothing');
  assert.equal(game.findTransfer(t.id).status, 'PENDING_TRN_APPROVAL', 'the request stays');
  game.confirmChit(t.id, true, { by: 'TRN' });
  item = forSector(game, 'TRN').transfer_queue.items.find((x) => x.id === t.id);
  assert.equal(item.chit_confirmed, true);
  assert.equal(game.approveTransfer(t.id, { by: 'TRN' }).ok, true);
  assert.equal(game.stampsUsed(), 1);
});

test('a failed approval — capacity, chit, short supplier — consumes nothing and moves nothing', () => {
  const game = running();
  game.setInventory('POW', { power: 10 });
  const ids = [];
  for (let i = 0; i < 3; i += 1) ids.push(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id);
  for (const id of ids) assert.equal(game.approveTransfer(id, { by: 'TRN' }).ok, true);
  const med = game.state.sectors.MED.inventory.power;
  const fourth = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  assert.equal(game.approveTransfer(fourth.id, { by: 'TRN' }).reason, 'capacity');
  assert.equal(game.stampsUsed(), 3);
  assert.equal(game.state.sectors.MED.inventory.power, med, 'capacity refusal moved nothing');
  game.setPhase('ROUND_3');                             // the allowance comes back with the round
  const short = readyTransfer(game, { from: 'WTR', to: 'AGR', resource: 'water', amount: 2 });
  game.setInventory('WTR', { water: 1 });
  const agrWater = game.state.sectors.AGR.inventory.water;
  assert.equal(forSector(game, 'TRN').transfer_queue.items.find((x) => x.id === short.id).supplier_ok, false);
  assert.equal(game.approveTransfer(short.id, { by: 'TRN' }).reason, 'insufficient_stock_stamp');
  assert.equal(game.stampsUsed(), 0);
  assert.equal(game.state.sectors.AGR.inventory.water, agrWater, 'a short supplier moved nothing');
  assert.equal(game.findTransfer(short.id).status, 'PENDING_TRN_APPROVAL', 'a still-valid request stays in the queue');
  assert.equal(logEvents(game, 'transfer_refused').length, 2);
});

test('the queue markup: dots and words for capacity, cards with route / item / chit, APPROVE primary, DECLINE secondary, CHIT tertiary, confirmations, no countdown', () => {
  const html = SECTOR_INDEX; const js = SECTOR_SCRIPT;
  assert.ok(/id="queue-dots"/.test(html) && /id="queue-cap"/.test(html) && /id="queue-left"/.test(html), 'capacity is not dots + words');
  assert.ok(/PENDING APPROVALS <span class="count" id="queue-count">/.test(html), 'no pending count');
  assert.ok(!/Only Transport approves resource movement/.test(html), 'the long footer is still there');
  assert.ok(/`\$\{used\} OF \$\{cap\} USED`/.test(js), 'capacity words');
  assert.ok(/APPROVAL CAPACITY REACHED/.test(js) && /LEFT THIS \$\{period\}/.test(js));
  assert.ok(!/USED · \$\{left\} LEFT THIS \$\{period\}/.test(js), 'the dense capacity line remains');
  assert.ok(/class="q-route"/.test(js) && /class="q-item"/.test(js) && /class="q-chitword"/.test(js), 'a card lacks route, item or chit');
  assert.ok(/class="q-chit tertiary"/.test(js) && /class="q-no secondary"/.test(js) && /class="q-stamp primary"/.test(js), 'the action hierarchy is not marked');
  assert.ok(!/ON REQUEST/.test(js), 'ON REQUEST is still printed');
  assert.ok(/function elapsedText/.test(js) && /`Waiting \$\{secs\}s`/.test(js) && /`Waiting \$\{m\}m \$\{r\}s`/.test(js), 'waiting is not "Waiting 27s" / "Waiting 1m 12s"');
  assert.ok(!/WAITING \$\{U\.mmss/.test(js) && !/class="q-wait clock"/.test(js), 'waiting is still a clock');
  assert.ok(/'CHIT: READY'/.test(js) && /'CHIT: CHECK REQUIRED'/.test(js) && /'CHIT: NOT REQUIRED'/.test(js));
  assert.ok(!/CHIT: INVALID|CHIT: NOT AVAILABLE/.test(js), 'a chit state the engine cannot know');
  assert.ok(/APPROVE TRANSFER\?/.test(js) && /CONFIRM APPROVAL/.test(js) && /DECLINE TRANSFER\?/.test(js) && /CONFIRM DECLINE/.test(js), 'confirmations missing');
  assert.ok(/'CHIT REQUIRED'/.test(js) && /'SUPPLIER SHORT OF STOCK'/.test(js) && /'TRANSPORT DARK'/.test(js), 'a disabled reason is missing');
  assert.ok(/CHIT REQUIRED BEFORE APPROVAL/.test(js) && /REQUEST NO LONGER AVAILABLE/.test(js) && /TRANSFER APPROVED/.test(js) && /TRANSFER DECLINED/.test(js));
  assert.ok(/`👤 \$\{n\}|\$\{r\.glyph\} \$\{n\} \$\{name\}/.test(js), 'the item line has no icon + word');
  assert.ok(/'WORKER' : 'WORKERS'/.test(js));
  assert.ok(/NO PENDING APPROVALS/.test(js) && /New transfer requests will appear here/.test(js));
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'sector.css'), 'utf8');
  assert.ok(/\.queue \{[^}]*overflow-y: auto/.test(css), 'the queue does not scroll');
  assert.ok(/\.q-actions button \{[^}]*min-height: 34px/.test(css), 'touch targets');
  assert.ok(/focus-visible/.test(css), 'no visible focus');
  assert.ok(/\.q-actions \.q-stamp:disabled \{[^}]*line-through/.test(css), 'a disabled APPROVE relies on colour alone');
});

test('grouping is only a look: two same-route requests are two approvals, two chits, two ids', () => {
  const game = running();
  game.setInventory('POW', { power: 9, parts: 9 });
  const a = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  const b = game.fulfillRequest(game.requestTransfer({ from: 'POW', to: 'MED', resource: 'parts', amount: 1, by: 'MED' }).request.id, { by: 'POW' }).transfer;
  const items = forSector(game, 'TRN').transfer_queue.items;
  assert.equal(items.length, 2);
  assert.notEqual(items[0].id, items[1].id);
  assert.equal(items[0].chit_confirmed, true); assert.equal(items[1].chit_confirmed, false, 'chits are not merged');
  assert.equal(game.approveTransfer(a.id, { by: 'TRN' }).ok, true);
  assert.equal(game.findTransfer(b.id).status, 'PENDING_TRN_APPROVAL', 'approving one did not approve the other');
  assert.equal(game.stampsUsed(), 1, 'one approval, one stamp');
  assert.ok(/classList\.toggle\('grouped', sameRoute\)/.test(SECTOR_SCRIPT), 'grouping is not a class on the card');
  assert.ok(!/data-approve-group|approveGroup|approve-all/i.test(SECTOR_SCRIPT), 'a group approve exists');
});

test('a queue of six stays six independent items, and a decline is its own reducer with no side effects', () => {
  const game = running();
  game.setInventory('POW', { power: 9, water: 9, parts: 9 });
  const ids = [];
  for (const res of ['power', 'water', 'parts', 'power', 'water', 'parts']) ids.push(readyTransfer(game, { from: 'POW', to: 'AGR', resource: res, amount: 1 }).id);
  assert.equal(forSector(game, 'TRN').transfer_queue.items.length, 6);
  assert.equal(game.declineTransfer(ids[2], { by: 'TRN' }).ok, true);
  assert.equal(forSector(game, 'TRN').transfer_queue.items.length, 5);
  assert.equal(game.stampsUsed(), 0, 'a decline spends no allowance');
  assert.equal(game.state.sectors.AGR.inventory.parts, 3, 'and moves nothing');
  assert.equal(game.declineTransfer(ids[0], { by: 'POW' }).reason, 'approval_trn_only');
});

// -- v20: RESOURCE REQUESTS — one door, one journey ------------------------------------
//
// A table asks; the supplier answers; the answer raises the transfer; Transport
// approves it. The request and the transfer are still two records with two
// audit trails, but a table sees one card that keeps the request's reference
// the whole way and only changes its words. Nobody pushes stock at anybody.

const journeys = (game, code) => forSector(game, code).movement;
const byId = (list) => Object.fromEntries(list.map((c) => [c.id, c]));
const stockOf = (game) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(game.state.sectors).map(([c, s]) => [c, { ...s.inventory, workers: s.workforce.active }]))));

test('the journey: one card from WAITING FOR SUPPLIER to WAITING FOR TRN to DELIVERED, keeping the request reference, and only TRN moves anything', () => {
  const game = running();
  const before = stockOf(game);
  const r = game.requestTransfer({ from: 'WTR', to: 'POW', resource: 'water', amount: 2, by: 'POW' }).request;

  // stage 1 — the ask. Nothing moved, nothing was spent, and the supplier is the one asked to act.
  for (const code of ['POW', 'WTR']) {
    const mv = journeys(game, code);
    assert.equal(mv.active.length, 1, `${code}: not exactly one card`);
    const c = mv.active[0];
    assert.equal(c.id, r.id, `${code}: the card is not the request's reference`);
    assert.equal(c.kind, 'journey'); assert.equal(c.stage, 'REQUEST');
    assert.equal(c.label, 'WAITING FOR SUPPLIER'); assert.equal(c.transfer_id, null);
    assert.equal(c.from, 'WTR'); assert.equal(c.to, 'POW'); assert.equal(c.resource, 'water'); assert.equal(c.amount, 2);
  }
  assert.equal(journeys(game, 'WTR').active[0].action_required, true, 'the supplier was not asked to answer');
  assert.equal(journeys(game, 'WTR').active[0].can_accept, true);
  assert.equal(journeys(game, 'POW').active[0].action_required, false);
  assert.equal(journeys(game, 'POW').active[0].can_withdraw, true, 'the asking table cannot withdraw');
  assert.equal(journeys(game, 'WTR').active[0].can_withdraw, false, 'the supplier can withdraw the ask');
  assert.deepEqual(stockOf(game), before, 'the ask moved stock');
  assert.equal(game.stampsUsed(), 0, 'the ask spent an approval');
  assert.equal(game.state.transfers.length, 0, 'the ask raised a transfer');

  // stage 2 — the supplier accepts. Exactly one linked transfer, still nothing moved.
  const f = game.fulfillRequest(r.id, { by: 'WTR' });
  assert.equal(f.ok, true);
  assert.equal(game.state.transfers.length, 1);
  assert.equal(f.transfer.status, 'PENDING_TRN_APPROVAL');
  assert.equal(f.transfer.request_id, r.id); assert.equal(game.findRequest(r.id).transfer_id, f.transfer.id, 'the two records are not linked both ways');
  assert.deepEqual(stockOf(game), before, 'acceptance moved stock');
  assert.equal(game.stampsUsed(), 0, 'acceptance spent an approval');
  for (const code of ['POW', 'WTR']) {
    const mv = journeys(game, code);
    assert.equal(mv.active.length, 1, `${code}: the request and its transfer are two active cards`);
    const c = mv.active[0];
    assert.equal(c.id, r.id, `${code}: the reference changed mid-journey`);
    assert.equal(c.stage, 'TRANSFER'); assert.equal(c.label, 'WAITING FOR TRN');
    assert.equal(c.transfer_id, f.transfer.id); assert.equal(c.linked_id, f.transfer.id);
    assert.equal(c.action_required, false); assert.equal(c.can_withdraw, false, 'a table can still walk it back from Transport');
    assert.equal(mv.history.length, 0, `${code}: the journey is in ACTIVE and HISTORY at once`);
  }
  // direction is the stock's, and it does not flip when the journey moves on
  assert.equal(journeys(game, 'WTR').active[0].direction, 'OUTGOING');
  assert.equal(journeys(game, 'POW').active[0].direction, 'INCOMING');
  // Transport is told which journey the chit belongs to
  const q = forSector(game, 'TRN').transfer_queue;
  assert.equal(q.items.length, 1); assert.equal(q.items[0].id, f.transfer.id); assert.equal(q.items[0].journey_id, r.id);

  // stage 3 — only Transport finishes it, and the whole quantity moves at once.
  assert.equal(game.approveTransfer(f.transfer.id, { by: 'POW' }).reason, 'approval_trn_only');
  assert.equal(game.approveTransfer(f.transfer.id, { by: 'WTR' }).reason, 'approval_trn_only');
  assert.deepEqual(stockOf(game), before, 'a refused approval moved stock');
  game.confirmChit(f.transfer.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(f.transfer.id, { by: 'TRN' }).ok, true);
  assert.equal(game.state.sectors.POW.inventory.water, before.POW.water + 2);
  assert.equal(game.state.sectors.WTR.inventory.water, before.WTR.water - 2);
  assert.equal(game.stampsUsed(), 1, 'the approval did not cost exactly one');
  for (const code of ['POW', 'WTR']) {
    const mv = journeys(game, code);
    assert.equal(mv.active.length, 0, `${code}: a delivered journey is still active`);
    assert.equal(mv.history.length, 1, `${code}: the journey left ${mv.history.length} history rows, not one`);
    assert.equal(mv.history[0].id, r.id); assert.equal(mv.history[0].label, 'DELIVERED');
    assert.equal(mv.history[0].transfer_id, f.transfer.id, 'the audit link was lost');
  }
});

test('accepting twice, or three times, still makes one transfer and delivers once', () => {
  const game = running();
  const before = stockOf(game);
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  const a = game.fulfillRequest(r.id, { by: 'POW' });
  const b = game.fulfillRequest(r.id, { by: 'POW' });
  const c = game.fulfillRequest(r.id, { by: 'POW' });
  assert.equal(a.ok, true); assert.equal(b.ok, true); assert.equal(c.ok, true);
  assert.equal(b.duplicate, true); assert.equal(c.duplicate, true);
  assert.equal(b.transfer.id, a.transfer.id); assert.equal(c.transfer.id, a.transfer.id);
  assert.equal(game.state.transfers.length, 1, 'a retry made a second transfer');
  assert.equal(logEvents(game, 'request_fulfilled').length, 1, 'a retry logged a second acceptance');
  assert.equal(journeys(game, 'MED').active.length, 1);
  assert.deepEqual(stockOf(game), before);
  // and delivery happens once, however many times the button is pressed
  game.confirmChit(a.transfer.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(a.transfer.id, { by: 'TRN' }).ok, true);
  const after = stockOf(game);
  assert.equal(game.approveTransfer(a.transfer.id, { by: 'TRN' }).reason, 'already_stamped');
  assert.equal(game.approveTransfer(a.transfer.id, { by: 'TRN' }).reason, 'already_stamped');
  assert.deepEqual(stockOf(game), after, 'a retried approval delivered twice');
  assert.equal(game.stampsUsed(), 1, 'a retried approval spent a second allowance');
  assert.equal(logEvents(game, 'transfer_approved').length, 1);
});

test('the supplier declines: no transfer, no stock, one history row', () => {
  const game = running();
  const before = stockOf(game);
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  assert.equal(game.declineRequest(r.id, { by: 'MED' }).reason, 'not_supplier', 'the asking table answered its own request');
  assert.equal(game.declineRequest(r.id, { by: 'POW' }).ok, true);
  assert.equal(game.state.transfers.length, 0, 'a decline raised a transfer');
  assert.deepEqual(stockOf(game), before);
  assert.equal(game.stampsUsed(), 0);
  for (const code of ['POW', 'MED']) {
    const mv = journeys(game, code);
    assert.equal(mv.active.length, 0);
    assert.equal(mv.history.length, 1); assert.equal(mv.history[0].id, r.id); assert.equal(mv.history[0].label, 'DECLINED');
  }
  assert.equal(game.fulfillRequest(r.id, { by: 'POW' }).reason, 'request_closed', 'a declined request could still be accepted');
});

test('Transport declines: no stock, no successful approval spent, one history row saying so', () => {
  const game = running();
  const before = stockOf(game);
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  const f = game.fulfillRequest(r.id, { by: 'POW' });
  assert.equal(game.declineTransfer(f.transfer.id, { by: 'POW' }).reason, 'approval_trn_only');
  assert.equal(game.declineTransfer(f.transfer.id, { by: 'TRN' }).ok, true);
  assert.deepEqual(stockOf(game), before);
  assert.equal(game.stampsUsed(), 0, 'a decline spent an approval');
  const mv = journeys(game, 'MED');
  assert.equal(mv.active.length, 0);
  assert.equal(mv.history.length, 1); assert.equal(mv.history[0].id, r.id); assert.equal(mv.history[0].label, 'TRN DECLINED');
  assert.equal(mv.history[0].transfer_id, f.transfer.id);
});

test('the supplier is short: acceptance is refused and nothing is half-made; stock that drains after acceptance stops the approval instead', () => {
  const game = running();
  // short at acceptance
  game.setInventory('WTR', { water: 1 });
  const r = game.requestTransfer({ from: 'WTR', to: 'AGR', resource: 'water', amount: 2, by: 'AGR' }).request;
  const card = journeys(game, 'WTR').active[0];
  assert.equal(card.action_required, true); assert.equal(card.can_accept, false, 'a short supplier is offered ACCEPT');
  const f = game.fulfillRequest(r.id, { by: 'WTR' });
  assert.equal(f.ok, false); assert.equal(f.reason, 'insufficient_stock_accept'); assert.equal(f.have, 1); assert.equal(f.need, 2);
  assert.equal(game.state.transfers.length, 0, 'a partial transfer was made');
  assert.equal(game.state.sectors.WTR.inventory.water, 1);
  assert.equal(game.findRequest(r.id).status, 'REQUESTED', 'the ask was closed by a refusal');
  assert.equal(journeys(game, 'WTR').active[0].id, r.id, 'the journey left ACTIVE');

  // enough at acceptance, gone by approval
  game.setInventory('WTR', { water: 2 });
  const ok = game.fulfillRequest(r.id, { by: 'WTR' });
  assert.equal(ok.ok, true);
  game.confirmChit(ok.transfer.id, true, { by: 'TRN' });
  game.setInventory('WTR', { water: 0 });                       // the round's upkeep took it
  const before = stockOf(game);
  const res = game.approveTransfer(ok.transfer.id, { by: 'TRN' });
  assert.equal(res.ok, false); assert.equal(res.reason, 'insufficient_stock_stamp'); assert.equal(res.need, 2);
  assert.deepEqual(stockOf(game), before, 'a stock-changed approval moved something');
  assert.equal(game.stampsUsed(), 0, 'a stock-changed approval spent an allowance');
  assert.equal(game.findTransfer(ok.transfer.id).status, 'PENDING_TRN_APPROVAL', 'the transfer was closed by a refusal');
  assert.equal(journeys(game, 'AGR').active[0].label, 'WAITING FOR TRN', 'the journey left ACTIVE');
  // and the table is told plainly
  assert.ok(/SUPPLIER STOCK CHANGED — REQUEST CANNOT BE DELIVERED/.test(SECTOR_SCRIPT), 'the console has no words for changed stock');
});

test('a participant can no longer raise a transfer: the sector route refuses and logs it, the facilitator and the reducer keep theirs', async () => {
  const js = SECTOR_SCRIPT; const html = SECTOR_INDEX;
  assert.ok(!/type: 'transfer_create'/.test(js), 'the console still sends transfer_create');
  assert.ok(!/data-mode="transfer"/.test(html) && !/TRANSFER RESOURCE/.test(html), 'the TRANSFER RESOURCE tab is still in the markup');
  assert.ok(!/id="tf-tabs"/.test(html) && !/setFormMode/.test(js) && !/formMode/.test(js), 'the two-form switch is still there');
  // the server's own door, read from the source it serves
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const sectorHalf = server.slice(server.indexOf('function handleSector'), server.indexOf('function handleControl'));
  assert.ok(/direct_transfer_removed/.test(sectorHalf), 'the participant transfer route does not refuse');
  assert.ok(/allow_direct_participant_transfer/.test(sectorHalf), 'the old door cannot be reopened by a scenario');
  assert.ok(/participant_transfer_refused/.test(sectorHalf), 'a refused attempt is not logged');
  // the facilitator's path and the low-level function are untouched
  const controlHalf = server.slice(server.indexOf('function handleControl'));
  assert.ok(/case 'transfer_create':\s*\n\s*reply\(\{ type: 'transfer_result', \.\.\.game\.createTransfer/.test(controlHalf), 'the facilitator lost transfer_create');
  assert.ok(override.ALLOWED.transfer_create === 'capacity' && override.ALLOWED.transfer_request === 'capacity', 'the admin override lost its transfer actions');
  assert.ok(/RAISE A TRANSFER FOR A TABLE/.test(fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'control.js'), 'utf8')), 'the console lost the admin transfer override');
  const game = running();
  assert.equal(game.createTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'facilitator' }).ok, true, 'the shared reducer was deleted');
  assert.equal(game.state.sectors.POW.inventory.power, running().state.sectors.POW.inventory.power, 'raising one moved stock');
});

test('a transfer with no request behind it still works: the facilitator raises it, a table sees it, Transport finishes it', () => {
  const game = running();
  const t = game.createTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'facilitator' }).transfer;
  assert.equal(t.request_id, null);
  for (const code of ['POW', 'MED']) {
    const mv = journeys(game, code);
    assert.equal(mv.active.length, 1);
    assert.equal(mv.active[0].id, t.id); assert.equal(mv.active[0].kind, 'transfer'); assert.equal(mv.active[0].legacy, true);
    assert.equal(mv.active[0].label, 'WAITING FOR TRN'); assert.equal(mv.active[0].action_required, false);
  }
  assert.equal(journeys(game, 'POW').active[0].direction, 'OUTGOING');
  assert.equal(journeys(game, 'MED').active[0].direction, 'INCOMING');
  assert.equal(forSector(game, 'TRN').transfer_queue.items[0].journey_id, t.id, 'a legacy transfer has no reference for Transport');
  const med = game.state.sectors.MED.inventory.power;
  game.confirmChit(t.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(t.id, { by: 'TRN' }).ok, true, 'a legacy transfer can no longer be resolved');
  assert.equal(game.state.sectors.MED.inventory.power, med + 1);
  assert.equal(journeys(game, 'MED').history[0].id, t.id);
  // a restart keeps it resolvable and un-duplicated
  const again = newGame({ runId: 'v20-legacy' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  const back = journeys(again, 'MED');
  assert.equal(back.active.length, 0); assert.equal(back.history.filter((c) => c.id === t.id).length, 1);
});

test('the chit still rules: Transport cannot approve an unstamped journey, and the physical requirement is untouched', () => {
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  const f = game.fulfillRequest(r.id, { by: 'POW' });
  assert.equal(f.transfer.chit_confirmed, false, 'acceptance signed the chit for the room');
  const before = stockOf(game);
  const res = game.approveTransfer(f.transfer.id, { by: 'TRN' });
  assert.equal(res.ok, false); assert.equal(res.reason, 'chit_required');
  assert.deepEqual(stockOf(game), before); assert.equal(game.stampsUsed(), 0);
  assert.equal(game.confirmChit(f.transfer.id, true, { by: 'POW' }).ok, true, 'the reducer is not the chit guard');   // the router is (TRN only)
  assert.equal(forSector(game, 'TRN').transfer_queue.requires_chit, true);
  assert.equal(game.approveTransfer(f.transfer.id, { by: 'TRN' }).ok, true);
});

test('ACTIVE is oldest first and only the unresolved; HISTORY is newest first, bounded, one row per journey, and keeps every ending', () => {
  const game = running();
  game.setInventory('POW', { power: 30, parts: 30 });
  const stamp = (rec, iso) => { rec.requested_at = iso; rec.created_at = iso; rec.updated_at = iso; };
  const r1 = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request; stamp(r1, '2026-09-20T02:00:00.000Z');
  const t1 = game.createTransfer({ from: 'POW', to: 'MED', resource: 'parts', amount: 1, by: 'facilitator' }).transfer; stamp(t1, '2026-09-20T02:00:05.000Z');
  const r2 = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'parts', amount: 1, by: 'MED' }).request; stamp(r2, '2026-09-20T02:00:09.000Z');
  assert.deepEqual(journeys(game, 'MED').active.map((c) => c.id), [r1.id, t1.id, r2.id], 'oldest first');
  assert.deepEqual(journeys(game, 'MED').active.map((c) => c.id), [r1.id, t1.id, r2.id], 'a reprojection (refresh) changed the order');

  game.declineRequest(r2.id, { by: 'POW' });                                                  // DECLINED
  game.confirmChit(t1.id, true, { by: 'TRN' }); game.approveTransfer(t1.id, { by: 'TRN' });   // DELIVERED (legacy)
  const f = game.fulfillRequest(r1.id, { by: 'POW' });
  game.declineTransfer(f.transfer.id, { by: 'TRN' });                                          // TRN DECLINED
  const r3 = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  game.cancelRequest(r3.id, { by: 'MED' });                                                    // CANCELLED
  const mv = journeys(game, 'MED');
  assert.equal(mv.active.length, 0, 'nothing unresolved is left');
  const labels = Object.fromEntries(mv.history.map((c) => [c.id, c.label]));
  assert.deepEqual(labels, { [r2.id]: 'DECLINED', [t1.id]: 'DELIVERED', [r1.id]: 'TRN DECLINED', [r3.id]: 'CANCELLED' });
  assert.equal(mv.history.length, 4, 'a journey left more than one history row');
  assert.ok(!mv.history.some((c) => c.id === f.transfer.id), 'the linked transfer is a second history row');
  const times = mv.history.map((c) => Date.parse(c.updated_at));
  assert.ok(times.every((t, i) => i === 0 || t <= times[i - 1]), 'newest first');
  assert.equal(mv.history[0].id, r3.id, 'the last thing that happened is not on top');

  for (let i = 0; i < 25; i += 1) {
    const x = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
    game.declineRequest(x.id, { by: 'POW' });
  }
  const live = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  const later = journeys(game, 'MED');
  assert.equal(later.history.length, 20); assert.ok(later.history_total >= 29);
  assert.deepEqual(later.active.map((c) => c.id), [live.id]);
});

// -- the RESOURCE EXCHANGE page -----------------------------------------------
//
// The workflow left the dashboard (2026-09-21). The lifecycle underneath is
// untouched — ask, supplier fulfils, Transport approves — but the dashboard now
// only counts what is waiting, and a dedicated page is where it is answered.

test('the exchange page: one REQUEST form in a modal, the views and the filters, and a journey card that names its stage', () => {
  const html = SECTOR_INDEX; const js = SECTOR_SCRIPT;
  assert.ok(/<h2 class="rx-title" id="rx-title">RESOURCE EXCHANGE<\/h2>/.test(html), 'the page is not titled RESOURCE EXCHANGE');
  assert.ok(/<main class="exchange" id="exchange-page" hidden>/.test(html), 'there is no dedicated page');
  assert.ok(/id="rx-new">\+ NEW REQUEST</.test(html), 'no NEW REQUEST action');
  assert.ok(/Ask another sector for resources\. If they fulfil it, TRN must approve the transfer before anything moves\./.test(html), 'the helper text');
  assert.ok(/id="tf-submit">SEND REQUEST</.test(html) && /REQUEST FROM/.test(html) && /id="rx-cancel">CANCEL</.test(html));
  assert.ok(/id="tf-res"/.test(html) && /id="tf-amt"/.test(html) && /id="qty-less"/.test(html) && /id="qty-more"/.test(html), 'no compact quantity control');
  for (const f of ['ACTION', 'INCOMING', 'OUTGOING', 'WAITING', 'COMPLETED', 'APPROVALS']) {
    assert.ok(new RegExp(`data-filter="${f}"`).test(html), `the ${f} filter is missing`);
  }
  assert.ok(/id="rx-n-action"/.test(html) && /id="rx-n-waiting"/.test(html) && /id="rx-n-outgoing"/.test(html) && /id="rx-n-history"/.test(html), 'the four counts');
  assert.ok(/let exchangeFilter = 'ACTION'/.test(js), 'NEEDS ACTION is not the default view');
  assert.ok(/NOTHING NEEDS YOUR RESPONSE/.test(js) && /New requests appear here as they arrive/.test(js));
  assert.ok(/>FULFILL</.test(js) && /data-accept=/.test(js) && /data-decline=/.test(js) && /data-withdraw=/.test(js));
  assert.ok(/class="rx-id"/.test(js) && /class="rx-route"/.test(js) && /class="rx-item"/.test(js) && /class="rx-state"/.test(js) && /class="rx-age"/.test(js),
    'a card lacks id, route, item, status or age');
  assert.ok(/requests from/.test(js) && /stage-\$\{c\.stage\}/.test(js), 'the card does not show its stage');
  assert.ok(/Transfer \$\{esc\(c\.transfer_id\)\}/.test(js), 'the card never names its linked transfer');
  // the queue scrolls on its own, and no card shrinks to make room
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'sector', 'sector.css'), 'utf8');
  assert.ok(/\.rx-queue \{[^}]*overflow-y: auto/.test(css), 'the exchange queue does not scroll on its own');
  assert.ok(/minmax\(320px/.test(css), 'cards are allowed to shrink at high queue counts');
  // the worker loan survives the move: it travels the request path still
  assert.ok(/value="workers"/.test(html), 'workers can no longer be asked for');
  const game = running();
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'workers', amount: 1, by: 'MED' }).request;
  const f = game.fulfillRequest(r.id, { by: 'POW' });
  assert.equal(f.ok, true); assert.equal(f.transfer.resource, 'workers');
  const c = journeys(game, 'MED').active[0];
  assert.equal(c.id, r.id); assert.equal(c.resource, 'workers'); assert.equal(c.label, 'WAITING FOR TRN');
  const active = game.state.sectors.POW.workforce.active;
  game.confirmChit(f.transfer.id, true, { by: 'TRN' });
  assert.equal(game.approveTransfer(f.transfer.id, { by: 'TRN' }).ok, true);
  assert.equal(game.state.sectors.POW.workforce.active, active - 1);
  assert.equal(game.state.sectors.MED.workforce.borrowed, 1);
});

test('a delivered journey leaves COM\'s board, the fault rewards and the admin controls exactly where they were', () => {
  const game = running();
  game.setBroadcastRow('MED', { power: 9, water: 9, med: 9, parts: 9 }, { by: 'COM' });
  const board = JSON.stringify(game.state.broadcast.rows.MED);
  const budget = JSON.stringify(game.state.rewards_claimed);
  const clock = JSON.stringify(game.state.round_clock);
  const r = game.requestTransfer({ from: 'POW', to: 'MED', resource: 'power', amount: 1, by: 'MED' }).request;
  const f = game.fulfillRequest(r.id, { by: 'POW' });
  game.confirmChit(f.transfer.id, true, { by: 'TRN' });
  game.approveTransfer(f.transfer.id, { by: 'TRN' });
  assert.equal(JSON.stringify(game.state.broadcast.rows.MED), board, "a delivery updated COM's board");
  assert.equal(JSON.stringify(game.state.rewards_claimed), budget, 'a delivery paid a reward');
  assert.equal(JSON.stringify(game.state.round_clock), clock, 'a delivery moved the clock');
  assert.equal(game.medCapacity(), running().medCapacity());
  // the facilitator's overrides still reach both records
  assert.equal(override.ALLOWED.request_fulfill, 'request'); assert.equal(override.ALLOWED.transfer_approve, 'transfer');
  assert.ok(override.snapshot(game, 'transfer_approve', { id: f.transfer.id }));
  assert.ok(override.snapshot(game, 'request_fulfill', { id: r.id }));
});

// -- v16: the facilitator's command centre --------------------------------------------
//
// UNDERSTAND → DECIDE → INTERVENE. The frame tells the facilitator where to
// look; the console shows one thing per place; a hand on authoritative state
// asks why and is written down. No gameplay rule moves.

const CONTROL_INDEX = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'index.html'), 'utf8');
const CONTROL_SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'control.js'), 'utf8');
const override = require('../lib/override');

test('the live console and the session launcher are different files, and the launcher is untouched by v16', () => {
  assert.ok(/id="view-overview"/.test(CONTROL_INDEX), 'public/control is the live console');
  const launcher = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'index.html'), 'utf8');
  assert.ok(/login-view|list-view/.test(launcher), 'public/admin is the launcher');
  assert.ok(!/NEEDS ATTENTION|admin_override/.test(launcher));
  const launcherJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
  assert.ok(!/admin_override|needs_attention/.test(launcherJs));
});

test('NEEDS ATTENTION is derived from authoritative state, in priority order, each item naming its problem and its place', () => {
  const game = running();
  let att = forControl(game).needs_attention;
  assert.deepEqual(att.filter((a) => a.priority <= 4), [], 'a fresh round has nothing urgent');
  assert.deepEqual(att.map((a) => a.kind), ['com'], 'only COM, who has reported nothing this round');
  game.setIntegrity('AGR', 27);                                  // CRITICAL
  game.setInventory('WTR', { power: 1 });                       // upkeep needs 2 power
  game.setInventory('POW', { power: 10 });
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push(readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 }).id);
  for (let i = 0; i < 3; i += 1) game.approveTransfer(ids[i], { by: 'TRN' });   // 3/3 used, one waiting
  for (const c of ['MED', 'TRN', 'AGR']) { game.injure(c, 1); game.healWorker(game.requestHealing(c, { by: c }).healing.id, { by: 'MED' }); }
  game.injure('POW', 1); game.requestHealing('POW', { by: 'POW' });           // heals exhausted, one waiting
  game.setStatus('COM', 'DARK');
  att = forControl(game).needs_attention;
  const kinds = att.map((a) => a.kind);
  assert.deepEqual(kinds.slice(0, 5), ['dark', 'critical', 'upkeep', 'trn', 'med'], JSON.stringify(att.map((a) => a.text)));
  assert.ok(att.some((a) => a.kind === 'com'), 'COM reports are NOT UPDATED in R2');
  const byKind = Object.fromEntries(att.map((a) => [a.kind, a]));
  assert.equal(byKind.dark.text, 'COM · DARK'); assert.deepEqual(byKind.dark.target, { view: 'overview', sector: 'COM' });
  assert.equal(byKind.critical.text, 'AGR · 27% HEALTH · CRITICAL'); assert.equal(byKind.critical.sector, 'AGR');
  assert.equal(byKind.upkeep.text, 'WTR · NEXT ROUND UPKEEP SHORTFALL · MISSING 1 POWER');
  assert.equal(byKind.trn.text, 'TRN · 3/3 APPROVALS USED · 1 TRANSFER WAITING'); assert.deepEqual(byKind.trn.target, { view: 'systems', tab: 'transfers' });
  assert.ok(/^MED · 3\/3 HEALS USED · 1 INJURED WAITING$/.test(byKind.med.text)); assert.deepEqual(byKind.med.target, { view: 'systems', tab: 'workforce' });
  assert.deepEqual(byKind.com.target, { view: 'systems', tab: 'com' });
  assert.ok(att.every((a) => a.priority >= 0 && a.text && a.target), 'no generic alert');
  assert.ok(!att.some((a) => /something needs attention/i.test(a.text)));
});

test("the facilitator's sector cards carry the real inventory, readiness and each role's round capability", () => {
  const game = running();
  const f = forControl(game);
  const pow = f.sectors.POW;
  assert.deepEqual(pow.inventory, game.state.sectors.POW.inventory, 'real, authoritative stock');
  assert.equal(pow.upkeep_status, 'READY'); assert.deepEqual(pow.upkeep_short, {});
  assert.equal(pow.round_output.used, false); assert.deepEqual(pow.round_output.amount, { power: 3 });
  assert.deepEqual(f.sectors.WTR.round_output.amount, { water: 3 });
  for (const c of ['MED', 'TRN', 'AGR', 'COM']) assert.equal(f.sectors[c].round_output, null, `${c} has no output line`);
  game.setBroadcastRow('POW', { power: 9 }, { by: 'COM' });
  assert.equal(forControl(game).sectors.POW.inventory.power, 3, "COM's report never replaces real inventory");
  assert.equal(forControl(game).broadcast.rows.POW.power, 9, 'and the report is carried separately');
  game.generateOutput('POW', { by: 'POW' });
  assert.equal(forControl(game).sectors.POW.round_output.used, true);
  assert.equal(forControl(game).healing_capacity.capacity, 3); assert.equal(forControl(game).transfer_capacity.capacity, 3);
  assert.equal(forControl(game).agr.used, false); assert.equal(forControl(game).agr.offered.length, 3);
});

test('an ADMIN OVERRIDE needs a reason, reads the target before and after, and writes one audit event with actor, time, target, before, after, reason', () => {
  const game = running();
  assert.equal(override.validate({ action: 'adjust_integrity' }).reason, 'reason_required');
  assert.equal(override.validate({ action: 'adjust_integrity', reason: '   ' }).reason, 'reason_required');
  assert.equal(override.validate({ action: 'not_a_thing', reason: 'x' }).reason, 'unknown_action');
  assert.equal(override.validate({ action: 'reset_run', reason: 'x' }).reason, 'typed_confirmation_required');
  assert.equal(override.validate({ action: 'reset_run', reason: 'x', confirm_text: 'reset' }).ok, true, 'typed RESET, any case');
  assert.equal(override.validate({ action: 'adjust_integrity', reason: 'a'.repeat(200) }).reason, 'reason_too_long');
  const ok = override.validate({ action: 'adjust_integrity', reason: 'binder misprint, compensating' });
  assert.equal(ok.ok, true);

  const before = override.snapshot(game, 'adjust_integrity', { sector: 'POW' });
  assert.equal(before.integrity, 100); assert.equal(before.status_word, 'STABLE');
  game.adjustIntegrity('POW', -10);                                   // the same reducer the server dispatches
  const after = override.snapshot(game, 'adjust_integrity', { sector: 'POW' });
  assert.equal(after.integrity, 90);
  const written = [];
  const fakeLog = { write: (ev, fields) => { const e = { t: new Date().toISOString(), ev, round: game.state.round, phase: game.state.phase, ...fields }; written.push(e); return e; } };
  const rec = override.record(fakeLog, game, { action: 'adjust_integrity', payload: { sector: 'POW', delta: -10 }, reason: ok.reason, before, after });
  assert.equal(written.length, 1);
  const e = written[0];
  assert.equal(e.ev, 'admin_override'); assert.equal(e.actor, 'facilitator'); assert.ok(e.t);
  assert.equal(e.target, 'POW'); assert.equal(e.before.integrity, 100); assert.equal(e.after.integrity, 90);
  assert.equal(e.reason, 'binder misprint, compensating'); assert.equal(e.round, 'R2'); assert.equal(e.phase, 'ROUND_2');
  assert.equal(rec.target, 'POW');
  assert.ok(game.state.ticker.some((t) => t.kind === 'override' && /OVERRIDE ADJUST INTEGRITY · POW — binder misprint/.test(t.text)), 'the override is on the admin ticker');
  assert.ok(forControl(game).ticker.some((t) => t.kind === 'override'));
  assert.ok(!forSector(game, 'POW').ticker.some((t) => t.kind === 'override'), 'never on a table');
  assert.ok(!forBigscreen(game).feed.some((t) => t.kind === 'override'), 'never on the wall');
});

test('override snapshots name every target kind, and the debrief counts overrides on its timeline', () => {
  const game = running();
  game.setInventory('POW', { power: 9 });
  const t = readyTransfer(game, { from: 'POW', to: 'MED', resource: 'power', amount: 1 });
  game.fireFault('F-201', 'POW');
  game.injure('AGR', 1);
  const h = game.requestHealing('AGR', { by: 'AGR' }).healing;
  assert.equal(override.targetName(game, 'clear_fault', { sector: 'POW', fault_code: 'F-201' }), 'F-201 @ POW');
  assert.equal(override.snapshot(game, 'clear_fault', { sector: 'POW', fault_code: 'F-201' }).status, 'ACTIVE');
  assert.equal(override.snapshot(game, 'transfer_approve', { id: t.id }).status, 'PENDING_TRN_APPROVAL');
  assert.equal(override.snapshot(game, 'heal_worker', { id: h.id }).status, 'WAITING_FOR_MED');
  assert.equal(override.snapshot(game, 'reset_stamps', {}).trn_used, 0);
  assert.equal(override.snapshot(game, 'set_core_output', {}).core_output, 100);
  assert.equal(override.snapshot(game, 'agr_reroll', {}).offered.length, 3);
  assert.equal(override.snapshot(game, 'reset_run', {}).run_id, 'test-run');
  assert.equal(override.targetName(game, 'reset_run', {}), 'RUN test-run');
  assert.equal(override.snapshot(game, 'set_config', { patch: { council_clock_s: 1 } }).council_clock_s, game.cfg.council_clock_s);
  assert.equal(override.snapshot(game, 'adjust_integrity', { sector: 'XXX' }), null, 'an unknown sector is null, not a crash');

  const lines = [
    { t: '2026-09-18T03:00:00.000Z', ev: 'run_reset', run_id: 'r', round: 'R2', phase: 'ROUND_2' },
    { t: '2026-09-18T03:01:00.000Z', ev: 'admin_override', round: 'R2', phase: 'ROUND_2', actor: 'facilitator', action: 'adjust_integrity', target: 'POW', reason: 'test', before: { integrity: 100 }, after: { integrity: 90 } },
  ].map((l) => JSON.stringify(l)).join('\n');
  const d = analyse(lines, { runId: 'r' });
  assert.equal(d.rounds.R2.overrides, 1);
  assert.ok(d.timeline.some((e) => e.kind === 'override' && /OVERRIDE ADJUST INTEGRITY · POW — test/.test(e.text)));
});

test('a log entry carries phase, round and time', () => {
  const game = running();
  game.log.write('facilitator_note', { sector: 'POW', note: 'chief talks over liaison' });
  const ev = logEvents(game, 'facilitator_note')[0];
  assert.equal(ev.round, 'R2'); assert.equal(ev.phase, 'ROUND_2'); assert.ok(ev.t); assert.equal(ev.sector, 'POW');
});

test('the console markup: four destinations, OVERVIEW first, one PAUSE, no city figure, phase and round shown, STOP CLOCK ≠ NEXT PHASE', () => {
  const html = CONTROL_INDEX; const js = CONTROL_SCRIPT;
  // The sidebar (2026-12-09) names every page, grouped under the same four destinations, in order.
  const primary = [...html.matchAll(/<nav class="side-nav"[\s\S]*?<\/nav>/g)][0][0];
  assert.deepEqual([...new Set([...primary.matchAll(/data-go="([a-z]+)/g)].map((m) => m[1]))], ['overview', 'events', 'systems', 'debrief']);
  assert.ok(/class="nav-item on" data-go="overview"/.test(html) && /id="view-overview"[^>]*class="view on"|class="view on" id="view-overview"/.test(html), 'OVERVIEW is not the default');
  assert.equal((html.match(/id="btn-pause"/g) || []).length, 1);
  assert.ok(!/quick-pause|data-quick="pause"/.test(html) && !/data-quick="pause"/.test(js), 'a second PAUSE remains');
  assert.ok(!/id="city-value"|>CITY<|CITY HEALTH/.test(html), 'a city figure is on the console');
  assert.ok(!/city-value|city_stability/.test(js.slice(0, js.indexOf('function renderCore'))), 'the overview reads the city score');
  assert.ok(/id="phase-name"/.test(html) && /id="master-clock"/.test(html) && !/id="round-value"/.test(html), 'the cycle stat is still on the bar');
  assert.ok(/round_number/.test(js), 'the round number is not printed');
  assert.ok(/id="btn-end-phase"[^>]*>STOP CLOCK/.test(html) && /id="btn-next-phase"/.test(html));
  assert.ok(/action: 'end' \}/.test(js) && /type: 'activate_round'/.test(js), 'stop-clock and next-round are different intents');
  assert.ok(!/ADVANCE ROUND|set_round/.test(js), 'no invented round action');
  assert.ok(/id="btn-reset"/.test(html) && /id="more"/.test(html) && !/class="tb-right">[\s\S]*?id="btn-reset"/.test(html.split('id="more"')[0]), 'RESET is still on the top bar');
  assert.ok(/id="rs-typed"/.test(js) && /typed !== 'RESET'/.test(js) && /confirm_text/.test(js), 'RESET does not ask for the typed word');
  assert.ok(/id="progress"/.test(html) && /state\.phases/.test(js), 'no session progress from the configured phases');
});

test('the console markup: attention, observational cards, drawer, overrides, faults default ACTIVE, compact log, no observation pad', () => {
  const html = CONTROL_INDEX; const js = CONTROL_SCRIPT;
  assert.ok(/id="attention"/.test(html) && /NO CRITICAL ISSUES/.test(js) && /needs_attention/.test(js));
  assert.ok(/a\.target\.sector\) \{ go\('overview'\); openSector\(a\.target\.sector\)/.test(js), 'an attention item does not open its sector');
  const cards = js.slice(js.indexOf('function renderSectors'), js.indexOf('// -- the sector drawer'));
  for (const bad of ['data-int=', 'data-inv=', 'data-wf=', 'data-inj=', 'data-fault=', 'data-injure=', 'data-brown=', 'data-dark=', 'data-slider', 'INT<']) {
    assert.ok(!cards.includes(bad), `the default card still carries ${bad}`);
  }
  assert.ok(/OPEN SECTOR/.test(cards) && /REAL INVENTORY/.test(cards) && /HEALTH/.test(cards) && /NEXT UPKEEP/.test(cards) && /upkeep_short/.test(cards));
  assert.ok(!/−10 INT|\+10 INT/.test(js) && /−10 HEALTH/.test(js) && /\+10 HEALTH/.test(js), 'INT abbreviations remain');
  assert.ok(/function renderDrawer/.test(js) && /CURRENT STATE/.test(js) && /COM REPORTED/.test(js) && /ACTIVE FAULTS/.test(js) && /ROUND CAPABILITY/.test(js) && /ADMIN ACTIONS/.test(js));
  assert.ok(/VIEW DEBUG DETAILS/.test(js) && /faultDebug \? `<div class="dr-debug">answer/.test(js), 'the answer key is not behind a debug toggle');
  assert.ok(/function askOverride/.test(js) && /type: 'admin_override'/.test(js) && /reason\.length < 3/.test(js), 'an override sends without a reason');
  for (const action of ['adjust_integrity', 'set_integrity', 'resource_override', 'adjust_workforce', 'recover_worker', "value: to } })", 'clear_fault', 'set_core_output', 'reset_stamps', 'reset_heals', 'transfer_approve', 'heal_worker', 'agr_reroll', 'agr_activate', 'reset_run']) {
    assert.ok(js.includes(action), `${action} is not an override path`);
  }
  assert.ok(!/send\(\{ type: 'adjust_integrity'|send\(\{ type: 'set_integrity'|send\(\{ type: 'adjust_inventory'|send\(\{ type: 'adjust_core'|send\(\{ type: 'transfer_approve'|send\(\{ type: 'heal_worker'|send\(\{ type: 'agr_reroll'|send\(\{ type: 'reset_run'/.test(js), 'a direct mutation bypasses the override wrapper');
  assert.ok(/let faultView = 'active'/.test(js) && /data-fv="active" class="on"/.test(html));
  assert.ok(/function confirmTrigger/.test(js) && /function previewPreset/.test(js) && /FIRE WAVE/.test(js));
  assert.ok(/data-quick="fault"/.test(html) && /data-quick="injure"/.test(html) && /data-quick="brownout"/.test(html) && /data-quick="announce"/.test(html) && /data-quick="alert"/.test(html), 'a routine event trigger is gone');
  // THE COUNCIL (2026-09-29): a discussion timer on the Overview — CALL COUNCIL, the clock, its five controls — and no Council tab on EVENTS.
  assert.ok(/id="btn-call-council"/.test(html) && /id="council-live"/.test(html) && /id="council-time"/.test(html) && /id="council-pause"/.test(html) && /id="council-reset"/.test(html) && /id="btn-end-council"/.test(html), 'the Overview lacks the Council timer');
  assert.ok(!/data-sub="council"|id="sub-council"|nom-grid|order-pick|btn-close-nominations|data-dial="council"|data-quick="council"/.test(html), 'an old Council control is still on the console');
  assert.ok(/type: 'call_council'/.test(js) && /type: 'end_council'/.test(js) && /which: 'council'/.test(js) && !/council_nomination|continuity_order|council_close_nominations/.test(js), 'the console drives more than the timer');
  assert.ok(/data-dial="blackout"/.test(html) && /id="btn-end-blackout"/.test(html) && /type: 'rolling_blackout'/.test(js) && /type: 'end_blackout'/.test(js), 'the rolling blackout lost its controls');
  assert.ok(!/data-quick="core"/.test(html), 'CORE −10% is still a quick action');
  assert.ok(/state\.ticker\.slice\(0, 5\)/.test(js) && /id="btn-expand-log"/.test(html) && /data-lf="ADMIN"/.test(html));
  // The observation pad left the console on 2026-09-28: no pad on the overview, no OBSERVATIONS tab, no intent.
  assert.ok(!/obs-note|obs2-note|OBSERVATION PAD|data-sub="observations"|id="obs-list"/.test(html), 'an observation pad is still on the console');
  assert.ok(!/type: 'observe'|renderObs|observe_ack/.test(js), 'the console still sends observations');
  assert.ok(/data-sub="log" class="on"/.test(html) && /debrief: 'log'/.test(js), 'SESSION REVIEW does not open on the event log');
  assert.ok(/id="drawer"/.test(html) && /override-box/.test(html));
  const subnavs = [...html.matchAll(/<nav class="subnav" data-for="([a-z]+)">([\s\S]*?)<\/nav>/g)];
  assert.deepEqual(subnavs.map((m) => m[1]), ['events', 'systems', 'debrief']);
  assert.ok(/data-sub="overrides"/.test(html), 'no ADMIN OVERRIDES destination');
});

// -- FAULT REWARDS v2 (undercity_varied_fault_rewards_spec 2.0, 2026-09-29) ------------------
//
// A repair is crew + materials + the code, committed at once; a refusal
// consumes nothing. Every fault carries ONE fixed reward from
// lib/fault-rewards.json — RESOURCE into the tray, INTEGRITY +5 capped, or one
// OPPORTUNITY token — paid exactly once by the completion, never rolled.

const rewardsMod = require('../lib/rewards');
const REWARD_TABLE = require('../lib/fault-rewards.json').rewards;
const BALANCE_SPEC = require('./fixtures/fault-rewards-balance.json');   // the binder matrix: crew, materials, codes
const MATRIX = Object.entries(BALANCE_SPEC.binder_fault_matrix).flatMap(([sector, list]) => list.map((m) => ({ ...m, sector })));
const NORMAL = MATRIX;   // every fault is a normal repair since the 2026-09-27 deck

/** Stock the tray with exactly the binder materials, plus what is asked. */
function stock(game, code, materials, extra = {}) {
  game.setInventory(code, { power: 0, water: 0, parts: 0, med: 0, ...materials, ...extra });
}
const inventoriesOf = (game) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(game.state.sectors).map(([c, s]) => [c, s.inventory]))));
const codeOf = (id) => loadContent().faults.faults.find((f) => f.code === id).valid_codes[0];
const defOf = (id) => loadContent().faults.faults.find((f) => f.code === id);
const liveFault = (game, sector, code) => game.state.sectors[sector].faults.find((f) => f.code === code && !f.resolved);
/** Fire a fault, stock its recipe, submit its first valid code with the binder crew. */
function repair(game, code, sector, extra = {}) {
  const def = defOf(code);
  if (!liveFault(game, sector, code)) assert.equal(game.fireFault(code, sector).ok, true, `${code} did not fire`);
  const inst = liveFault(game, sector, code);
  stock(game, sector, def.resources_required, extra);
  const res = submitCode(game, { sector, fault_code: code, code: def.valid_codes[0], workers_assigned: def.crew_required });
  return { res, inst, def };
}
const submitFor = (game, code, sector, over = {}) => submitCode(game, { sector, fault_code: code, code: codeOf(code), workers_assigned: defOf(code).crew_required, ...over });

test('the table: 60 faults, one fixed reward each — 30 RESOURCE (18 parts, 6 power, 6 med), 18 INTEGRITY, 12 OPPORTUNITY', () => {
  // 36 from the workbook + the twelve reference-chain faults (2026-10-04) +
  // the twelve late-shift faults (2026-10-05), balanced sector by sector the
  // same day (test/reward-balance.test.js holds the matrix); no new reward type exists.
  const content = loadContent().faults.faults;
  assert.equal(Object.keys(REWARD_TABLE).length, 60);
  const by = { RESOURCE: 0, INTEGRITY: 0, OPPORTUNITY: 0 };
  const res = {};
  const tok = {};
  for (const [code, r] of Object.entries(REWARD_TABLE)) {
    const def = content.find((f) => f.code === code);
    assert.ok(def, `${code} is not in the deck`);
    assert.equal(def.sector, r.sector, `${code} sector`);
    by[r.type] += 1;
    if (r.type === 'RESOURCE') res[r.resource] = (res[r.resource] || 0) + r.amount;
    if (r.type === 'OPPORTUNITY') tok[r.token] = (tok[r.token] || 0) + 1;
    if (r.type === 'INTEGRITY') assert.equal(r.amount, 5);
  }
  assert.deepEqual(by, { RESOURCE: 30, INTEGRITY: 18, OPPORTUNITY: 12 });
  assert.deepEqual(res, { parts: 18, power: 6, med: 6 });
  assert.deepEqual(tok, { SECOND_CHANCE: 3, RESERVE_CREW: 3, EMERGENCY_REPAIR_KIT: 3, STABILISER: 3 });
  for (const def of content) assert.ok(REWARD_TABLE[def.code], `${def.code} has no reward`);
  // dealt at fire, verbatim, never rolled: the same fault in two runs carries the same reward
  const a = running(); a.fireFault('F-101', 'POW');
  const b = newGame({ runId: 'other-run' }); b.setPhase('ROUND_2'); b.fireFault('F-101', 'POW');
  assert.equal(liveFault(a, 'POW', 'F-101').reward.text, '+1 PARTS');
  assert.equal(liveFault(b, 'POW', 'F-101').reward.text, '+1 PARTS');
  assert.equal(liveFault(a, 'POW', 'F-101').reward.display_label, '+1 PARTS');
  assert.equal(liveFault(a, 'POW', 'F-101').reward.fixed, true);
  assert.equal(logEvents(a, 'fault_reward_assigned')[0].reward_type, 'RESOURCE');
  // no rolled shape anywhere
  assert.equal(rewardsMod.tableReward(a, 'F-105').token, 'RESERVE_CREW');
  assert.equal(rewardsMod.tableReward(a, 'F-999'), null);
});

test('resolve F-101: POW receives exactly +1 Parts, once', () => {
  const game = running();
  game.setIntegrity('POW', 60);
  const { res, inst, def } = repair(game, 'F-101', 'POW');
  assert.equal(res.accepted, true, res.reason);
  const tray = game.state.sectors.POW.inventory;
  assert.equal(tray.parts, 1, 'the recipe left and one part came back');
  assert.equal(tray.water, def.resources_required.water - def.resources_required.water);
  assert.equal(res.reward.applied, true);
  assert.equal(res.reward.result_text, '+1 PARTS');
  assert.ok(game.state.rewards_claimed[inst.id]);
  assert.equal(inst.reward_applied, true);
  assert.ok(inst.reward_awarded_at);
  const ev = logEvents(game, 'reward_awarded');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].reward_type, 'RESOURCE');
  assert.deepEqual(ev[0].reward_value, { resource: 'parts', amount: 1 });
  assert.equal(game.state.sectors.POW.integrity, 60, 'a resource reward moved health');
  // a second submit is refused and pays nothing
  assert.equal(submitFor(game, 'F-101', 'POW').reason, 'unknown_fault');
  assert.equal(game.state.sectors.POW.inventory.parts, 1);
  assert.equal(game.applyFaultReward('POW', inst, { via: 'resolve', by: 'POW' }).reason, 'duplicate');
  assert.equal(logEvents(game, 'reward_awarded').length, 1);
});

test('resolve F-203: WTR receives +5 Integrity, capped at the existing maximum', () => {
  const game = running();
  game.setIntegrity('WTR', 60);
  const { res } = repair(game, 'F-203', 'WTR');
  assert.equal(res.accepted, true, res.reason);
  assert.equal(game.state.sectors.WTR.integrity, 65);
  assert.equal(res.reward.result_text, '+5 INTEGRITY');
  assert.deepEqual(game.state.sectors.WTR.inventory, { power: 0, water: 0, parts: 0, med: 0 }, 'an integrity reward moved stock');
  // near the ceiling: capped, never over
  const g2 = running(); g2.setIntegrity('WTR', 98);
  assert.equal(repair(g2, 'F-203', 'WTR').res.accepted, true);
  assert.equal(g2.state.sectors.WTR.integrity, 100);
  assert.ok(/AT MAXIMUM/.test(g2.state.sectors.WTR.faults.find((f) => f.code === 'F-203').reward.result_text));
  const g3 = running(); g3.setIntegrity('WTR', 100);
  repair(g3, 'F-203', 'WTR');
  assert.equal(g3.state.sectors.WTR.integrity, 100);
});

test('resolve F-105: AGR receives exactly one Reserve Crew token', () => {
  const game = running();
  const { res, inst } = repair(game, 'F-105', 'AGR');
  assert.equal(res.accepted, true, res.reason);
  const tokens = game.state.sectors.AGR.opportunities;
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].token, 'RESERVE_CREW');
  assert.equal(tokens[0].source_fault, inst.id);
  assert.equal(res.reward.result_text, 'RESERVE CREW TOKEN');
  const f = forSector(game, 'AGR').sectors.AGR;
  assert.equal(f.opportunities.tokens.length, 1);
  assert.equal(f.opportunities.tokens[0].label, 'RESERVE CREW');
  assert.equal(forSector(game, 'POW').sectors.POW.opportunities.tokens.length, 0);
  assert.equal(logEvents(game, 'opportunity_granted').length, 1);
  assert.ok(/TACTICAL OPPORTUNITIES/.test(SECTOR_INDEX) && /id="tokens-block"/.test(SECTOR_INDEX) && /type: 'opportunity_use'/.test(SECTOR_SCRIPT));
  assert.equal(game.state.sectors.AGR.workforce.active, running().state.sectors.AGR.workforce.active, 'a token changed the workforce');
});

test('use Reserve Crew: the chosen repair counts +1 temporary worker, and the token is consumed', () => {
  const game = running();
  repair(game, 'F-105', 'AGR');                                   // the token
  const def = loadContent().faults.faults.find((f) => f.sector === 'AGR' && f.crew_required >= 2 && f.code !== 'F-105');
  assert.ok(def, 'no AGR fault needs two workers');
  game.fireFault(def.code, 'AGR');
  stock(game, 'AGR', def.resources_required);
  const active = game.state.sectors.AGR.workforce.active;
  assert.equal(submitFor(game, def.code, 'AGR', { workers_assigned: def.crew_required - 1 }).reason, 'insufficient_crew');
  const use = game.useOpportunity('AGR', 'RESERVE_CREW', { fault: def.code });
  assert.equal(use.ok, true); assert.equal(use.effect, 'armed');
  assert.equal(game.state.sectors.AGR.opportunities.length, 0, 'the token was not consumed');
  assert.deepEqual(forSector(game, 'AGR').sectors.AGR.faults.find((x) => x.code === def.code).armed, ['reserve_crew']);
  const res = submitFor(game, def.code, 'AGR', { workers_assigned: def.crew_required - 1 });
  assert.equal(res.accepted, true, res.reason);
  assert.equal(game.state.sectors.AGR.workforce.active, active, 'the workforce grew');
  assert.equal(game.useOpportunity('AGR', 'RESERVE_CREW', { fault: def.code }).reason, 'no_token');
  assert.equal(logEvents(game, 'opportunity_used').length, 1);
  assert.equal(logEvents(game, 'opportunity_applied').length, 1);
  assert.ok(game.state.sectors.AGR.opportunities_used[0].applied_at, 'the attempt did not record the spend');
});

test('use Second Chance after a rejected code: that rejection does not count toward the lockout, and the token is consumed', () => {
  const game = running();
  repair(game, 'F-006', 'COM');                                   // the token
  game.fireFault('F-211', 'COM');
  const inst = liveFault(game, 'COM', 'F-211');
  stock(game, 'COM', defOf('F-211').resources_required);
  const wrong = () => submitFor(game, 'F-211', 'COM', { code: 'P-00-000' });
  wrong(); wrong();
  assert.equal(inst.consecutive_invalid, 2);
  assert.equal(forSector(game, 'COM').sectors.COM.faults.find((x) => x.code === 'F-211').second_chance_available, true);
  const use = game.useOpportunity('COM', 'SECOND_CHANCE', { fault: 'F-211' });
  assert.equal(use.ok, true); assert.equal(use.effect, 'rejection_forgiven'); assert.equal(use.consecutive_invalid, 1);
  assert.equal(inst.resolved, false, 'the wrong code was made right');
  assert.equal(game.state.sectors.COM.opportunities.length, 0);
  wrong();
  assert.equal(inst.consecutive_invalid, 2); assert.equal(inst.locked_until_s, 0, 'the forgiven rejection still counted');
  wrong();
  assert.equal(inst.locked_until_s, 20, 'the third counted rejection did not lock');
  assert.equal(game.useOpportunity('COM', 'SECOND_CHANCE', { fault: 'F-211' }).reason, 'no_token');
  // the rejection that locked the console can be forgiven too: the lock lifts, the two before it still count
  const g2 = running();
  repair(g2, 'F-006', 'COM');
  g2.fireFault('F-211', 'COM'); stock(g2, 'COM', defOf('F-211').resources_required);
  const i2 = liveFault(g2, 'COM', 'F-211');
  for (let i = 0; i < 3; i += 1) submitFor(g2, 'F-211', 'COM', { code: 'P-00-000' });
  assert.equal(i2.locked_until_s, 20);
  const u2 = g2.useOpportunity('COM', 'SECOND_CHANCE', { fault: 'F-211' });
  assert.equal(u2.ok, true); assert.equal(u2.unlocked, true);
  assert.equal(i2.locked_until_s, 0); assert.equal(i2.consecutive_invalid, 2); assert.equal(i2.lockouts, 0);
  assert.equal(submitFor(g2, 'F-211', 'COM', { code: 'P-00-000' }).locked_until_s, 20, 'the next rejection did not lock again');
  assert.equal(g2.useOpportunity('COM', 'SECOND_CHANCE', { fault: 'F-211' }).reason, 'no_token');
});

test('use Emergency Repair Kit: the chosen repair costs one Part fewer, never below zero, and the token is consumed', () => {
  const game = running();
  repair(game, 'F-510', 'AGR');                                   // the token
  const def = loadContent().faults.faults.find((f) => f.sector === 'AGR' && Number((f.resources_required || {}).parts) >= 1 && f.code !== 'F-510');
  assert.ok(def, 'no AGR fault needs parts');
  game.fireFault(def.code, 'AGR');
  const short = { ...def.resources_required, parts: def.resources_required.parts - 1 };
  stock(game, 'AGR', short);
  assert.equal(submitFor(game, def.code, 'AGR').reason, 'insufficient_resources');
  assert.equal(forSector(game, 'AGR').sectors.AGR.faults.find((x) => x.code === def.code).materials_ready, false);
  const use = game.useOpportunity('AGR', 'EMERGENCY_REPAIR_KIT', { fault: def.code });
  assert.equal(use.ok, true); assert.equal(use.effect, 'armed');
  assert.equal(forSector(game, 'AGR').sectors.AGR.faults.find((x) => x.code === def.code).materials_ready, true, 'the kit did not take a part off the recipe');
  const res = submitFor(game, def.code, 'AGR');
  assert.equal(res.accepted, true, res.reason);
  assert.equal(res.consumed.parts, def.resources_required.parts - 1);
  for (const [k, v] of Object.entries(def.resources_required)) if (k !== 'parts') assert.equal(res.consumed[k], v, `the kit reduced ${k}`);
  assert.equal(game.state.sectors.AGR.opportunities.length, 0);
  // never below zero: a recipe without parts cannot take the kit
  const g2 = running();
  repair(g2, 'F-510', 'AGR');
  const noParts = loadContent().faults.faults.find((f) => f.sector === 'AGR' && !Number((f.resources_required || {}).parts) && f.code !== 'F-510');
  if (noParts) {
    g2.fireFault(noParts.code, 'AGR');
    assert.equal(g2.useOpportunity('AGR', 'EMERGENCY_REPAIR_KIT', { fault: noParts.code }).reason, 'no_parts_to_reduce');
    assert.equal(g2.state.sectors.AGR.opportunities.length, 1, 'a refused use consumed the token');
  }
  assert.deepEqual(rewardsMod.effectiveRequirements({ resources_required: { parts: 0, water: 1 }, armed: { repair_kit: 'x' } }), { parts: 0, water: 1 });
});

test('use Stabiliser: the next minute of one unresolved fault\'s decay is blocked once, and the token is consumed', () => {
  const game = running();
  repair(game, 'F-512', 'COM');                                   // the token
  game.fireFault('F-211', 'COM');
  const f = liveFault(game, 'COM', 'F-211');
  assert.ok(f.decay_per_min > 0);
  game.setIntegrity('COM', 80);
  const use = game.useOpportunity('COM', 'STABILISER', { fault: 'F-211' });
  assert.equal(use.ok, true); assert.equal(use.effect, 'decay_blocked'); assert.equal(use.duration_s, 60);
  assert.equal(game.state.sectors.COM.opportunities.length, 0, 'the token was not consumed');
  assert.equal(forSector(game, 'COM').sectors.COM.faults.find((x) => x.code === 'F-211').stabilised, true);
  game.tick(30000);
  assert.equal(game.state.sectors.COM.integrity, 80, 'decay was not blocked');
  assert.equal(f.resolved, false, 'the stabiliser resolved the fault');
  // The block lasts its full minute of game time — it used to count down at double speed (audit ECO-01).
  for (let i = 0; i < 29; i += 1) game.tick(1000);
  assert.equal(game.state.sectors.COM.integrity, 80, 'the block ended before its minute');
  assert.ok(game.state.effects.some((e) => e.kind === 'fault_stabilised'), 'the stabiliser effect ended early');
  game.tick(1000);
  assert.ok(!game.state.effects.some((e) => e.kind === 'fault_stabilised'), 'the stabiliser outlived its minute');
  game.tick(5000);
  assert.ok(game.state.sectors.COM.integrity < 80, 'decay did not resume after the minute');
  assert.equal(forSector(game, 'COM').sectors.COM.faults.find((x) => x.code === 'F-211').stabilised, false);
  assert.equal(game.useOpportunity('COM', 'STABILISER', { fault: 'F-211' }).reason, 'no_token');
  assert.equal(logEvents(game, 'opportunity_used').length, 1);
});

test('refresh after F-201 was resolved: it stays resolved and POW gets no second Part', () => {
  const game = running();
  const { inst } = repair(game, 'F-201', 'POW');
  assert.equal(game.state.sectors.POW.inventory.parts, 1);              // recipe gone, one part back
  for (let i = 0; i < 3; i += 1) assert.equal(forSector(game, 'POW').sectors.POW.inventory.parts, 1);   // a re-render
  const again = newGame({ runId: 'rewards-restore' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.equal(again.state.sectors.POW.inventory.parts, 1);
  const f = again.state.sectors.POW.faults.find((x) => x.id === inst.id);
  assert.equal(f.resolved, true); assert.equal(f.reward_applied, true);
  assert.equal(again.applyFaultReward('POW', f, { via: 'resolve', by: 'POW' }).reason, 'duplicate');
  assert.equal(again.state.sectors.POW.inventory.parts, 1);
  assert.equal(submitFor(again, 'F-201', 'POW').reason, 'unknown_fault');
  assert.equal(again.state.sectors.POW.inventory.parts, 1);
  assert.equal(logEvents(game, 'reward_awarded').length, 1);
  assert.equal(logEvents(again, 'reward_awarded').length, 0);
  assert.equal(logEvents(again, 'fault_reward_duplicate_blocked').length, 1);
  // a token store survives a restart too, and a snapshot from the rolled era takes the table's reward
  const g2 = running(); repair(g2, 'F-105', 'AGR');
  const snap = JSON.parse(JSON.stringify(g2.serialise()));
  const old = snap.state.sectors.POW; delete old.opportunities;
  g2.fireFault('F-101', 'POW');
  snap.state.sectors.POW.faults = [{ ...JSON.parse(JSON.stringify(liveFault(g2, 'POW', 'F-101'))), reward: { archetype: 'LOCAL_RECOVERY_5', label: 'old' } }];
  const g3 = newGame({ runId: 'rewards-legacy' }); g3.restore(snap);
  assert.equal(g3.state.sectors.AGR.opportunities.length, 1);
  assert.deepEqual(g3.state.sectors.POW.opportunities, []);
  assert.equal(g3.state.sectors.POW.faults[0].reward.text, '+1 PARTS', 'an old rolled reward was not replaced by the table');
});

test('resolve all twelve R2 faults: exactly the twelve mapped rewards, no substitution', () => {
  const game = running();
  const content = loadContent().faults.faults.filter((f) => f.round === 'R2');
  assert.equal(content.length, 12);
  const types = [];
  for (const def of content) {
    game.setIntegrity(def.sector, 50);
    const { res, inst } = repair(game, def.code, def.sector);
    assert.equal(res.accepted, true, `${def.code}: ${res.reason}`);
    const t = REWARD_TABLE[def.code];
    assert.equal(inst.reward.type, t.type, def.code);
    if (t.type === 'RESOURCE') { assert.equal(inst.reward.resource, t.resource); assert.equal(res.reward.resources[t.resource], t.amount, def.code); }
    if (t.type === 'INTEGRITY') assert.equal(game.state.sectors[def.sector].integrity, 55, `${def.code} integrity`);
    if (t.type === 'OPPORTUNITY') assert.ok(game.state.sectors[def.sector].opportunities.some((e) => e.source_fault === inst.id && e.token === t.token), `${def.code} token`);
    types.push(t.type);
  }
  assert.equal(logEvents(game, 'reward_awarded').length, 12);
  assert.equal(Object.keys(game.state.rewards_claimed).length, 12);
  assert.deepEqual(types.sort(), ['INTEGRITY', 'INTEGRITY', 'INTEGRITY', 'OPPORTUNITY', 'OPPORTUNITY', 'RESOURCE', 'RESOURCE', 'RESOURCE', 'RESOURCE', 'RESOURCE', 'RESOURCE', 'RESOURCE']);
});

test('a failed repair pays nothing: wrong code, short crew, short tray', () => {
  const game = running();
  const def = defOf('F-101');
  game.fireFault('F-101', 'POW');
  const inst = liveFault(game, 'POW', 'F-101');
  stock(game, 'POW', def.resources_required);
  assert.equal(submitFor(game, 'F-101', 'POW', { code: 'P-00-000' }).accepted, false);
  assert.equal(submitFor(game, 'F-101', 'POW', { workers_assigned: def.crew_required - 1 }).reason, 'insufficient_crew');
  stock(game, 'POW', { ...def.resources_required, parts: 0 });
  assert.equal(submitFor(game, 'F-101', 'POW').reason, 'insufficient_resources');
  assert.equal(Object.keys(game.state.rewards_claimed).length, 0);
  assert.equal(logEvents(game, 'reward_awarded').length, 0);
  assert.equal(inst.reward_applied, false);
  assert.equal(game.state.sectors.POW.opportunities.length, 0);
  assert.equal(logEvents(game, 'fault_reward_assigned').length, 1, 'firing is not paying');
});

test('an integrity reward above the maximum stops at the maximum', () => {
  const game = running();
  game.setIntegrity('WTR', 99);
  repair(game, 'F-203', 'WTR');
  assert.equal(game.state.sectors.WTR.integrity, 100);
  const g2 = running();
  g2.patchConfig({ reward_health_cap: 90 });
  g2.setIntegrity('WTR', 88);
  repair(g2, 'F-203', 'WTR');
  assert.equal(g2.state.sectors.WTR.integrity, 90);
});

test('the card says REPAIR REWARD, the resolved row keeps it, the banner names it, and the facilitator sees paid rewards and tokens', () => {
  assert.ok(/REPAIR REWARD: <b id="card-reward-text">/.test(SECTOR_INDEX), 'the card lacks the REPAIR REWARD label');
  assert.ok(/id="card-armed"/.test(SECTOR_INDEX) && /RESERVE CREW ARMED/.test(SECTOR_SCRIPT) && /REWARD CLAIMED/.test(SECTOR_SCRIPT));
  assert.ok(/FAULT RESOLVED/.test(SECTOR_SCRIPT) && /REWARD: \$\{r\.result_text/.test(SECTOR_SCRIPT), 'the banner does not name the reward');
  assert.ok(!/reward_choose|renderRewardChoices|reward-choose/.test(SECTOR_SCRIPT) && !/id="reward-choose"/.test(SECTOR_INDEX), 'a choosing reward is still on the screen');
  assert.ok(/REPAIR REWARD/.test(CONTROL_SCRIPT) && /grant_opportunity/.test(CONTROL_SCRIPT) && /revoke_opportunity/.test(CONTROL_SCRIPT) && /TACTICAL OPPORTUNITIES/.test(CONTROL_SCRIPT));
  const game = running();
  game.fireFault('F-101', 'POW');
  assert.equal(forSector(game, 'POW').sectors.POW.faults[0].reward.display, 'REPAIR REWARD: +1 PARTS');
  assert.equal(forControl(game).sectors.POW.faults[0].reward_type, 'RESOURCE');
  repair(game, 'F-101', 'POW');
  const done = forSector(game, 'POW').sectors.POW.recently_resolved[0];
  assert.equal(done.reward_claimed, true); assert.equal(done.reward.result_text, '+1 PARTS');
  assert.equal(forControl(game).rewards_claimed[done.id].type, 'RESOURCE');
});

test('a facilitator clear pays nothing by default; the explicit override pays as shown and is logged; the drawer can grant and revoke a token', () => {
  const game = running();
  game.fireFault('F-101', 'POW');
  const inst = liveFault(game, 'POW', 'F-101');
  const parts = game.state.sectors.POW.inventory.parts;
  assert.equal(game.clearFault('POW', 'F-101', 'facilitator cleared'), true);
  assert.equal(game.state.rewards_claimed[inst.id], undefined);
  assert.equal(game.state.sectors.POW.inventory.parts, parts);
  assert.equal(logEvents(game, 'fault_reward_force_resolve_skipped').length, 1);
  const g2 = running();
  g2.fireFault('F-101', 'POW');
  const i2 = liveFault(g2, 'POW', 'F-101');
  const p2 = g2.state.sectors.POW.inventory.parts;
  assert.equal(g2.clearFault('POW', 'F-101', 'facilitator cleared', { withReward: true }), true);
  assert.ok(g2.state.rewards_claimed[i2.id], 'the explicit override did not pay');
  assert.equal(g2.state.sectors.POW.inventory.parts, p2 + 1);
  assert.equal(logEvents(g2, 'fault_reward_admin_override').length, 1);
  assert.equal(logEvents(g2, 'reward_awarded')[0].facilitator_override, true);
  // emergency corrections: a token in, a token out, both logged and both behind the override wrapper
  assert.equal(g2.grantOpportunity('POW', 'STABILISER', { reason: 'test' }).ok, true);
  assert.equal(g2.state.sectors.POW.opportunities.length, 1);
  assert.equal(g2.grantOpportunity('POW', 'NOPE').reason, 'unknown_token');
  assert.equal(g2.revokeOpportunity('POW', 'STABILISER', { reason: 'test' }).ok, true);
  assert.equal(g2.state.sectors.POW.opportunities.length, 0);
  assert.equal(g2.revokeOpportunity('POW', 'STABILISER').reason, 'no_token');
  assert.equal(logEvents(g2, 'opportunity_granted_by_facilitator').length, 1);
  assert.equal(logEvents(g2, 'opportunity_revoked').length, 1);
  assert.equal(override.ALLOWED.grant_opportunity, 'sector'); assert.equal(override.ALLOWED.revoke_opportunity, 'sector');
  assert.deepEqual(override.snapshot(g2, 'grant_opportunity', { sector: 'POW' }).opportunities, []);
});

test('the debrief folds repairs and rewards: materials consumed, rewards by family, tokens granted and used', () => {
  const game = running();
  repair(game, 'F-101', 'POW');                                   // RESOURCE
  repair(game, 'F-105', 'AGR');                                   // OPPORTUNITY
  game.fireFault('F-209', 'AGR');
  assert.equal(game.useOpportunity('AGR', 'RESERVE_CREW', { fault: 'F-209' }).ok, true);
  const d = analyse(game.log.readAll(), { runId: 'test-run' }).rounds.R2;
  assert.equal(d.repairs.count, 2);
  assert.equal(d.rewards.awarded, 2); assert.equal(d.rewards.assigned, 3);
  assert.equal(d.rewards.by_type.RESOURCE, 1); assert.equal(d.rewards.by_type.OPPORTUNITY, 1);
  assert.equal(d.rewards.resources.parts, 1);
  assert.equal(d.rewards.tokens_granted.RESERVE_CREW, 1); assert.equal(d.rewards.tokens_used, 1);
  assert.ok(d.timeline.some((t) => t.kind === 'reward' && /RESERVE CREW/.test(t.text)));
  assert.ok(d.timeline.some((t) => t.kind === 'reward' && /F-101 reward: \+1 PARTS/.test(t.text)));
  const ev = logEvents(game, 'reward_awarded')[0];
  for (const k of ['run_id', 'round', 'fault', 'instance', 'sector', 'reward_type', 'reward_value', 'reward_awarded_at', 'key']) assert.ok(k in ev, `reward_awarded lacks ${k}`);
  const used = logEvents(game, 'opportunity_used')[0];
  assert.ok('opportunity_token_used_at' in used && used.token === 'RESERVE_CREW' && used.fault === 'F-209');
  const rc = logEvents(game, 'repair_completed')[0];
  for (const k of ['instance', 'fault', 'sector', 'resolved_round', 'crew_assigned', 'materials_consumed', 'resolution_success', 'reward_type', 'reward_text', 'reward_result']) assert.ok(k in rc, `repair_completed lacks ${k}`);
});

test('parameterised: every normal fault refuses a short tray, short crew and a wrong code without consuming, then consumes exactly its recipe once and pays exactly its mapped reward', () => {
  for (const m of NORMAL) {
    const game = newGame({ runId: `p-${m.fault_id}` }); game.setPhase('ROUND_2'); game.clock('start');
    game.fireFault(m.fault_id, m.sector);
    const inst = liveFault(game, m.sector, m.fault_id);
    const table = REWARD_TABLE[m.fault_id];
    assert.equal(inst.reward.type, table.type, `${m.fault_id} reward type`);
    assert.equal(inst.reward.fixed, true);
    const args = (over) => ({ sector: m.sector, fault_code: m.fault_id, code: codeOf(m.fault_id), workers_assigned: m.crew, ...over });
    const [firstMat] = Object.keys(m.materials);
    stock(game, m.sector, m.materials, { [firstMat]: m.materials[firstMat] - 1 });
    let before = inventoriesOf(game);
    let r = submitCode(game, args({}));
    assert.equal(r.reason, 'insufficient_resources', `${m.fault_id}: a short tray was accepted`);
    assert.equal(r.short, undefined, 'the shortfall never reaches the console');
    assert.deepEqual(inventoriesOf(game), before, `${m.fault_id}: a refusal consumed something`);
    assert.equal(inst.wrong_code_attempts, 0, `${m.fault_id}: short materials counted as a wrong code`);
    stock(game, m.sector, m.materials);
    before = inventoriesOf(game);
    r = submitCode(game, args({ workers_assigned: m.crew - 1 }));
    assert.equal(r.reason, 'insufficient_crew', `${m.fault_id}: short crew was accepted`);
    assert.deepEqual(inventoriesOf(game), before);
    r = submitCode(game, args({ code: 'P-00-000' }));
    assert.equal(r.reason, 'invalid_code');
    assert.deepEqual(inventoriesOf(game), before, `${m.fault_id}: a wrong code consumed materials`);
    assert.equal(inst.wrong_code_attempts, 1);
    assert.equal(Object.keys(game.state.rewards_claimed).length, 0, `${m.fault_id}: a refusal paid`);
    game.setIntegrity(m.sector, 50);
    const consumedBefore = game.state.repair_material_units_consumed;
    r = submitCode(game, args({}));
    assert.equal(r.accepted, true, `${m.fault_id}: ${r.reason}`);
    assert.deepEqual(r.consumed, m.materials, `${m.fault_id}: consumed ${JSON.stringify(r.consumed)}`);
    const tray = game.state.sectors[m.sector].inventory;
    const back = table.type === 'RESOURCE' ? { [table.resource]: table.amount } : {};
    for (const k of ['power', 'water', 'parts', 'med']) assert.equal(tray[k], back[k] || 0, `${m.fault_id}: ${k} left ${tray[k]} (reward ${inst.reward.text})`);
    assert.equal(game.state.sectors[m.sector].integrity, table.type === 'INTEGRITY' ? 55 : 50, `${m.fault_id}: health after the reward`);
    if (table.type === 'OPPORTUNITY') assert.ok(game.state.sectors[m.sector].opportunities.some((e) => e.token === table.token), `${m.fault_id}: no token`);
    assert.equal(game.state.repair_material_units_consumed, consumedBefore + Object.values(m.materials).reduce((a, b) => a + b, 0));
    assert.equal(logEvents(game, 'reward_awarded').length, 1);
    assert.equal(submitCode(game, args({})).reason, 'unknown_fault', `${m.fault_id}: resolved twice`);
  }
});

test('F-302, F-304 and F-404 carry no deadline; the STABILISER is a timed effect, not one', () => {
  const game = running();
  for (const [code, sector] of [['F-302', 'WTR'], ['F-304', 'TRN'], ['F-404', 'TRN']]) {
    game.fireFault(code, sector);
    const f = liveFault(game, sector, code);
    for (const k of ['deadline', 'deadline_s', 'deadline_remaining_s', 'deadline_at', 'expired', 'integrity_penalty']) assert.equal(k in f, false, `${code} has ${k}`);
    assert.equal('deadline_s' in forSector(game, sector).sectors[sector].faults.find((x) => x.code === code), false);
  }
});

test('two submissions for the same fault cannot double-spend or double-resolve', () => {
  const game = running();
  game.fireFault('F-201', 'POW');
  stock(game, 'POW', { parts: 4, water: 2 });
  const a = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-340', workers_assigned: 2 });
  const b = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-340', workers_assigned: 2 });
  assert.equal(a.accepted, true); assert.equal(b.accepted, false); assert.equal(b.reason, 'unknown_fault');
  assert.equal(game.state.sectors.POW.inventory.parts, 4 - 2 + 1);
  assert.equal(game.state.sectors.POW.inventory.water, 2 - 1);
  assert.equal(logEvents(game, 'repair_completed').length, 1);
  assert.equal(logEvents(game, 'reward_awarded').length, 1);
  assert.equal(game.state.repair_material_units_consumed, 3);
});

// -- v18: the tray and the round timer by hand -------------------------------------------
//
// RESOURCE CONTROL sets a sector's REAL tray to exact values, atomically,
// with a reason, and nothing else moves. The GAME TIMER drives the one round
// clock every screen shows; 00:00 still moves nothing.

const everythingBut = (game, ...skip) => {
  const st = JSON.parse(JSON.stringify(game.serialise()));
  delete st.saved_at;   // a millisecond stamp, not state
  for (const k of skip) delete st[k];
  if (st.state) for (const k of skip) delete st.state[k];
  return st;
};

test('v18 resource control: an exact override sets the real tray atomically, never below zero, refusing fractions, words and unknown resources', () => {
  const game = running();
  const pow = game.state.sectors.POW;
  const start = { ...pow.inventory };
  const r = game.overrideInventory('POW', { power: start.power + 1 }, { reason: 'playtest correction' });
  assert.equal(r.ok, true); assert.deepEqual(r.delta, { power: 1 });
  assert.equal(pow.inventory.power, start.power + 1);
  assert.equal(forSector(game, 'POW').sectors.POW.inventory.power, start.power + 1, 'the sector console did not see it');
  assert.equal(forControl(game).sectors.POW.inventory.power, start.power + 1, 'the admin did not see it');
  assert.equal('inventory' in (forBigscreen(game).sectors.POW || {}), false, 'the wall shows real stock');
  // atomic: one bad value refuses the whole apply
  const before = { ...pow.inventory };
  assert.equal(game.overrideInventory('POW', { water: 9, parts: -1 }).reason, 'negative_value');
  assert.equal(game.overrideInventory('POW', { water: 9, parts: 1.5 }).reason, 'invalid_value');
  assert.equal(game.overrideInventory('POW', { water: 9, parts: '3' }).reason, 'invalid_value');
  assert.equal(game.overrideInventory('POW', { water: 9, parts: NaN }).reason, 'invalid_value');
  assert.equal(game.overrideInventory('POW', { water: 9, gold: 1 }).reason, 'unknown_resource');
  assert.equal(game.overrideInventory('POW', {}).reason, 'nothing_to_change');
  assert.equal(game.overrideInventory('XXX', { water: 1 }).reason, 'unknown_sector');
  assert.deepEqual(pow.inventory, before, 'a refused apply moved something');
  // several at once, all together
  const multi = game.overrideInventory('POW', { water: 0, parts: 7, med: 2 }, { reason: 'x' });
  assert.equal(multi.ok, true); assert.deepEqual(multi.after, { ...before, water: 0, parts: 7, med: 2 });
  assert.deepEqual(multi.delta, { water: 0 - before.water, parts: 7 - before.parts, med: 2 - before.med });
  assert.equal(pow.inventory.water, 0);
});

test('v18 resource control: a reason is required, the audit line carries before/after/delta with round and phase, and nothing else in the game moves', () => {
  const game = running();
  assert.equal(override.validate({ action: 'resource_override', payload: { sector: 'POW', values: { power: 1 } } }).reason, 'reason_required');
  assert.equal(override.validate({ action: 'resource_override', reason: 'x', payload: { sector: 'POW', values: {} } }).reason, 'values_required');
  assert.equal(override.validate({ action: 'resource_override', reason: 'x', payload: { sector: 'POW', values: { power: -1 } } }).reason, 'negative_value');
  assert.equal(override.validate({ action: 'resource_override', reason: 'x', payload: { sector: 'POW', values: { power: 2.5 } } }).reason, 'invalid_value');
  assert.equal(override.validate({ action: 'resource_override', reason: 'x', payload: { sector: 'POW', values: { power: '' } } }).reason, 'invalid_value');
  assert.equal(override.validate({ action: 'resource_override', reason: 'x', payload: { sector: 'POW', values: { fuel: 1 } } }).reason, 'unknown_resource');
  assert.equal(override.validate({ action: 'resource_override', reason: 'x', payload: { sector: 'POW', values: { power: 4 } } }).ok, true);
  assert.deepEqual(override.snapshot(game, 'resource_override', { sector: 'POW' }).inventory, game.state.sectors.POW.inventory);
  assert.equal(override.targetName(game, 'resource_override', { sector: 'POW' }), 'POW');
  // the world before
  game.setBroadcastRow('POW', { power: 1, water: 1, med: 1, parts: 1 }, { by: 'COM' });
  readyTransfer(game, { from: 'WTR', to: 'POW', resource: 'water', amount: 1 });
  game.fireFault('F-001', 'POW'); game.setInventory('POW', { parts: 1 });
  submitCode(game, { sector: 'POW', fault_code: 'F-001', code: loadContent().faults.faults.find((f) => f.code === 'F-001').valid_codes[0], workers_assigned: 1 });
  game.cycleControl('process');
  const snap = {
    requests: game.state.requests.length, transfers: game.state.transfers.length, stamps: game.stampsUsed(), heals: game.medHealsUsed(),
    board: JSON.stringify(game.state.broadcast.rows.POW), consumed: game.state.repair_material_units_consumed, upkeep_passes: game.state.cycle.number,
    rewards_claimed: JSON.stringify(game.state.rewards_claimed), faults: JSON.stringify(game.state.sectors.POW.faults), integrity: game.state.sectors.POW.integrity,
  };
  const r = game.overrideInventory('POW', { power: 6, parts: 0 }, { reason: 'playtest correction', by: 'facilitator' });
  assert.equal(r.ok, true);
  const ev = logEvents(game, 'admin_resource_override').pop();
  for (const k of ['sector', 'before', 'after', 'delta', 'reason', 'by', 'round', 'phase', 'run_id', 't']) assert.ok(k in ev, `audit lacks ${k}`);
  assert.equal(ev.sector, 'POW'); assert.equal(ev.reason, 'playtest correction'); assert.equal(ev.round, 'R2'); assert.equal(ev.phase, 'ROUND_2');
  assert.equal(ev.after.power, 6); assert.equal(ev.delta.power, 6 - ev.before.power); assert.equal(ev.after.parts, 0);
  assert.deepEqual({
    requests: game.state.requests.length, transfers: game.state.transfers.length, stamps: game.stampsUsed(), heals: game.medHealsUsed(),
    board: JSON.stringify(game.state.broadcast.rows.POW), consumed: game.state.repair_material_units_consumed, upkeep_passes: game.state.cycle.number,
    rewards_claimed: JSON.stringify(game.state.rewards_claimed), faults: JSON.stringify(game.state.sectors.POW.faults), integrity: game.state.sectors.POW.integrity,
  }, snap, 'something besides the tray moved');
  assert.equal(forBigscreen(game).broadcast.rows.POW.power, 1, "COM's board followed the real tray");
  const again = newGame({ runId: 'v18-restore' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.equal(again.state.sectors.POW.inventory.power, 6, 'a restart lost the override');
  assert.ok(Array.isArray(forControl(game).active_sectors), 'the console cannot tell which sectors are inactive');
});

test('CT-007/CT-008: add and take minutes, set MM:SS, never below 00:00; reset restores the round length, READY, and touches nothing else', () => {
  const game = running();
  const clk = game.state.round_clock;
  const len = clk.duration_s;   // Round 2's own 15:00
  assert.equal(clk.remaining_s, len);
  assert.equal(game.clock('add', 60, 'round', { reason: 'running long' }).ok, true);
  assert.equal(clk.remaining_s, len + 60);
  game.clock('add', -300, 'round', { reason: 'short' });
  assert.equal(clk.remaining_s, len - 240);
  game.clock('set', 125, 'round', { reason: 'restart' });
  assert.equal(clk.remaining_s, 125);
  game.clock('add', -300, 'round', { reason: 'floor' });
  assert.equal(clk.remaining_s, 0, 'went below 00:00');
  game.clock('set', -5, 'round', { reason: 'floor' });
  assert.equal(clk.remaining_s, 0);
  assert.equal(game.clock('warp', 1, 'round').reason, 'unknown_clock_action');
  const adj = logEvents(game, 'admin_timer_adjust');
  assert.equal(adj.length, 5);
  assert.deepEqual([adj[0].before_remaining_ms, adj[0].after_remaining_ms, adj[0].delta_ms, adj[0].reason], [len * 1000, (len + 60) * 1000, 60000, 'running long']);
  assert.equal(adj[3].after_remaining_ms, 0); assert.equal(adj[3].delta_ms, -125000);
  // reset: time only
  game.fireFault('F-201', 'POW'); game.injure('WTR', 1); game.requestHealing('WTR', { by: 'WTR' });
  readyTransfer(game, { from: 'WTR', to: 'POW', resource: 'water', amount: 1 });
  game.approveTransfer(game.state.transfers[0].id, { by: 'TRN' });
  game.setIntegrity('AGR', 61);
  const world = everythingBut(game, 'round_clock', 'ticker', 'feed', 'updated_at', 'game_clock_s');
  const res = game.clock('reset', null, 'round', { reason: 'fresh round' });
  assert.equal(res.ok, true); assert.equal(clk.remaining_s, len); assert.deepEqual([clk.status, clk.running], ['ready', false], 'reset must leave the timer READY for START');
  assert.deepEqual(everythingBut(game, 'round_clock', 'ticker', 'feed', 'updated_at', 'game_clock_s'), world, 'reset touched more than the time');
  assert.equal(game.state.round, 'R2'); assert.equal(game.state.phase, 'ROUND_2'); assert.equal(game.stampsUsed(), 1); assert.equal(game.state.sectors.AGR.integrity, 61);
  const rs = logEvents(game, 'admin_timer_reset').pop();
  assert.deepEqual([rs.before_remaining_ms, rs.default_remaining_ms, rs.reason], [0, len * 1000, 'fresh round']);
  // the wrapper checks the payload before anything moves
  assert.equal(override.validate({ action: 'timer_set', reason: 'x', payload: { seconds: -1 } }).reason, 'invalid_time');
  assert.equal(override.validate({ action: 'timer_set', reason: 'x', payload: { seconds: 12.5 } }).reason, 'invalid_time');
  assert.equal(override.validate({ action: 'timer_set', reason: 'x', payload: { seconds: 522 } }).ok, true);
  assert.equal(override.validate({ action: 'timer_adjust', reason: 'x', payload: { delta_s: 0 } }).reason, 'invalid_delta');
  assert.equal(override.validate({ action: 'timer_adjust', payload: { delta_s: 60 } }).reason, 'reason_required');
  assert.equal(override.validate({ action: 'timer_reset', reason: 'x', payload: {} }).ok, true);
  const snap = override.snapshot(game, 'timer_set', {});
  assert.equal(snap.remaining_ms, len * 1000); assert.equal(snap.default_s, len); assert.equal(snap.round, 'R2');
  assert.equal(snap.phase, 'ROUND_2');
  assert.equal(override.targetName(game, 'timer_set', {}), 'ROUND TIME');
});

test('CT-005/CT-006: the emergency pause freezes the one countdown, the time can be edited while paused and RESUME continues from it; every screen reads the same value', () => {
  const game = running();
  const clk = game.state.round_clock;
  const len = clk.duration_s;
  game.tick(10000);
  assert.equal(Math.round(clk.remaining_s), len - 10);
  game.pause();
  game.tick(30000);
  assert.equal(Math.round(clk.remaining_s), len - 10, 'the countdown ran while the session was paused');
  assert.equal(clk.running, true, 'the session pause changed the clock\'s own flag');
  game.clock('set', 400, 'round', { reason: 'edited while paused' });
  game.tick(30000);
  assert.equal(clk.remaining_s, 400);
  game.resume();
  game.tick(10000);
  assert.equal(Math.round(clk.remaining_s), 390, 'RESUME did not continue from the edited value');
  const shown = [forControl(game).round_clock.remaining_s, forSector(game, 'POW').round_clock.remaining_s, forBigscreen(game).round_clock.remaining_s];
  assert.deepEqual(shown, [390, 390, 390], `the screens disagree: ${shown}`);
  assert.equal(forSector(game, 'POW').round_clock.running, true);
  // the timer-only pause is its own thing and stays
  game.clock('pause', null, 'round');
  game.tick(10000);
  assert.equal(clk.remaining_s, 390); assert.equal(game.frozen, false);
  game.clock('resume', null, 'round');
  game.tick(10000);
  assert.equal(Math.round(clk.remaining_s), 380);
  const pr = logEvents(game, 'admin_timer_pause_resume').map((e) => e.action);
  assert.deepEqual(pr, ['start', 'session_pause', 'session_resume', 'pause', 'resume']);
  assert.ok(logEvents(game, 'admin_timer_pause_resume').every((e) => typeof e.remaining_ms === 'number' && 'round' in e && 'phase' in e));
});

test('v18 timer control: 00:00 stops nothing but the clock; NEXT PHASE still runs the round transition; a restart keeps the exact time and tray', () => {
  const game = running();
  const clk = game.state.round_clock;
  game.clock('set', 5, 'round', { reason: 'nearly over' });
  const rounds = logEvents(game, 'round').length;
  const phases = logEvents(game, 'phase').length;
  const passes = game.state.cycle.number;
  game.tick(10000);
  assert.equal(clk.remaining_s, 0);
  assert.equal(game.state.round, 'R2'); assert.equal(game.state.phase, 'ROUND_2');
  assert.equal(logEvents(game, 'round').length, rounds); assert.equal(logEvents(game, 'phase').length, phases);
  assert.equal(game.state.cycle.number, passes, '00:00 charged upkeep');
  game.tick(60000);
  assert.equal(clk.remaining_s, 0);
  game.overrideInventory('POW', { parts: 5 }, { reason: 'x' });
  const again = newGame({ runId: 'v18-clock' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.equal(again.state.round_clock.remaining_s, 0); assert.equal(again.state.sectors.POW.inventory.parts, 5);
  game.clock('set', 30, 'round', { reason: 'x' });
  const again2 = newGame({ runId: 'v18-clock-2' });
  again2.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.equal(again2.state.round_clock.remaining_s, 30, 'a restart lost the edited time');
  // NEXT PHASE moves the internal phase and charges nothing; the one thing it
  // resets is the round timer, which loads Round 3's 12:00 and waits for START.
  const upkeep = game.state.cycle.number;
  const was = game.state.round_clock.remaining_s;
  assert.equal(game.nextPhase(), true);
  assert.equal(game.state.phase, 'ROUND_3');
  assert.equal(game.state.cycle.number, upkeep, 'the phase transition charged upkeep');
  assert.equal(clk === game.state.round_clock, true, 'the phase transition replaced the clock');
  assert.ok(was >= 0);
  assert.deepEqual([game.state.round_clock.remaining_s, game.state.round_clock.status], [720, 'ready'], 'the next round did not load its own timer');
  assert.equal(logEvents(game, 'round').length, rounds + 1, 'the next round armed its own injects');
  // the console has what its popover and drawer need
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'control.js'), 'utf8');
  for (const id of ['btn-timer', 'timer-pop', 'timer-set-input', 'timer-reset', 'timer-pause']) assert.ok(html.includes(`id="${id}"`), `console lacks ${id}`);
  assert.ok(/data-timer-delta="-120"/.test(html) && /data-timer-delta="300"/.test(html));
  assert.ok(/RESOURCE CONTROL/.test(js) && /APPLY RESOURCE OVERRIDE/.test(js) && /SET EXACT VALUES/.test(js) && /'resource_override'/.test(js));
  assert.ok(!/data-ovr-inv/.test(js), 'the per-click inventory steppers are still there');
  assert.ok(!/ADVANCE ROUND/.test(html), 'a second round-advance control appeared');
  assert.equal(typeof forControl(game).round_length_s, 'number');
});

// -- council and the Continuity Order ------------------------------------------------

// -- THE COUNCIL: a discussion timer on the Overview (undercity_simple_call_council_timer_spec v1.0, 2026-09-29) --
// CALL COUNCIL starts one minute on every screen; PAUSE / RUN, −0:30, +0:30,
// RESET 01:00 and CLOSE COUNCIL drive it; 00:00 says COUNCIL TIME EXPIRED and
// triggers nothing. Brownout stays the facilitator's own control.

test('Overview initial state: CALL COUNCIL is among the live controls and the Brownout control is untouched', () => {
  const html = CONTROL_INDEX; const js = CONTROL_SCRIPT;
  const start = html.indexOf('<div class="quick-groups">');
  const quick = html.slice(start, html.indexOf('</section>', start));
  assert.ok(/id="btn-call-council"[^>]*>CALL COUNCIL</.test(quick), 'CALL COUNCIL is not among the live controls');
  assert.ok(/class="council-live hidden"/.test(quick), 'the Council panel shows before a call');
  assert.equal((quick.match(/data-quick="brownout"/g) || []).length, 1, 'the Brownout control was duplicated or removed');
  assert.ok(js.includes("case 'brownout': return pickSector('BROWNOUT — toggle a sector'") && js.includes("value: st.status === 'BROWNOUT' ? 'ACTIVE' : 'BROWNOUT'"), 'the Brownout logic changed');
  const council = js.slice(js.indexOf('THE COUNCIL, a discussion timer'), js.indexOf('function renderCouncilClock'));
  assert.ok(council.length > 100 && !/set_status|rolling_blackout|BROWNOUT|fire_fault|activate_round|action: 'end' \}/.test(council), 'the Council code touches brownout, faults or the round timer');
  const game = newGame();
  assert.equal(game.state.council.active, false);
  assert.equal(game.state.council.status, 'idle');
  assert.equal(game.state.council_clock.status, 'ready');
  assert.equal(game.state.council_clock.remaining_s, 60);
  assert.equal(forControl(game).council.active, false);
});

test('Events navigation: the Council tab is gone; FAULTS, TIMELINE and PRESSURE remain', () => {
  const html = CONTROL_INDEX;
  const nav = [...html.matchAll(/<nav class="subnav" data-for="events">([\s\S]*?)<\/nav>/g)][0][1];
  // CITY EVENTS (2026-10-06) joined the three, then AI ATTACKS (2026-12-08); the Council never came back.
  assert.deepEqual([...nav.matchAll(/data-sub="([a-z]+)"/g)].map((m) => m[1]), ['faults', 'timeline', 'pressure', 'city', 'ai']);
  assert.ok(!/id="sub-council"|nom-grid|order-pick|council-aggregate|btn-close-nominations|CONTINUITY ORDER/.test(html), 'old Council UI is still on EVENTS');
  assert.ok(!/council_nomination|continuity_order|renderOrder|orderDraft/.test(CONTROL_SCRIPT));
  assert.ok(!/id="council-stage"|id="nom-view"|id="cnl-view"|PRIVATE NOMINATION/.test(SECTOR_INDEX) && !/council_nomination|continuity_order/.test(SECTOR_SCRIPT), 'a table still votes');
  const wallScript = fs.readFileSync(path.join(__dirname, '..', 'public', 'wall', 'wall.js'), 'utf8');
  assert.ok(!/NOMINATIONS CLOSE IN/.test(wallScript) && /'COUNCIL ENDS IN'/.test(wallScript));
});

test('CALL COUNCIL: the compact panel opens and the clock starts at 01:00 by itself', () => {
  const game = running();
  const res = game.callCouncil({ by: 'facilitator' });
  assert.equal(res.ok, true);
  assert.equal(res.remaining_s, 60);
  const c = game.state.council;
  const clk = game.state.council_clock;
  assert.equal(c.active, true);
  assert.equal(c.status, 'active');
  assert.equal(c.count, 1);
  assert.equal(clk.status, 'running');
  assert.equal(clk.running, true);
  assert.equal(clk.remaining_s, 60);
  assert.equal(clk.target_end_at, game.nowMs + 60000, 'the clock does not carry the server time it reaches 00:00');
  assert.equal(game.state.mode, 'COUNCIL');
  const f = forControl(game);
  assert.equal(f.council.active, true);
  assert.equal(f.council.status, 'active');
  assert.equal(f.council_clock.remaining_s, 60);
  assert.equal(f.council_clock.running, true);
  assert.equal(f.council_clock.target_end_at, clk.target_end_at);
  assert.equal(forSector(game, 'POW').council_clock.target_end_at, clk.target_end_at, 'a table counts from another end');
  game.tick(15000);
  assert.equal(Math.round(game.councilRemaining()), 45);
  assert.equal(forBigscreen(game).council_clock.remaining_s, 45);
  assert.ok(/CALL COUNCIL/.test(CONTROL_INDEX) && /COUNCIL IN SESSION/.test(CONTROL_INDEX) && /RESET 01:00/.test(CONTROL_INDEX) && /CLOSE COUNCIL/.test(CONTROL_INDEX));
  assert.ok(/type: 'call_council'/.test(CONTROL_SCRIPT));
});


test('−0:30 at 00:45 gives 00:15', () => {
  const game = running();
  game.callCouncil();
  game.tick(15000);
  const res = game.clock('add', -30, 'council');
  assert.equal(res.ok, true);
  assert.equal(Math.round(res.before_s), 45);
  assert.equal(Math.round(res.remaining_s), 15);
  assert.equal(game.state.council_clock.status, 'running');
  game.tick(1000);
  assert.equal(Math.round(game.councilRemaining()), 14);
});

test('−0:30 at 00:15 gives 00:00, never negative, and the clock stops', () => {
  const game = running();
  game.callCouncil();
  game.tick(45000);
  assert.equal(Math.round(game.councilRemaining()), 15);
  const res = game.clock('add', -30, 'council');
  assert.equal(res.remaining_s, 0);
  assert.equal(res.status, 'expired');
  assert.equal(game.state.council.status, 'expired');
  assert.equal(game.state.council.active, true, 'the panel closed by itself');
  game.tick(5000);
  assert.equal(game.councilRemaining(), 0);
  assert.equal(game.clock('add', -30, 'council').remaining_s, 0);
  assert.equal(logEvents(game, 'council_expired').length, 1);
});


test('+0:30 at 00:20 gives 00:50 without restarting', () => {
  const game = running();
  game.callCouncil();
  game.tick(40000);
  const started = game.state.council.started_at;
  const res = game.clock('add', 30, 'council');
  assert.equal(Math.round(res.before_s), 20);
  assert.equal(Math.round(res.remaining_s), 50);
  assert.equal(res.status, 'running');
  assert.equal(game.state.council.started_at, started);
  assert.equal(game.state.council.count, 1);
  assert.equal(logEvents(game, 'council_called').length, 1, 'a second sitting was called');
  game.tick(1000);
  assert.equal(Math.round(game.councilRemaining()), 49);
});


test('PAUSE at 00:42 holds exactly 00:42 until RUN', () => {
  const game = running();
  game.callCouncil();
  game.tick(18000);
  const res = game.clock('pause', null, 'council');
  assert.equal(Math.round(res.remaining_s), 42);
  assert.equal(res.status, 'paused');
  assert.equal(game.state.council.status, 'paused');
  assert.equal(game.state.council_clock.target_end_at, null);
  game.tick(30000);
  assert.equal(Math.round(game.councilRemaining()), 42);
  assert.equal(forControl(game).council_clock.remaining_s, 42);
  assert.equal(forControl(game).council_clock.running, false);
  assert.equal(game.clock('pause', null, 'council').already, true);
  const run = game.clock('start', null, 'council');
  assert.equal(run.status, 'running');
  assert.equal(game.state.council.status, 'active');
  game.tick(2000);
  assert.equal(Math.round(game.councilRemaining()), 40);
  // the emergency pause holds it too, and resume continues from the exact time
  game.pause();
  game.tick(10000);
  assert.equal(Math.round(game.councilRemaining()), 40);
  game.resume();
  game.tick(1000);
  assert.equal(Math.round(game.councilRemaining()), 39);
});


test('RESET returns the clock to exactly 01:00', () => {
  const game = running();
  game.callCouncil();
  game.tick(37000);
  const res = game.clock('reset', null, 'council');
  assert.equal(res.remaining_s, 60);
  assert.equal(res.status, 'running');
  assert.equal(game.state.council_clock.target_end_at, game.nowMs + 60000);
  game.clock('pause', null, 'council');
  game.clock('add', -30, 'council');
  assert.equal(game.clock('reset', null, 'council').remaining_s, 60, 'a held clock does not reset to the minute');
  assert.equal(game.state.council_clock.status, 'paused');
  assert.equal(game.state.council.count, 1);
});


test('the clock reaches zero: it stops at 00:00, says COUNCIL TIME EXPIRED, and triggers nothing', () => {
  const game = running();
  game.callCouncil();
  const faults = SECTORS.reduce((n, k) => n + game.state.sectors[k].faults.length, 0);
  game.tick(61000);
  const clk = game.state.council_clock;
  assert.equal(clk.remaining_s, 0);
  assert.equal(clk.status, 'expired');
  assert.equal(clk.running, false);
  assert.equal(game.state.council.status, 'expired');
  assert.equal(game.state.council.active, true, 'the panel closed by itself');
  assert.ok(game.state.council.expired_at);
  assert.equal(logEvents(game, 'council_expired').length, 1);
  assert.ok(forControl(game).ticker.some((e) => e.text === 'COUNCIL TIME EXPIRED'));
  game.tick(30000);
  assert.equal(game.councilRemaining(), 0, 'the clock went negative or restarted');
  assert.equal(logEvents(game, 'council_expired').length, 1, 'expiry fired twice');
  // nothing else moved
  assert.equal(game.state.blackout.active, false);
  assert.ok(SECTORS.every((k) => game.state.sectors[k].status === 'ACTIVE'), 'a brownout was triggered');
  assert.equal(SECTORS.reduce((n, k) => n + game.state.sectors[k].faults.length, 0), faults, 'a fault was triggered');
  assert.equal(forControl(game).council.status, 'expired');
  assert.equal(forSector(game, 'POW').council.expired, true);
  assert.ok(/COUNCIL TIME EXPIRED/.test(CONTROL_SCRIPT) && /COUNCIL TIME EXPIRED/.test(SECTOR_SCRIPT));
  // Extended before 00:00 or not at all: a closed sitting refuses more time by
  // either button, and a second sitting is CLOSE COUNCIL then CALL COUNCIL.
  assert.deepEqual(
    [game.clock('add', 30, 'council'), game.clock('reset', null, 'council')].map((r) => [r.ok, r.reason]),
    [[false, 'council_expired'], [false, 'council_expired']], 'a closed sitting took more time');
  assert.equal(game.state.council.status, 'expired');
  assert.equal(game.councilRemaining(), 0);
  assert.equal(game.state.council.count, 1);
  game.endCouncil('facilitator');
  game.callCouncil();
  assert.equal(game.state.council.count, 2, 'a fresh sitting is a second sitting, not a longer first one');
  assert.equal(game.state.council_clock.status, 'running');
  assert.equal(Math.round(game.councilRemaining()), 60, 'the new sitting is a full minute');
});


test('Brownout after Council expiry: the existing Brownout control is available and unchanged', () => {
  const game = running();
  game.callCouncil();
  game.tick(61000);
  assert.equal(game.state.council.status, 'expired');
  assert.equal(game.setStatus('COM', 'BROWNOUT', { by: 'facilitator' }), true);
  assert.equal(game.state.sectors.COM.status, 'BROWNOUT');
  assert.equal(game.state.council.status, 'expired', 'the brownout touched the Council');
  assert.equal(game.state.council.active, true);
  game.setStatus('COM', 'ACTIVE');
  assert.equal(game.state.sectors.COM.status, 'ACTIVE');
  assert.ok(CONTROL_SCRIPT.includes("case 'brownout': return pickSector('BROWNOUT — toggle a sector'"), 'the Brownout quick action changed');
});


test('CALL COUNCIL while one sits: no second sitting, no second clock', () => {
  const game = running();
  game.callCouncil();
  game.tick(10000);
  const end = game.state.council_clock.target_end_at;
  const res = game.callCouncil();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'council_already_active');
  assert.equal(Math.round(res.remaining_s), 50);
  assert.equal(game.state.council.count, 1);
  assert.equal(game.state.council_clock.target_end_at, end, 'the clock was restarted');
  assert.equal(logEvents(game, 'council_called').length, 1);
  game.setMode('COUNCIL');
  assert.equal(game.state.council.count, 1, 'the mode switch restarted the sitting');
  assert.equal(game.state.council_clock.target_end_at, end);
  assert.ok(/if \(state && state\.council && state\.council\.active\) return;/.test(CONTROL_SCRIPT), 'the button sends a second call');
});


test('refresh, reconnect or restart while the Council runs: it remains active with the exact remaining time', () => {
  const game = running();
  game.callCouncil();
  game.tick(23000);
  const end = game.state.council_clock.target_end_at;
  // a refresh or a reconnect is a new projection of the same state
  for (let i = 0; i < 3; i += 1) {
    const f = forControl(game);
    assert.equal(f.council.active, true);
    assert.equal(f.council_clock.remaining_s, 37);
    assert.equal(f.council_clock.target_end_at, end);
  }
  assert.equal(game.state.council.count, 1);
  // a restart from snapshot
  const again = newGame({ runId: 'council-restore' });
  again.restore(JSON.parse(JSON.stringify(game.serialise())));
  again.syncNow(game.nowMs);
  assert.equal(again.state.council.active, true);
  assert.equal(again.state.council.status, 'active');
  assert.equal(again.state.council_clock.target_end_at, end);
  assert.equal(Math.round(again.councilRemaining()), 37);
  assert.equal(again.callCouncil().reason, 'council_already_active');
  again.tick(37000);
  assert.equal(again.state.council.status, 'expired');
  // a snapshot from before the timer (a plain running clock) comes back with the timer's shape
  const old = JSON.parse(JSON.stringify(game.serialise()));
  old.state.council = { active: true, started_at: old.state.council.started_at, ended_at: null, order: null, order_at: null, no_order: false, count: 1 };
  old.state.council_clock = { running: true, remaining_s: 37 };
  const legacy = newGame({ runId: 'council-legacy' });
  legacy.restore(old);
  assert.equal(legacy.state.council.status, 'active');
  assert.equal(legacy.state.council_clock.status, 'running');
  assert.equal(Math.round(legacy.councilRemaining()), 37);
});


test('CLOSE COUNCIL: the panel closes and the next call starts fresh at 01:00', () => {
  const game = running();
  game.callCouncil();
  game.tick(30000);
  game.clock('add', 30, 'council');
  assert.equal(game.endCouncil('facilitator'), true);
  const c = game.state.council;
  const clk = game.state.council_clock;
  assert.equal(c.active, false);
  assert.equal(c.status, 'idle');
  assert.equal(game.state.mode, 'PLAY');
  assert.equal(clk.status, 'ready');
  assert.equal(clk.remaining_s, 60);
  assert.equal(clk.running, false);
  assert.equal(clk.target_end_at, null);
  assert.equal(forSector(game, 'POW').council.active, false);
  assert.equal(game.endCouncil(), false);
  assert.equal(game.clock('add', 30, 'council').reason, 'council_not_active');
  const again = game.callCouncil();
  assert.equal(again.ok, true);
  assert.equal(again.count, 2);
  assert.equal(game.state.council_clock.remaining_s, 60);
  assert.equal(game.state.council_clock.status, 'running');
  assert.equal(logEvents(game, 'council_ended').length, 1);
});


test('a blackout never lifts a brownout the facilitator imposed by hand', () => {
  const game = running();
  game.setStatus('COM', 'BROWNOUT', { by: 'facilitator' });
  game.setStatus('AGR', 'BROWNOUT', { by: 'facilitator' });
  game.startRollingBlackout();
  for (let i = 0; i < 4; i += 1) game.tick(game.cfg.rolling_blackout.interval_s * 1000 + 1000);
  game.endRollingBlackout();
  assert.equal(game.state.sectors.COM.status, 'BROWNOUT');
  assert.equal(game.state.sectors.AGR.status, 'BROWNOUT');
  assert.equal(game.state.sectors.POW.status, 'ACTIVE');
});


// -- events -----------------------------------------------------------------------------

test('events apply their configured consequences and respect visibility', () => {
  const game = running();
  const res = game.fireEvent('tunnel_collapse');
  assert.equal(res.ok, true);
  assert.equal(game.state.sectors.TRN.integrity, 85);
  assert.equal(game.trnCapacity(), game.cfg.trn_approval_limit - 1);
  assert.equal(game.state.alert.title, 'TUNNEL COLLAPSE');
  assert.ok(forBigscreen(game).feed.some((e) => e.text === 'TUNNEL COLLAPSE'), 'CITY_WIDE reaches the wall');

  game.fireEvent('false_sensor_reading');
  assert.equal(game.state.intel.find((i) => i.key === 'tunnel_4_sensor').value, 'UNRELIABLE');
  const com = forSector(game, 'COM');
  assert.equal(com.intel.items.find((i) => i.key === 'tunnel_4_sensor').value, 'UNRELIABLE');
  assert.equal(forSector(game, 'POW').intel, undefined, 'COMMS_ONLY: others never see it');
  assert.ok(!forBigscreen(game).feed.some((e) => /FALSE SENSOR/i.test(e.text)), 'nor does the wall');

  assert.equal(game.fireEvent('supply_delay').reason, 'target_required');
  game.fireEvent('supply_delay', { target: 'AGR' });
  assert.equal(forSector(game, 'AGR').announcements[0].sector, 'AGR');
  assert.equal(forSector(game, 'POW').announcements.length, 0, 'TARGET_SECTOR: only the target hears it');
  assert.equal(game.fireEvent('nope').reason, 'unknown_event');
});

test('a follow-up event fires after its delay; the biological breach is containment, not combat', () => {
  const game = running();
  const med = game.state.sectors.MED.integrity;
  game.fireEvent('biological_breach');
  assert.equal(game.state.sectors.MED.integrity, med - 10);
  assert.equal(game.state.sectors.TRN.workforce.injured, 1);
  assert.equal(game.state.scheduled.length, 1);
  const injuredBefore = SECTORS.reduce((a, c) => a + game.state.sectors[c].workforce.injured, 0);
  game.tick(121000);
  assert.equal(game.state.scheduled.length, 0);
  const injuredAfter = SECTORS.reduce((a, c) => a + game.state.sectors[c].workforce.injured, 0);
  assert.equal(injuredAfter, injuredBefore + 2, 'medical_emergency injured two more');
  assert.equal(logEvents(game, 'event_fired').length, 2);
});

test('a fault preset fires its immediate items at the press, and its delayed items never fire on the clock', () => {
  const game = running();
  // MANUAL FAULTS (2026-10-04): a preset is the facilitator's own press, so
  // what it fires NOW is theirs. What it would fire LATER is a clock firing a
  // fault, which nothing may do any more: dropped and logged, never queued.
  game.scenario.fault_presets = [{ id: 'r2_wave_a', name: 'TEST WAVE', items: [
    { fault_code: 'F-201', sector: 'POW', delay_s: 0 }, { fault_code: 'F-203', sector: 'WTR', delay_s: 90 }, { fault_code: 'F-205', sector: 'MED', delay_s: 180 },
  ] }];
  const res = game.firePreset('r2_wave_a');
  assert.equal(res.ok, true);
  assert.ok(game.findFault('POW', 'F-201'));
  assert.equal(game.findFault('POW', 'F-201').triggered_by, 'preset:r2_wave_a');
  assert.equal(game.state.scheduled.length, 0, 'a delayed fault was queued');
  assert.equal(logEvents(game, 'fault_auto_trigger_dropped').length, 2);
  game.tick(200000);
  assert.equal(game.findFault('WTR', 'F-203'), null, 'a delayed fault fired on the clock');
  assert.equal(game.findFault('MED', 'F-205'), null, 'a delayed fault fired on the clock');
  // A delayed EVENT still runs on the clock: only faults are the facilitator's alone.
  game.schedule({ kind: 'event', event_id: 'medical_emergency', target: 'POW', delay_s: 5, source: 'test' });
  assert.equal(game.state.scheduled.length, 1);
  game.tick(6000);
  assert.equal(game.state.scheduled.length, 0, 'a scheduled event did not run');
});

test('COM goes blind under a comms blackout, and the wall degrades when COM is dark', () => {
  const game = running();
  game.fireFault('F-205', 'MED');
  assert.ok(forSector(game, 'COM').sectors.MED.faults, 'normally COM sees the fault');
  game.fireEvent('communication_blackout');
  const blind = forSector(game, 'COM');
  assert.equal(blind.full_telemetry, false);
  assert.equal(blind.sectors.MED.faults, undefined);
  assert.ok(blind.intel.items.every((i) => i.value === 'UNKNOWN'));
  game.tick(241000);
  assert.equal(forSector(game, 'COM').full_telemetry, true);
  game.setStatus('COM', 'BROWNOUT');
  const brown = forSector(game, 'COM');
  assert.equal(brown.intel.items.find((i) => i.key === 'water_pressure').value, 'UNKNOWN');
  assert.notEqual(brown.intel.items.find((i) => i.key === 'medical_load').value, 'UNKNOWN', 'per-item flag');
});


// -- P0 · worker commitment ---------------------------------------------------------------
// Workers are counts, so "busy" has to be modelled explicitly: a commitment is
// a named claim on part of the active pool, and availableWorkers() is the one
// place anything asks who is free.

test('a commitment takes workers out of the available pool without making them injured', () => {
  const game = newGame();
  const pow = game.state.sectors.POW;
  const before = game.availableWorkers(pow);
  assert.equal(before, 5, 'the standard scenario no longer starts POW with five');

  const c = game.commitWorkers('POW', 'GENERATOR_UPGRADE', 3);
  assert.equal(c.ok, true);
  assert.equal(game.availableWorkers(pow), before - 3, 'the pool did not shrink');
  assert.equal(game.committedWorkers(pow), 3);
  assert.equal(pow.workforce.active, 5, 'a committed worker was counted as gone');
  assert.equal(pow.workforce.injured, 0, 'a committed worker was counted as injured');

  assert.equal(game.releaseWorkers('POW', 'GENERATOR_UPGRADE'), 3);
  assert.equal(game.availableWorkers(pow), before, 'the workers never came back');
  assert.equal(game.committedWorkers(pow), 0);
});

test('a commitment cannot overdraw the pool, and two purposes stack', () => {
  const game = newGame();
  const pow = game.state.sectors.POW;
  assert.equal(game.commitWorkers('POW', 'GENERATOR_UPGRADE', 99).ok, false);
  assert.equal(game.committedWorkers(pow), 0, 'a refused commitment took workers anyway');

  assert.equal(game.commitWorkers('POW', 'GENERATOR_UPGRADE', 3).ok, true);
  assert.equal(game.commitWorkers('POW', 'EMERGENCY_RESTART', 2).ok, true);
  assert.equal(game.availableWorkers(pow), 0);
  const over = game.commitWorkers('POW', 'OTHER', 1);
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'insufficient_crew');
  assert.equal(over.available, 0);
  // releasing one purpose does not release the other
  game.releaseWorkers('POW', 'GENERATOR_UPGRADE');
  assert.equal(game.committedWorkers(pow), 2);
});

// WRK-01
test('WRK-01 a repair sees only the workers a commitment has left, and says why', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const def = loadContent().faults.faults.find((f) => f.sector === 'POW' && f.crew_required >= 2);
  assert.ok(def, 'no POW fault needs a crew');
  assert.equal(game.fireFault(def.code, 'POW').ok, true);

  const pow = game.state.sectors.POW;
  const spare = game.availableWorkers(pow) - def.crew_required + 1;
  assert.equal(game.commitWorkers('POW', 'GENERATOR_UPGRADE', spare).ok, true);
  assert.ok(game.availableWorkers(pow) < def.crew_required, 'the commitment left enough crew to repair');

  const res = submitCode(game, {
    sector: 'POW', fault_code: def.code, code: def.valid_codes[0], workers_assigned: def.crew_required,
  });
  assert.equal(res.accepted, false, 'the repair used workers that were committed elsewhere');
  assert.equal(res.reason, 'invalid_workers');
  // the console explains the shortfall from its own frame, which now counts the claim
  assert.equal(forSector(game, 'POW').sectors.POW.workforce.available, game.availableWorkers(pow));

  // released, the same repair goes through
  game.releaseWorkers('POW', 'GENERATOR_UPGRADE');
  const ok = submitCode(game, {
    sector: 'POW', fault_code: def.code, code: def.valid_codes[0], workers_assigned: def.crew_required,
  });
  assert.equal(ok.accepted, true, `the repair still fails once the crew is free: ${ok.reason}`);
});

test('injuries eat into a commitment rather than leaving a claim on workers who are gone', () => {
  const game = newGame();
  const pow = game.state.sectors.POW;
  assert.equal(game.commitWorkers('POW', 'GENERATOR_UPGRADE', 3).ok, true);
  assert.equal(game.availableWorkers(pow), 2);

  // four injured: two come out of the free pair, two must come off the claim
  game.injure('POW', 4);
  assert.equal(pow.workforce.active, 1);
  assert.equal(pow.workforce.injured, 4);
  assert.equal(game.committedWorkers(pow), 1, 'the claim outlived the workers holding it');
  assert.equal(game.availableWorkers(pow), 0);
  assert.ok(game.committedWorkers(pow) <= pow.workforce.active, 'more workers are committed than exist');
});

test('a commitment survives a snapshot, and an older snapshot restores without one', () => {
  const game = newGame();
  assert.equal(game.commitWorkers('POW', 'GENERATOR_UPGRADE', 2).ok, true);
  const snap = JSON.parse(JSON.stringify(game.serialise()));

  const back = newGame();
  back.restore(snap);
  assert.equal(back.committedWorkers(back.state.sectors.POW), 2, 'the commitment did not survive');
  assert.equal(back.availableWorkers(back.state.sectors.POW), 3);

  // a snapshot from before this feature has no committed map at all
  for (const s of Object.values(snap.state.sectors)) delete s.workforce.committed;
  const old = newGame();
  old.restore(snap);
  assert.deepEqual(old.state.sectors.POW.workforce.committed, {}, 'an old snapshot did not get a committed map');
  assert.equal(old.availableWorkers(old.state.sectors.POW), 5);
});

test('RESET on the same scenario reads it from the library again: a snapshot pinned to an older start keeps only the facilitator\'s own edits', () => {
  const game = newGame();
  // an old run: its snapshot carries the scenario as it was resolved then — eight workers a sector
  for (const s of Object.values(game.scenario.sectors)) s.start_workforce = 8;
  game.patchSectorConfig('WTR', { start_workforce: 6 });     // a live SETTINGS edit, meant to apply on the next reset
  game.reset('old-run');
  assert.deepEqual([game.state.sectors.POW.workforce.active, game.state.sectors.WTR.workforce.active], [8, 6]);
  const snap = JSON.parse(JSON.stringify(game.serialise()));

  // a new build restores it, and the facilitator presses RESET SESSION keeping the scenario
  const back = newGame();
  back.restore(snap);
  assert.equal(back.scenario.sectors.POW.start_workforce, 8, 'the snapshot pins the old start');
  const library = new ScenarioLibrary({ rounds, content: loadContent() });
  back.reset('new-run', { scenario: back.refreshedScenario(library.resolve('haven9-standard')), keepSectorPatches: true });
  for (const s of ['POW', 'MED', 'TRN', 'AGR', 'COM']) assert.equal(back.state.sectors[s].workforce.active, 5, `${s} kept the pinned start`);
  assert.equal(back.state.sectors.WTR.workforce.active, 6, 'the facilitator\'s own edit was lost');
  assert.equal(back.cfg.council_clock_s, game.cfg.council_clock_s, 'the live settings were replaced');

  // a second reset on the same scenario keeps that edit too; switching scenario drops it
  back.reset('third', { scenario: back.refreshedScenario(library.resolve('haven9-standard')), keepSectorPatches: true });
  assert.equal(back.state.sectors.WTR.workforce.active, 6);
  back.reset('fourth', { scenario: library.resolve('haven9-standard') });
  assert.equal(back.state.sectors.WTR.workforce.active, 5, 'a switch of scenario carried an edit across');
  assert.deepEqual(back.state.sector_config_patches, {});
});

test('the facilitator and the sector both see what is committed', () => {
  const game = newGame();
  game.commitWorkers('POW', 'GENERATOR_UPGRADE', 3);
  const ctl = forControl(game).sectors.POW.workforce;
  assert.equal(ctl.committed_total, 3);
  assert.deepEqual(ctl.committed, { GENERATOR_UPGRADE: 3 });
  assert.equal(ctl.available, 2);
  const own = forSector(game, 'POW').sectors.POW.workforce;
  assert.equal(own.committed_total, 3);
  assert.equal(own.available, 2);
});


// -- P0 · generator levels and upgrades ---------------------------------------------------
// The level sets the BASE output; brownout, core scaling and effects still
// apply on top. Upgrading is optional — Level 2 is the production the scenario
// always had — and it cannot fail, skip a level or start half-supplied.

function atRound1() {
  const game = newGame();
  game.setPhase('ROUND_1');
  return game;
}
const prodOf = (game, code) => economy.productionFor(game, game.state.sectors[code]);

test('a generator starts at the level the scenario always produced, and the level drives the base', () => {
  const game = atRound1();
  const v = game.generatorView('POW');
  assert.equal(v.level, 2);
  assert.equal(v.level_name, 'STANDARD');
  assert.equal(v.output_now, 3, 'Level 2 is no longer the old production baseline');
  assert.deepEqual(prodOf(game, 'POW'), { power: 3 });

  game.generatorFor('POW').level = 4;
  assert.deepEqual(prodOf(game, 'POW'), { power: 5 }, 'the level does not drive production');

  // every existing modifier still applies on top of the level
  game.setStatus('POW', 'BROWNOUT', { by: 'test' });
  assert.deepEqual(prodOf(game, 'POW'), { power: 1 }, 'brownout stopped applying to a levelled generator');
  game.setStatus('POW', null, { by: 'test' });

  // a sector with no generator is untouched
  assert.equal(game.generatorFor('MED'), null);
  assert.equal(game.generatorView('TRN'), null);
});

// UPG-01
test('UPG-01 an upgrade spends its Parts now, holds its crew, and lands at the end of the round', () => {
  const game = atRound1();
  const pow = game.state.sectors.POW;
  pow.inventory.parts = 1;
  const workersBefore = game.availableWorkers(pow);

  const r = game.startGeneratorUpgrade('POW', { by: 'POW' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(pow.inventory.parts, 0, 'the Part was not spent');
  assert.equal(game.availableWorkers(pow), workersBefore - 1, 'the worker was not held');
  assert.equal(game.generatorFor('POW').level, 2, 'the level rose before the round ended');
  assert.deepEqual(prodOf(game, 'POW'), { power: 3 }, 'this round produced at the new level');
  assert.equal(r.pending.to_level, 3);

  game.cycleControl('process');
  assert.equal(game.generatorFor('POW').level, 2, 'the economy pass landed the upgrade');
  game.setPhase('ROUND_2');
  assert.equal(game.generatorFor('POW').level, 3, 'the upgrade did not land with the new round');
  assert.equal(game.availableWorkers(pow), workersBefore, 'the crew never came back');
  assert.equal(game.committedWorkers(pow), 0);
  assert.deepEqual(prodOf(game, 'POW'), { power: 4 }, 'the next round does not produce more');
  assert.equal(game.generatorView('POW').used_this_round, false, 'the new round did not reset the slot');
});

// UPG-02
test('UPG-02 an upgrade with Parts but no spare crew is refused and costs nothing', () => {
  const game = atRound1();
  const wtr = game.state.sectors.WTR;
  game.generatorFor('WTR').level = 3;
  wtr.inventory.parts = 2;
  // leave exactly one worker free; L3→L4 needs two
  game.commitWorkers('WTR', 'OTHER', game.availableWorkers(wtr) - 1);

  const r = game.startGeneratorUpgrade('WTR', { by: 'WTR' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient_crew');
  assert.equal(wtr.inventory.parts, 2, 'a refused upgrade spent Parts');
  assert.equal(game.generatorFor('WTR').pending, null);
  assert.equal(game.generatorFor('WTR').level, 3);
  assert.ok(game.generatorView('WTR').blockers.includes('insufficient_crew'));
});

// UPG-03
test('UPG-03 one upgrade per generator per round', () => {
  const game = atRound1();
  game.state.sectors.POW.inventory.parts = 5;
  assert.equal(game.startGeneratorUpgrade('POW').ok, true);
  const second = game.startGeneratorUpgrade('POW');
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'upgrade_pending');

  // even once the first has landed, the slot is spent for that round
  game.completeGeneratorUpgrades();
  const third = game.startGeneratorUpgrade('POW');
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'used_this_round');
});

// UPG-04
test('UPG-04 cancelling returns the crew at once and all but one Part', () => {
  const game = atRound1();
  const pow = game.state.sectors.POW;
  game.generatorFor('POW').level = 3;
  pow.inventory.parts = 2;
  const workersBefore = game.availableWorkers(pow);

  assert.equal(game.startGeneratorUpgrade('POW').ok, true);
  assert.equal(pow.inventory.parts, 0);
  assert.equal(game.availableWorkers(pow), workersBefore - 2);

  const c = game.cancelGeneratorUpgrade('POW', { by: 'POW' });
  assert.equal(c.ok, true);
  assert.equal(c.workers_released, 2);
  assert.equal(c.parts_refunded, 1);
  assert.equal(c.parts_lost, 1);
  assert.equal(pow.inventory.parts, 1, 'the refund did not arrive');
  assert.equal(game.availableWorkers(pow), workersBefore, 'the crew did not come back');
  assert.equal(game.generatorFor('POW').level, 3, 'cancelling still moved the level');
  assert.equal(game.generatorFor('POW').pending, null);
  // a team that changes its mind early does not also lose the round
  assert.equal(game.generatorView('POW').used_this_round, false);
});

// UPG-05
test('UPG-05 Level 5 needs the other sector to confirm support, and says which', () => {
  const game = atRound1();
  const pow = game.state.sectors.POW;
  game.generatorFor('POW').level = 4;
  pow.inventory.parts = 2;

  const v = game.generatorView('POW');
  assert.equal(v.next_level, 5);
  assert.equal(v.support_from, 'WTR');
  assert.equal(v.support_label, 'COOLING CALIBRATION SUPPORT');
  assert.equal(v.support_confirmed, false);
  assert.equal(v.can_start, false);

  const refused = game.startGeneratorUpgrade('POW');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'missing_support');
  assert.equal(pow.inventory.parts, 2, 'a refused upgrade spent Parts');

  assert.equal(game.confirmGeneratorSupport('POW', { by: 'WTR' }).ok, true);
  assert.equal(game.generatorView('POW').support_confirmed, true);
  const ok = game.startGeneratorUpgrade('POW');
  assert.equal(ok.ok, true, ok.reason);
  // the authorisation is spent on that upgrade, not reusable
  assert.equal(game.generatorFor('POW').confirmation, null);

  nextRound(game);
  assert.equal(game.generatorFor('POW').level, 5);
  assert.deepEqual(prodOf(game, 'POW'), { power: 6 });
  // and there is nothing above it
  assert.ok(game.generatorView('POW').blockers.includes('at_maximum'));
});

// UPG-06
test('UPG-06 a named event knocks a generator down one level, never below the floor', () => {
  const game = atRound1();
  game.generatorFor('POW').level = 4;

  const d = game.damageGeneratorLevel('POW', { reason: 'F-210 cascade', by: 'facilitator' });
  assert.equal(d.ok, true);
  assert.equal(d.from_level, 4);
  assert.equal(d.to_level, 3);
  assert.deepEqual(prodOf(game, 'POW'), { power: 4 });

  // one level per event, and a floor that holds
  game.generatorFor('POW').level = 1;
  const floored = game.damageGeneratorLevel('POW', { reason: 'again' });
  assert.equal(floored.ok, false);
  assert.equal(floored.reason, 'at_minimum');
  assert.equal(game.generatorFor('POW').level, 1);
  assert.deepEqual(prodOf(game, 'POW'), { power: 2 }, 'the emergency floor does not produce');

  const kinds = logEvents(game).map((e) => e.ev);
  assert.ok(kinds.includes('generator_level_damaged'), 'the damage was not logged');
});

test('upgrades are closed before the round the scenario opens them in, and a dark sector cannot start one', () => {
  const game = newGame();               // R0
  assert.equal(game.generatorUpgradesOpen(), false);
  assert.ok(game.generatorView('POW').blockers.includes('not_open_yet'));
  assert.equal(game.startGeneratorUpgrade('POW').reason, 'not_open_yet');

  const live = atRound1();
  live.setIntegrity('POW', 0);
  assert.equal(live.state.sectors.POW.status, 'DARK');
  assert.ok(live.generatorView('POW').blockers.includes('sector_dark'));
  assert.equal(live.startGeneratorUpgrade('POW').reason, 'sector_dark');
});

test('a pending upgrade and its level survive a snapshot', () => {
  const game = atRound1();
  game.state.sectors.POW.inventory.parts = 3;
  assert.equal(game.startGeneratorUpgrade('POW').ok, true);
  const snap = JSON.parse(JSON.stringify(game.serialise()));

  const back = newGame();
  back.restore(snap);
  assert.equal(back.generatorFor('POW').pending.to_level, 3);
  assert.equal(back.committedWorkers(back.state.sectors.POW), 1, 'the held crew did not survive');
  nextRound(back);
  assert.equal(back.generatorFor('POW').level, 3, 'a restored upgrade never landed');
});

test('the facilitator and the sector both see the generator, and the log carries the decision', () => {
  const game = atRound1();
  game.state.sectors.POW.inventory.parts = 2;
  game.startGeneratorUpgrade('POW', { by: 'POW' });

  const own = forSector(game, 'POW').sectors.POW.generator;
  assert.equal(own.level, 2);
  assert.equal(own.pending.to_level, 3);
  assert.equal(own.completes, 'END OF CURRENT ROUND');
  assert.equal(own.workers_after, game.availableWorkers(game.state.sectors.POW));

  const started = logEvents(game).find((e) => e.ev === 'generator_upgrade_started');
  assert.ok(started, 'the start was not logged');
  assert.equal(started.sector, 'POW');
  assert.equal(started.parts_spent, 1);
  assert.equal(started.workers_committed, 1);

  nextRound(game);
  const done = logEvents(game).find((e) => e.ev === 'generator_upgrade_completed');
  assert.ok(done && done.to_level === 3, 'the completion was not logged');
});


// -- P0 · emergency shutdown and the way back on ------------------------------------------

// DARK-01
test('DARK-01 a sector at zero health is shut down, not eliminated: it can buy its way back', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const pow = game.state.sectors.POW;
  pow.inventory.parts = 2; pow.inventory.power = 1; pow.inventory.water = 1;

  game.setIntegrity('POW', 0);
  assert.equal(pow.status, 'DARK');

  // the requirements are on the table before anything is spent
  const view = forSector(game, 'POW').sectors.POW.emergency_restart;
  assert.ok(view, 'a shut-down sector is offered nothing');
  assert.deepEqual(view.cost, { parts: 2, power: 1, water: 1 });
  assert.equal(view.workers_required, 2);
  assert.equal(view.health_after, 20);
  assert.equal(view.can_start, true);

  const r = game.emergencyRestart('POW', { by: 'POW' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(pow.integrity, 20);
  assert.equal(pow.status, 'CRITICAL', 'the restart did not lift the sector out of DARK');
  assert.equal(pow.inventory.parts, 0);
  assert.equal(pow.inventory.power, 0);
  assert.equal(game.committedWorkers(pow), 2, 'the restart crew is not held');

  // and the thing DARK took away — repairing its own faults — is back
  const def = loadContent().faults.faults.find((f) => f.sector === 'POW');
  assert.equal(game.fireFault(def.code, 'POW').ok, true);
  const res = submitCode(game, {
    sector: 'POW', fault_code: def.code, code: def.valid_codes[0], workers_assigned: def.crew_required,
  });
  assert.notEqual(res.reason, 'sector_dark', 'a restarted sector still cannot repair');

  // the crew comes back with everyone else's, when the next round begins
  game.cycleControl('process');
  assert.equal(game.committedWorkers(pow), 2, 'the economy pass released the crew');
  nextRound(game);
  assert.equal(game.committedWorkers(pow), 0, 'the restart crew never came back');
});

test('a restart it cannot afford is refused, and says what is short', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const wtr = game.state.sectors.WTR;
  wtr.inventory.parts = 0; wtr.inventory.power = 1; wtr.inventory.water = 1;
  game.setIntegrity('WTR', 0);

  const view = game.emergencyRestartView('WTR');
  assert.equal(view.can_start, false);
  assert.deepEqual(view.short, { parts: 2 });
  const r = game.emergencyRestart('WTR', { by: 'WTR' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient_stock');
  assert.equal(wtr.integrity, 0, 'a refused restart moved the health anyway');
  assert.equal(game.committedWorkers(wtr), 0, 'a refused restart held workers');

  // a healthy sector is not offered one
  assert.equal(game.emergencyRestartView('POW'), null);
  assert.equal(game.emergencyRestart('POW').reason, 'not_shut_down');
});

// -- P0 · the facilitator's pressure regulator --------------------------------------------

// FAC-01
test('FAC-01 a granted TRN slot lasts the round it was granted in, and is logged', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  assert.equal(game.trnCapacity(), 3);

  const r = game.pressureRelief('trn_capacity', { delta: 1 }, { by: 'facilitator', reason: 'two tables stuck behind TRN' });
  assert.equal(r.ok, true);
  assert.equal(game.trnCapacity(), 4, 'the granted slot did not arrive');

  const ev = logEvents(game).find((e) => e.ev === 'facilitator_pressure_relief');
  assert.ok(ev, 'the intervention was not logged');
  assert.equal(ev.kind, 'trn_capacity');
  assert.equal(ev.reason, 'two tables stuck behind TRN');
  assert.equal(ev.round, 'R2');

  // it is for that round only
  nextRound(game);
  assert.equal(game.trnCapacity(), 3, 'the granted slot outlived its round');
});

test('fault injection can be held without freezing the game, and the facilitator still fires by hand', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const def = loadContent().faults.faults.find((f) => f.sector === 'MED');

  assert.equal(game.pressureRelief('pause_faults', {}, { reason: 'RED — nobody is deciding' }).ok, true);
  assert.equal(game.pressureView().faults_paused, true);
  const scripted = game.fireFault(def.code, 'MED', { source: 'timeline' });
  assert.equal(scripted.ok, false);
  assert.equal(scripted.reason, 'fault_injection_paused');
  // the clock is untouched: this is not a pause
  assert.equal(game.state.paused, false);
  // and a deliberate hand still gets through
  assert.equal(game.fireFault(def.code, 'MED', { source: 'facilitator' }).ok, true);

  assert.equal(game.pressureRelief('resume_faults', {}, { reason: 'back to amber' }).ok, true);
  assert.equal(game.pressureView().faults_paused, false);
});

test('decay can be frozen for a stated number of seconds, and thaws by itself', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.clock('start');
  const def = loadContent().faults.faults.find((f) => f.sector === 'AGR' && f.decay_per_min > 0)
    || loadContent().faults.faults.find((f) => f.decay_per_min > 0);
  game.fireFault(def.code, def.sector);
  const sector = game.state.sectors[def.sector];

  assert.equal(game.pressureRelief('freeze_decay', { seconds: 90 }, { reason: 'give them a breath' }).ok, true);
  assert.equal(game.decayFrozen(), true);
  const before = sector.integrity;
  game.tick(60000);                       // tick takes milliseconds
  assert.equal(sector.integrity, before, 'health bled while decay was frozen');

  // past the window it bleeds again
  game.tick(60000);
  assert.equal(game.decayFrozen(), false);
  game.tick(60000);
  assert.ok(sector.integrity < before, 'decay never resumed');
});

test('the next scripted inject can be pushed back, and AGR can be handed a recovery card', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  assert.equal(game.pressureRelief('delay_inject', { seconds: 60 }).reason, 'nothing_scheduled');

  game.schedule({ kind: 'fault', fault_code: 'F-102', sector: 'WTR', delay_s: 30, source: 'test' });
  const at = game.state.scheduled[0].at_s;
  const d = game.pressureRelief('delay_inject', { seconds: 60 }, { reason: 'too much at once' });
  assert.equal(d.ok, true);
  assert.equal(game.state.scheduled[0].at_s, at + 60);

  game.agrEnsureOffer({ by: 'test' });
  const had = game.state.agr.offered.length;
  const g = game.pressureRelief('agr_recovery_card', {}, { reason: 'they need a way back' });
  assert.equal(g.ok, true, g.reason);
  assert.equal(game.state.agr.offered.length, had + 1, 'the card was not dealt');
  assert.ok(logEvents(game).some((e) => e.ev === 'agr_card_granted'));
});

test('every relief needs a reason, and an unknown one is refused', () => {
  const game = newGame();
  assert.equal(game.pressureRelief('nonsense', {}).reason, 'unknown_relief');
  assert.equal(game.pressureRelief('freeze_decay', {}).reason, 'seconds_required');
  // the override wrapper is what enforces the reason on the wire
  const { validate } = require('../lib/override');
  assert.equal(validate({ action: 'pressure_relief', payload: {} }).reason, 'reason_required');
  assert.equal(validate({ action: 'pressure_relief', reason: 'RED', payload: {} }).ok, true);
});

test('the regulator survives a snapshot', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.pressureRelief('pause_faults', {}, { reason: 'x' });
  const snap = JSON.parse(JSON.stringify(game.serialise()));
  const back = newGame();
  back.restore(snap);
  assert.equal(back.pressureView().faults_paused, true);

  // an older snapshot has no regulator at all
  delete snap.state.pressure;
  const old = newGame();
  old.restore(snap);
  assert.equal(old.pressureView().faults_paused, false);
});


// -- P1 · a brownout leaves one thing standing --------------------------------------------
// Every option is written against a penalty this engine really applies. Nothing
// new was taken away so that there would be something to preserve.

test('a brownout sector chooses one thing to keep, and only while the brownout lasts', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  assert.equal(game.brownoutView('POW'), null, 'a healthy sector is offered a choice');

  game.setStatus('POW', 'BROWNOUT', { by: 'test' });
  const view = game.brownoutView('POW');
  assert.deepEqual(view.options.map((o) => o.id), ['PRESERVE_PRODUCTION', 'PRESERVE_CREW', 'PRESERVE_SYSTEMS']);
  assert.equal(view.chosen, null, 'something was chosen for them');
  assert.ok(view.options[0].label, 'the options have no words on them');

  assert.equal(game.chooseBrownoutFunction('POW', 'NONSENSE').reason, 'invalid_function');
  assert.equal(game.chooseBrownoutFunction('POW', 'PRESERVE_LOGISTICS').reason, 'invalid_function',
    'POW was offered Transport\'s option');
  assert.equal(game.chooseBrownoutFunction('POW', 'PRESERVE_CREW', { by: 'POW' }).ok, true);
  assert.equal(game.state.sectors.POW.preserved_function, 'PRESERVE_CREW');

  // the situation changes, so the choice can too
  assert.equal(game.chooseBrownoutFunction('POW', 'PRESERVE_PRODUCTION', { by: 'POW' }).ok, true);

  // and it goes when the brownout does
  game.setStatus('POW', null, { by: 'test' });
  assert.equal(game.state.sectors.POW.preserved_function, null);
  assert.equal(game.chooseBrownoutFunction('POW', 'PRESERVE_CREW').reason, 'not_in_brownout');
});

test('each preserved function undoes exactly the penalty it names, and nothing else', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const pow = game.state.sectors.POW;
  const plain = { prod: economy.productionFor(game, pow), crew: game.availableWorkers(pow) };
  assert.deepEqual(plain.prod, { power: 3 });
  assert.equal(plain.crew, 5);

  game.setStatus('POW', 'BROWNOUT', { by: 'test' });
  assert.deepEqual(economy.productionFor(game, pow), {}, 'brownout no longer cuts POW output');
  assert.equal(game.availableWorkers(pow), 3, 'brownout no longer holds workers back');

  game.chooseBrownoutFunction('POW', 'PRESERVE_PRODUCTION');
  assert.deepEqual(economy.productionFor(game, pow), { power: 3 }, 'output was not preserved');
  assert.equal(game.availableWorkers(pow), 3, 'preserving output also gave the crew back');

  game.chooseBrownoutFunction('POW', 'PRESERVE_CREW');
  assert.equal(game.availableWorkers(pow), 4, 'the worker was not released');
  assert.deepEqual(economy.productionFor(game, pow), {}, 'preserving crew also kept the output');
});

// BRN-01
test('BRN-01 COM in brownout is offered its feed, and keeps it when it chooses it', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.setStatus('COM', 'BROWNOUT', { by: 'test' });

  const view = forSector(game, 'COM').sectors.COM.brownout_choice;
  assert.ok(view, 'COM was not prompted');
  assert.ok(view.options.some((o) => o.id === 'PRESERVE_INTELLIGENCE'));
  assert.equal(game.comBlind(), true, 'brownout no longer costs COM its telemetry');

  assert.equal(game.chooseBrownoutFunction('COM', 'PRESERVE_INTELLIGENCE', { by: 'COM' }).ok, true);
  assert.equal(game.comBlind(), false, 'COM chose its feed and still lost it');

  // choosing something else gives the feed back up
  game.chooseBrownoutFunction('COM', 'PRESERVE_CREW', { by: 'COM' });
  assert.equal(game.comBlind(), true);
});

test('TRN in brownout can keep two approvals instead of one', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  assert.equal(game.trnCapacity(), 3);
  game.setStatus('TRN', 'BROWNOUT', { by: 'test' });
  assert.equal(game.trnCapacity(), 1, 'brownout no longer cuts Transport to one');
  game.chooseBrownoutFunction('TRN', 'PRESERVE_LOGISTICS', { by: 'TRN' });
  assert.equal(game.trnCapacity(), 2);
});

test('PRESERVE_SYSTEMS stops the slow bleed every brownout sector suffers', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.clock('start');
  game.setStatus('MED', 'BROWNOUT', { by: 'test' });
  const med = game.state.sectors.MED;

  const before = med.integrity;
  game.tick(60000);
  assert.ok(med.integrity < before, 'a brownout sector is not bleeding at all');

  game.chooseBrownoutFunction('MED', 'PRESERVE_SYSTEMS', { by: 'MED' });
  const held = med.integrity;
  game.tick(60000);
  assert.equal(med.integrity, held, 'the bleed continued through PRESERVE_SYSTEMS');

  // MED and AGR have a real choice even though brownout takes no role from them
  assert.deepEqual(game.brownoutOptions('MED'), ['PRESERVE_CREW', 'PRESERVE_SYSTEMS']);
  assert.deepEqual(game.brownoutOptions('AGR'), ['PRESERVE_CREW', 'PRESERVE_SYSTEMS']);
});

// -- P1 · Transport's escape valve --------------------------------------------------------

// TRN-02
test('TRN-02 one approval a round beyond the limit, paid for in Transport\'s own health', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.setInventory('WTR', { water: 9 });
  const ready = (to) => {
    const r = game.requestTransfer({ from: 'WTR', to, resource: 'water', amount: 1, by: to });
    const f = game.fulfillRequest(r.request.id, { by: 'WTR' });
    game.confirmChit(f.transfer.id, true, { by: 'TRN' });
    return f.transfer;
  };
  const [a, b, c, d] = ['POW', 'MED', 'AGR', 'COM'].map(ready);
  for (const t of [a, b, c]) assert.equal(game.approveTransfer(t.id, { by: 'TRN' }).ok, true);

  assert.equal(game.approveTransfer(d.id, { by: 'TRN' }).reason, 'capacity');
  const view = game.trnEmergencyView();
  assert.equal(view.available, true);
  assert.equal(view.health_cost, 5);
  assert.equal(view.health_after, 95, 'the cost is not shown before it is paid');

  const e = game.useEmergencyMovement(d.id, { by: 'TRN' });
  assert.equal(e.ok, true, e.reason);
  assert.equal(Math.round(game.state.sectors.TRN.integrity), 95);
  assert.equal(game.state.sectors.COM.inventory.water, 4, 'the goods never moved');

  const ev = logEvents(game).find((x) => x.ev === 'trn_emergency_movement_used');
  assert.ok(ev && ev.health_cost === 5 && ev.approved === true, 'the valve was not logged');

  // once a round
  const f2 = ready('AGR');
  assert.equal(game.useEmergencyMovement(f2.id, { by: 'TRN' }).reason, 'emergency_used_this_round');
  assert.equal(Math.round(game.state.sectors.TRN.integrity), 95, 'a refused valve still cost health');

  // and it comes back with the next round
  game.cycleControl('process');
  assert.equal(game.trnEmergencyView().available, false, 'the economy pass returned the valve');
  nextRound(game);
  assert.equal(game.trnEmergencyView().available, true);
});

test('the valve buys capacity, not a pass on the rules — and charges nothing when it would fail', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  game.setInventory('WTR', { water: 3 });
  const ready = (to, amt = 1) => {
    const r = game.requestTransfer({ from: 'WTR', to, resource: 'water', amount: amt, by: to });
    const f = game.fulfillRequest(r.request.id, { by: 'WTR' });
    return f.transfer;
  };
  const [a, b, c] = ['POW', 'MED', 'AGR'].map((t) => ready(t));
  const d = ready('COM');
  for (const t of [a, b, c]) { game.confirmChit(t.id, true, { by: 'TRN' }); game.approveTransfer(t.id, { by: 'TRN' }); }
  assert.equal(game.state.sectors.WTR.inventory.water, 0, 'the supplier still has stock');

  // no chit yet: the valve must refuse for that, not for capacity, and not charge
  const noChit = game.useEmergencyMovement(d.id, { by: 'TRN' });
  assert.equal(noChit.ok, false);
  assert.equal(noChit.reason, 'chit_required');
  assert.equal(Math.round(game.state.sectors.TRN.integrity), 100, 'health was spent on a refusal');
  assert.equal(game.trnEmergencyView().available, true, 'the valve was consumed by a refusal');

  // chit signed, but the supplier is empty: still refused, still free
  game.confirmChit(d.id, true, { by: 'TRN' });
  const empty = game.useEmergencyMovement(d.id, { by: 'TRN' });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'insufficient_stock_stamp');
  assert.equal(Math.round(game.state.sectors.TRN.integrity), 100, 'health was spent on an impossible approval');
  assert.equal(game.trnEmergencyView().available, true);
});

test('Transport sees the valve and its price in its own queue', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const q = forSector(game, 'TRN').transfer_queue;
  assert.ok(q.emergency, 'the queue does not carry the valve');
  assert.equal(q.emergency.available, true);
  assert.equal(q.emergency.health_cost, 5);
  assert.equal(q.emergency.used_this_round, false);
});


// -- P1 · COM names the city's biggest risk -----------------------------------------------
// A claim COM has to be willing to defend, on a cooldown so it stays a
// judgement. It fixes nothing and discloses nothing.

test('COM publishes one city priority, the whole city reads it, and only COM may set it', () => {
  const game = running();
  const before = JSON.parse(JSON.stringify(game.state.sectors));

  assert.equal(game.setCityPriority('NONSENSE', { by: 'COM' }).reason, 'unknown_category');
  const r = game.setCityPriority('WATER_RISK', { by: 'COM' });
  assert.equal(r.ok, true);
  assert.equal(r.priority.category, 'WATER_RISK');
  assert.equal(r.priority.label, 'WATER RISK');

  // the wall and every table see it; COM also gets the control
  assert.equal(forBigscreen(game).broadcast.priority.current.category, 'WATER_RISK');
  assert.equal(forSector(game, 'POW').broadcast.priority.current.label, 'WATER RISK');
  assert.equal(forSector(game, 'COM').broadcast.priority.ready, false, 'COM may fire it twice in a row');
  assert.ok(forSector(game, 'COM').broadcast.priority.categories.length >= 5);
  assert.equal(forSector(game, 'POW').broadcast.priority.categories, undefined, 'a table that is not COM got the controls');

  // it is a communication aid: nothing in the world moved
  assert.deepEqual(game.state.sectors, before, 'naming a priority changed the city');

  assert.equal(game.setCityPriority('POWER_RISK', { by: 'POW' }).reason, 'com_edit_forbidden');
});

test('the priority is on a cooldown, which the facilitator may ignore', () => {
  const game = running();
  assert.equal(game.setCityPriority('CORE_STABILITY', { by: 'COM' }).ok, true);

  const blocked = game.setCityPriority('POWER_RISK', { by: 'COM' });
  assert.equal(blocked.reason, 'cooldown');
  assert.ok(blocked.ready_in_s > 0 && blocked.ready_in_s <= 300);
  assert.equal(game.state.broadcast.priority.category, 'CORE_STABILITY', 'a refused change went through anyway');

  // the facilitator is not on the clock
  assert.equal(game.setCityPriority('POWER_RISK', { by: 'facilitator' }).ok, true);

  game.tick(300000);
  assert.equal(game.comPriorityView().ready, true);
  assert.equal(game.setCityPriority('MEDICAL_LOAD', { by: 'COM' }).ok, true);

  assert.equal(game.clearCityPriority({ by: 'COM' }).ok, true);
  assert.equal(game.state.broadcast.priority, null);
  assert.equal(game.clearCityPriority({ by: 'COM' }).reason, 'no_priority');

  const ev = logEvents(game).filter((e) => e.ev === 'com_intelligence_priority');
  assert.equal(ev.length, 3, 'the priorities were not all logged');
  assert.equal(ev[0].category, 'CORE_STABILITY');
});

test('a board from before the priority existed restores without one', () => {
  const game = running();
  game.setCityPriority('FOOD_SECURITY', { by: 'COM' });
  const snap = JSON.parse(JSON.stringify(game.serialise()));
  const back = newGame();
  back.restore(snap);
  assert.equal(back.state.broadcast.priority.category, 'FOOD_SECURITY');

  delete snap.state.broadcast.priority;
  const old = newGame();
  old.restore(snap);
  assert.equal(old.state.broadcast.priority, null);
  assert.equal(old.comPriorityView().ready, true, 'an old board cannot name a priority');
});

// -- P1 · AGR's hand is balanced, not tamed -----------------------------------------------

test('every hand offers a way to recover, a way to supply and something situational', () => {
  const BUCKET = {
    health: 'RECOVERY', workforce: 'RECOVERY',
    resources: 'SUPPLY', capacity: 'SUPPLY',
    sector_support: 'SITUATION',
  };
  const hands = [];
  for (let i = 0; i < 12; i += 1) {
    const game = newGame({ runId: `balance-${i}` });
    game.setPhase(PHASE_R2);
    game.agrEnsureOffer({ by: 'test' });
    const hand = game.state.agr.offered;
    assert.equal(hand.length, 3, 'the hand is no longer three cards');
    const buckets = new Set(hand.map((id) => BUCKET[game.agrCard(id).category]));
    assert.equal(buckets.size, 3, `hand ${hand.join(',')} left a bucket empty`);
    hands.push(hand.join(','));
  }
  // balanced, not identical: the cards themselves still move between runs
  assert.ok(new Set(hands).size > 1, 'every run was dealt the same three cards');
});

test('the balanced draw keeps the seed, the anti-repeat rule and the reroll', () => {
  const a = newGame({ runId: 'seeded' });
  a.setPhase(PHASE_R2);
  a.agrEnsureOffer({ by: 'test' });
  const b = newGame({ runId: 'seeded' });
  b.setPhase(PHASE_R2);
  b.agrEnsureOffer({ by: 'test' });
  assert.deepEqual(a.state.agr.offered, b.state.agr.offered, 'the same run and period dealt different hands');

  const before = [...a.state.agr.offered];
  const re = a.agrReroll({ by: 'facilitator' });
  assert.equal(re.ok, true, re.reason);
  assert.notDeepEqual(a.state.agr.offered, before, 'a reroll dealt the same hand again');
  assert.equal(a.state.agr.offered.length, 3);

  // and turning the balance off falls back to the old free draw
  const plain = newGame({ runId: 'plain' });
  plain.setPhase(PHASE_R2);
  plain.patchConfig({ agr_balanced_draw: { enabled: false } });
  plain.agrEnsureOffer({ by: 'test' });
  assert.equal(plain.state.agr.offered.length, 3);
});

test('a disabled card never reaches a balanced hand either', () => {
  const game = newGame({ runId: 'disabled' });
  const all = game.agrPool().map((c) => c.id);
  const banned = all.filter((id) => game.agrCard(id).category === 'sector_support');
  game.patchConfig({ agr_disabled_cards: banned });

  // The hand is dealt when the run is built, so a ban applies from the next
  // deal — which is exactly what a facilitator banning a card mid-run gets.
  const fresh = game.agrDraw(game.periodKey(), { salt: 99 }).hand;
  for (const id of fresh) {
    assert.ok(!banned.includes(id), `${id} was dealt although it is disabled`);
  }
  assert.equal(fresh.length, 3, 'an empty bucket cost the hand a card');

  // and through the reroll a facilitator actually presses
  assert.equal(game.agrReroll({ by: 'facilitator' }).ok, true);
  for (const id of game.state.agr.offered) {
    assert.ok(!banned.includes(id), `${id} survived a reroll although it is disabled`);
  }
});

// -- timeline ---------------------------------------------------------------------------

test('the round script: AUTO fires itself, MANUAL becomes READY TO FIRE, skip and delay work', () => {
  const game = running();
  // the round button deals a round's faults now; the script still carries beats, so give it scripted ones to prove the mechanism
  game.scenario.timelines.R2 = [
    { offset_s: 0, kind: 'fault', fault_code: 'F-201', sector: 'POW', mode: 'MANUAL' },
    { offset_s: 120, kind: 'fault', fault_code: 'F-203', sector: 'WTR', mode: 'MANUAL' },
    { offset_s: 180, kind: 'announce', text: 'Core output dropping.', mode: 'AUTO' },
    { offset_s: 240, kind: 'fault', fault_code: 'F-205', sector: 'MED', mode: 'MANUAL' },
    { offset_s: 510, kind: 'council', mode: 'MANUAL', note: 'Council #1' },
  ];
  game.setRound('R2'); game.clock('start');
  const items = game.state.timeline;
  assert.ok(items.length >= 4);
  assert.equal(items[0].status, 'PENDING');
  game.tick(1000);
  assert.equal(items[0].status, 'READY', 'F-201 at 00:00 is MANUAL');
  assert.equal(game.findFault('POW', 'F-201'), null, 'nothing fired without the facilitator');

  const auto = items.find((i) => i.mode === 'AUTO');
  // the beats follow the round timer: jump it to one second past the AUTO beat's offset
  game.clock('set', game.state.round_clock.duration_s - auto.offset_s - 1, 'round', { reason: 'jump' });
  game.tick(1000);
  assert.equal(auto.status, 'FIRED');
  assert.equal(game.state.announcements[0].text, auto.text);

  assert.equal(game.fireTimelineItem(items[0].id).ok, true);
  assert.equal(game.findFault('POW', 'F-201').triggered_by, `timeline:${items[0].id}`);
  assert.equal(game.fireTimelineItem(items[0].id).ok, false, 'not twice');

  const later = items.find((i) => i.status === 'PENDING');
  game.skipTimelineItem(later.id);
  assert.equal(later.status, 'SKIPPED');
  const ready = items.filter((i) => i.status === 'READY')[0];
  if (ready) {
    game.delayTimelineItem(ready.id, 600);
    assert.equal(ready.status, 'PENDING', 'delayed back into the future');
  }
  assert.ok(logEvents(game, 'timeline_fired').length >= 2);
});

test('changing round re-arms the timeline for that round', () => {
  const game = running();
  game.setRound('R3');
  assert.ok(game.state.timeline.every((i) => i.round === 'R3'));
  assert.ok(game.state.timeline.some((i) => i.kind === 'core' && i.value === 60));
});

// -- configuration ---------------------------------------------------------------------

test('configuration patches apply live and survive a snapshot', () => {
  const game = running();
  game.patchConfig({ critical_below: 50, brownout_effects: { production_multiplier: 0.25 } });
  assert.equal(game.cfg.critical_below, 50);
  assert.equal(game.cfg.brownout_effects.production_multiplier, 0.25);
  assert.equal(game.cfg.brownout_effects.upkeep_delivery_multiplier, 0.5, 'deep merge keeps siblings');
  game.setIntegrity('POW', 45);
  assert.equal(game.state.sectors.POW.status, 'CRITICAL');

  const snap = JSON.parse(JSON.stringify(game.serialise()));
  const again = newGame();
  again.restore(snap);
  assert.equal(again.cfg.critical_below, 50);
  assert.equal(again.state.phase, 'ROUND_2');
});

test('deepMerge replaces arrays and scalars, merges objects', () => {
  const out = deepMerge({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, d: 2 });
  assert.deepEqual(out, { a: { b: 1, c: [3] }, d: 2 });
});

test('the scenario library resolves built-ins, saves copies and shadows by id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undercity-scn-'));
  const store = new Store(path.join(dir, 'db.sqlite'));
  const lib = new ScenarioLibrary({ store, rounds, content: loadContent() });
  assert.ok(lib.list().some((s) => s.id === 'haven9-standard' && s.builtin));

  const std = lib.resolve('haven9-standard');
  assert.equal(std.defaults.council_clock_s, 60);
  assert.deepEqual(std.sectors.POW.production, { power: 3 });

  const raw = lib.raw('haven9-standard');
  raw.defaults.council_clock_s = 240;
  const id = lib.save({ name: 'HAVEN-9 HARD', doc: raw });
  assert.equal(id, 'haven-9-hard');
  assert.equal(lib.resolve('haven-9-hard').defaults.council_clock_s, 240);
  assert.equal(lib.resolve('haven-9-hard').defaults.lockout_s, 20, 'untouched fields come through');

  lib.save({ id: 'haven9-standard', name: 'HAVEN-9 STANDARD', doc: { ...raw, defaults: { ...raw.defaults, council_clock_s: 240 } } });
  assert.equal(lib.resolve('haven9-standard').defaults.council_clock_s, 240, 'a saved copy shadows the built-in');
  lib.remove('haven9-standard');
  assert.equal(lib.resolve('haven9-standard').defaults.council_clock_s, 60, 'deleting it reveals the built-in again');

  const game = newGame();
  game.reset('r2', { scenario: lib.resolve('haven-9-hard') });
  assert.equal(game.state.scenario_id, 'haven-9-hard');
  assert.equal(game.cfg.council_clock_s, 240);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// -- projections ------------------------------------------------------------------------

test('sector frames carry thresholds, low flags, cycle, effects; never another sector\'s stock', () => {
  const game = running();
  game.setInventory('POW', { power: 0, water: 1, parts: 3, med: 0 });
  const f = forSector(game, 'POW');
  const mine = f.sectors.POW;
  assert.deepEqual(mine.low, { power: true, water: false, parts: false, med: true }, 'zero is always low');
  assert.equal(mine.upkeep_due, 'NEXT_ROUND', 'upkeep is due at the next round');
  assert.equal(f.cycle.running, false, 'a cycle clock is back');
  assert.equal(f.sectors.WTR.inventory, undefined);
  assert.equal(f.sectors.WTR.low, undefined);
  assert.equal(f.thresholds.power, 1);
});

test('the alert is full-screen first and a banner after alert_full_screen_s', () => {
  const game = running();
  game.setAlert({ title: 'ROLLING BLACKOUT INITIATED' });
  assert.equal(forBigscreen(game).alert.full_screen, true);
  game.state.alert.t = new Date(Date.now() - 9000).toISOString();
  const a = forSector(game, 'MED').alert;
  assert.equal(a.full_screen, false);
  assert.ok(a.age_s >= 9);
  game.dismissAlert();
  assert.equal(forBigscreen(game).alert, null);
});

test('wall feed shows public kinds only; facilitator-only and sector-scoped lines stay off it', () => {
  const game = running();
  game.fireFault('F-201', 'POW');
  game.openFault('POW', 'F-201');
  game.announce('Only POW hears this', { sector: 'POW' });
  game.ticker('obs', 'DOMINANCE POW: chief talked over liaison', { scope: 'admin' });
  const wall = forBigscreen(game);
  assert.ok(wall.feed.every((e) => !e.scope));
  assert.ok(!wall.feed.some((e) => /opened|DOMINANCE|Only POW/.test(e.text)));
  assert.ok(wall.feed.length <= game.cfg.wall_feed_max);
  assert.ok(forSector(game, 'WTR').ticker.every((e) => e.scope !== 'admin' && e.scope !== 'POW'));
  assert.ok(forControl(game).ticker.some((e) => e.kind === 'obs'));
});

// -- analytics -----------------------------------------------------------------------------

test('the debrief folds the log into per-round figures and a Round 3 vs Round 7 comparison', () => {
  const game = newGame();
  game.setPhase('ROUND_3');
  game.clock('start');
  game.fireFault('F-301', 'POW');
  game.fireFault('F-302', 'WTR');
  game.tick(30000);
  game.openFault('POW', 'F-301');
  game.tick(15000);
  submitCode(game, { sector: 'POW', fault_code: 'F-301', code: 'P-05-000', workers_assigned: 3 });
  game.tick(15000);
  submitCode(game, { sector: 'POW', fault_code: 'F-301', code: 'P-05-142-261', workers_assigned: 3 });
  const t = readyTransfer(game, { from: 'WTR', to: 'POW', resource: 'water', amount: 1 });
  game.tick(20000);
  game.stampTransfer(t.id);
  game.callCouncil();
  game.tick(120000);                                        // the minute runs out; the sitting stays open
  game.endCouncil('facilitator');
  game.setStatus('COM', 'BROWNOUT'); game.setStatus('AGR', 'BROWNOUT');   // the facilitator's own brownout control
  game.tick(2000);

  game.setPhase('DEBRIEF_1');
  game.setPhase('ROUND_7');
  game.clock('start');
  game.fireFault('F-401', 'POW');
  game.tick(10000);
  game.setInventory('POW', { power: 2, parts: 1 });           // the binder's materials for F-401 (v17)
  submitCode(game, { sector: 'POW', fault_code: 'F-401', code: 'P-06-243-534', workers_assigned: 2 });

  const d = analyse(game.log.readAll(), { runId: 'test-run' });
  const r3 = d.rounds.R3;
  assert.equal(r3.faults.fired, 2);
  assert.equal(r3.faults.resolved, 1);
  assert.equal(r3.faults.expired, 0, 'nothing expires any more');
  assert.equal(r3.faults.cross_sector, 2);
  assert.equal(r3.console.invalid_code, 1);
  const f301 = r3.faults.list.find((f) => f.code === 'F-301');
  assert.equal(f301.attempts, 2);
  assert.ok(f301.time_to_first_action_s != null && f301.time_to_resolution_s != null,
    'durations come from real timestamps (game ticks do not move the wall clock)');
  assert.deepEqual(f301.consumed, { parts: 3, water: 2 });
  assert.equal(r3.requests.created, 1);
  assert.equal(r3.requests.fulfilled, 1);
  assert.equal(r3.transfers.approved, 1);
  assert.equal(r3.council.called, 1);
  assert.equal(r3.council.avg_time_used_s, 60, 'council time used is the minute the clock ran');
  assert.equal(r3.sectors.brownouts, 2);

  const r7 = d.rounds.R7;
  assert.equal(r7.faults.fired, 1);
  assert.equal(r7.faults.resolution_rate, 100);
  assert.equal(r7.council.called, 0);

  assert.deepEqual([d.comparison.from, d.comparison.to], ['R3', 'R7']);
  assert.equal(d.comparison.R3.resolution_rate, 50);
  assert.equal(d.comparison.R7.resolution_rate, 100);
  assert.equal(d.comparison.R3.failed_console_entries, 1);
  assert.equal(d.comparison.R7.failed_console_entries, 0);
  assert.ok(d.comparison.rows.length >= 8);
  assert.ok(d.timeline.length > 5 && d.timeline.every((e) => e.t));
  assert.equal(d.overall.faults.fired, 3);
});

test('analytics durations are computed from the log timestamps', () => {
  const T = (s) => new Date(Date.UTC(2026, 8, 14, 10, 0, s)).toISOString();
  const lines = [
    { t: T(0), ev: 'run_reset', run_id: 'x' },
    { t: T(0), ev: 'fault_fired', round: 'R3', sector: 'POW', fault: 'F-301', severity: 3, cross_sector: true },
    { t: T(30), ev: 'fault_opened', round: 'R3', sector: 'POW', fault: 'F-301' },
    { t: T(45), ev: 'submit', round: 'R3', sector: 'POW', fault: 'F-301', accepted: false, reason: 'invalid_code', attempts: 1 },
    { t: T(60), ev: 'submit', round: 'R3', sector: 'POW', fault: 'F-301', accepted: true, attempts: 2, consumed: { parts: 3 } },
    { t: T(70), ev: 'transfer_requested', round: 'R3', id: 'T-1', from: 'WTR', to: 'POW', resource: 'water', amount: 1 },
    { t: T(90), ev: 'transfer_stamped', round: 'R3', id: 'T-1', from: 'WTR', to: 'POW', resource: 'water', amount: 1, delivered: true },
    { t: T(100), ev: 'fault_fired', round: 'R7', sector: 'MED', fault: 'F-402', severity: 2 },
    { t: T(110), ev: 'submit', round: 'R7', sector: 'MED', fault: 'F-402', accepted: true, attempts: 1 },
  ].map((l) => JSON.stringify(l)).join('\n');
  const d = analyse(lines);
  const f = d.rounds.R3.faults.list[0];
  assert.equal(f.time_to_first_action_s, 30);
  assert.equal(f.time_to_resolution_s, 60);
  assert.equal(f.attempts, 2);
  assert.equal(f.invalid, 1);
  assert.equal(d.rounds.R3.faults.avg_first_action_s, 30);
  assert.equal(d.rounds.R3.transfers.avg_request_to_stamp_s, 20);
  assert.equal(d.rounds.R3.transfers.avg_request_to_delivery_s, 20);
  assert.equal(d.comparison.R3.avg_resolution_s, 60);
  assert.equal(d.comparison.R7.avg_resolution_s, 10);
  assert.equal(d.comparison.R7.avg_first_action_s, 10, 'a submit is a first action too');
});

// -- configuration for spec §5 / §44: thresholds, core start, round lengths,
//    per-fault overrides, scenario inheritance ---------------------------------

test('the status word follows the scenario thresholds and every projection carries it', () => {
  const game = running();
  assert.equal(forSector(game, 'WTR').sectors.POW.status_word, 'STABLE', 'the delayed view names a word too');
  game.setIntegrity('POW', 75);
  assert.equal(forSector(game, 'POW').sectors.POW.status_word, 'STABLE');
  game.patchConfig({ degraded_below: 80 });
  assert.equal(forSector(game, 'POW').sectors.POW.status_word, 'DEGRADED');
  assert.equal(forBigscreen(game).sectors.POW.status_word, 'DEGRADED');
  assert.equal(forControl(game).sectors.POW.status_word, 'DEGRADED');
  game.patchConfig({ critical_below: 76 });
  assert.equal(game.state.sectors.POW.status, 'CRITICAL', 'a live threshold change re-evaluates status at once');
  assert.equal(forBigscreen(game).sectors.POW.status_word, 'CRITICAL');
  game.setStatus('POW', 'BROWNOUT');
  assert.equal(forBigscreen(game).sectors.POW.status_word, 'BROWNOUT');
  game.setStatus('POW', 'DARK');
  assert.equal(forSector(game, 'POW').sectors.POW.status_word, 'DARK');
});

test('core output at start and round lengths come from the scenario', () => {
  const game = newGame();
  game.patchConfig({ core_start_output: 80, round_length_s: { R2: 900 } });
  game.reset('run-2', { silent: true });
  assert.equal(game.state.core_integrity, 80);
  assert.equal(forBigscreen(game).core_output, 80);
  assert.ok(game.state.city_stability < 100, 'stability reflects the lower core from the first frame');

  game.setPhase('ROUND_2');
  assert.equal(game.state.round_clock.remaining_s, 900, 'Round 2 loaded its overridden length');
  const r1 = rounds.rounds.find((r) => r.id === 'R1');
  assert.equal(game.roundConfig('R1').length_s, r1.length_s, 'rounds without an override keep rounds.json');

  // A new length for the current round applies at once while its timer is READY…
  game.patchConfig({ round_length_s: { R2: 600 } });
  assert.equal(game.state.round_clock.remaining_s, 600);
  // …and never once it is running: the timer keeps its time, RESET learns the new length.
  game.clock('start');
  game.patchConfig({ round_length_s: { R2: 300 } });
  assert.equal(game.state.round_clock.remaining_s, 600);
  assert.equal(game.state.round_clock.duration_s, 300, 'the next RESET would use it');
});

// -- THE ROUND TIMER (undercity_round_timer_spec v1.0, 2026-09-28) ---------------
//
// One countdown per round, loaded READY at the round's full length by every
// round change, run by the facilitator, measured from an end timestamp,
// stopped at 00:00. The spec's acceptance tests, in its order, plus the rules
// it states: no carry-over, no auto-start, no second countdown, no drift.

const TIMER = (game) => game.state.round_clock;
const timerShown = (game) => [forControl(game), forSector(game, 'POW'), forBigscreen(game)].map((f) => f.round_clock.remaining_s);

test('round timer: R0 loads at 20:00 READY; every round change resets to that round\'s length and never starts on its own', () => {
  const game = newGame();
  assert.deepEqual([TIMER(game).status, TIMER(game).remaining_s, TIMER(game).duration_s, TIMER(game).running], ['ready', 1200, 1200, false], 'R0 initial load');
  assert.deepEqual(['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'].map((r) => game.roundConfig(r).length_s), [1200, 900, 900, 720, 480, 600, 600, 600]);
  game.setPhase('ROUND_1'); game.clock('start'); game.tick(200000);   // 03:20 into Round 1
  assert.equal(TIMER(game).remaining_s, 700);
  for (const [phase, len] of [['ROUND_2', 900], ['ROUND_3', 720], ['ROUND_4', 480]]) {
    game.setPhase(phase);
    assert.deepEqual([TIMER(game).status, TIMER(game).remaining_s, TIMER(game).duration_s, TIMER(game).running, TIMER(game).target_end_at], ['ready', len, len, false, null], `${phase} did not load fresh`);
    game.tick(5000);
    assert.equal(TIMER(game).remaining_s, len, `${phase} started on its own`);
    assert.deepEqual(timerShown(game), [len, len, len], `${phase}: the screens disagree`);
    game.clock('start'); game.tick(60000);
    assert.equal(TIMER(game).remaining_s, len - 60);
  }
  // PREV ROUND is a round change too
  game.setPhase('ROUND_3');
  assert.deepEqual([TIMER(game).status, TIMER(game).remaining_s], ['ready', 720]);
});

test('round timer: pause holds the exact time, add moves it without restarting the round, set continues from the new value', () => {
  const game = newGame();
  game.setPhase('ROUND_4'); game.clock('start');
  game.tick(18000);                                             // 08:00 → 07:42
  assert.equal(TIMER(game).remaining_s, 462);
  game.clock('pause');
  assert.deepEqual([TIMER(game).status, TIMER(game).running, TIMER(game).remaining_s], ['paused', false, 462]);
  game.tick(60000);
  assert.equal(TIMER(game).remaining_s, 462, 'a paused timer moved');
  assert.deepEqual(timerShown(game), [462, 462, 462]);
  game.clock('resume'); game.tick(1000);
  assert.equal(TIMER(game).remaining_s, 461, 'resume did not continue from the exact time');
  // add 60 while running: exactly +01:00, same round, still running, not restarted
  const startedAt = TIMER(game).started_at;
  const rounds = logEvents(game, 'round').length;
  game.clock('add', 60, 'round', { reason: 'more time' });
  assert.equal(TIMER(game).remaining_s, 521); assert.equal(TIMER(game).status, 'running');
  assert.equal(game.state.round, 'R4'); assert.equal(logEvents(game, 'round').length, rounds, 'the round restarted');
  assert.equal(TIMER(game).started_at, startedAt, 'the start time was rewritten');
  game.tick(1000);
  assert.equal(TIMER(game).remaining_s, 520);
  // take 30, floored at 00:00 further down
  game.clock('add', -30, 'round', { reason: 'less' });
  assert.equal(TIMER(game).remaining_s, 490);
  // set 05:30 and continue from there
  game.clock('set', 330, 'round', { reason: 'set' });
  assert.equal(TIMER(game).remaining_s, 330);
  game.tick(10000);
  assert.equal(TIMER(game).remaining_s, 320, 'set did not continue accurately');
  assert.deepEqual(timerShown(game), [320, 320, 320]);
});

test('round timer: a second START is not a second countdown; the end time is what every screen and every refresh reads', () => {
  const game = newGame();
  game.setPhase('ROUND_2');
  const first = game.clock('start');
  const target = TIMER(game).target_end_at;
  assert.equal(first.ok, true); assert.ok(Number.isFinite(target));
  const again = game.clock('start');
  assert.equal(again.already, true); assert.equal(TIMER(game).target_end_at, target, 'START rearmed a running timer');
  assert.equal(logEvents(game, 'admin_timer_pause_resume').filter((e) => e.action === 'start').length, 1, 'a second START was logged as a start');
  game.tick(30000);
  assert.equal(TIMER(game).remaining_s, 870, 'two countdowns ran');
  // a client that has just connected (or refreshed) recomputes from the end time it is sent
  const frame = forSector(game, 'POW').round_clock;
  assert.equal(frame.status, 'running'); assert.equal(frame.target_end_at, target);
  assert.equal(Math.ceil((frame.target_end_at - game.nowMs) / 1000), 870, 'the end time and the remaining time disagree');
  assert.ok(Number.isFinite(forControl(game).server_now_ms), 'frames must say when the server said it');
  // a restart of the server restores the running timer and keeps counting from its end time
  const again2 = newGame({ runId: 'timer-restore' });
  again2.restore(JSON.parse(JSON.stringify(game.serialise())));
  again2.nowMs = game.nowMs;
  assert.deepEqual([TIMER(again2).status, TIMER(again2).target_end_at], ['running', target]);
  again2.tick(10000);
  assert.equal(TIMER(again2).remaining_s, 860, 'the restore reset the timer');
});

test('round timer: 00:00 stops the timer, marks it expired, says so once and moves nothing; time added afterwards waits for START', () => {
  const game = newGame();
  game.setPhase('ROUND_4'); game.clock('start');
  game.clock('set', 5, 'round', { reason: 'nearly over' });
  const round = game.state.round; const passes = game.state.cycle.number;
  game.tick(10000);
  assert.deepEqual([TIMER(game).status, TIMER(game).remaining_s, TIMER(game).running, TIMER(game).target_end_at], ['expired', 0, false, null]);
  assert.equal(logEvents(game, 'round_timer_expired').length, 1);
  assert.ok(game.state.ticker.some((e) => /ROUND 4 TIME IS UP/.test(e.text)), 'the room was not told');
  game.tick(60000);
  assert.equal(TIMER(game).remaining_s, 0, 'went below 00:00');
  assert.equal(logEvents(game, 'round_timer_expired').length, 1, 'said twice');
  assert.equal(game.state.round, round); assert.equal(game.state.cycle.number, passes, '00:00 moved the round or charged upkeep');
  assert.deepEqual(timerShown(game), [0, 0, 0]);
  assert.equal(forSector(game, 'POW').round_clock.status, 'expired', 'participants are not told it expired');
  assert.equal(game.clock('start').already, true, 'START ran an expired timer');
  game.clock('add', 60, 'round', { reason: 'extra' });
  assert.deepEqual([TIMER(game).status, TIMER(game).remaining_s], ['paused', 60], 'added time started on its own');
  game.clock('start'); game.tick(1000);
  assert.equal(TIMER(game).remaining_s, 59);
});

test('round timer: RESET goes back to the round\'s full length and waits; a round length edited in SETTINGS reaches a READY timer at once', () => {
  const game = newGame();
  game.setPhase('ROUND_3'); game.clock('start'); game.tick(100000);
  assert.equal(TIMER(game).remaining_s, 620);
  game.clock('reset', null, 'round', { reason: 'again' });
  assert.deepEqual([TIMER(game).status, TIMER(game).remaining_s, TIMER(game).running], ['ready', 720, false]);
  game.patchConfig({ round_length_s: { R3: 600 } });
  assert.deepEqual([TIMER(game).duration_s, TIMER(game).remaining_s], [600, 600], 'a READY timer did not take the new length');
  game.clock('start'); game.tick(1000);
  game.patchConfig({ round_length_s: { R3: 300 } });
  assert.equal(TIMER(game).remaining_s, 599, 'a running timer was yanked by a settings edit');
  assert.equal(TIMER(game).duration_s, 300);
  // the console: status beside the clock, presets from the spec, reset to the round length
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'index.html'), 'utf8');
  for (const d of ['-120', '-60', '-30', '30', '60', '120', '300']) assert.ok(html.includes(`data-timer-delta="${d}"`), `console lacks the ${d} s preset`);
  assert.ok(/ROUND TIME/.test(html) && !/MASTER TIME/.test(html), 'the console still says MASTER TIME');
  assert.ok(/RESET TO ROUND LENGTH/.test(html));
});

// -- ROUND ACTIVATION (undercity_round_fault_auto_trigger_spec v1.1, 2026-09-28) ---
//
// A round button is one action: the round, its timer READY at full length, and
// every fault of that round on its sector at once — each exactly once per run.
// The spec's acceptance tests, in its order, plus its rules.

const allFaultIds = (game) => Object.values(game.state.sectors).flatMap((s) => s.faults.map((f) => f.id)).sort();
const allFaultCodes = (game) => Object.values(game.state.sectors).flatMap((s) => s.faults.map((f) => f.code)).sort();

test('round activation: R0 to R4 each change the round and load the timer READY, and deal nothing at all', () => {
  // MANUAL FAULTS (2026-10-04): a round button moves the round and loads its
  // timer. Every fault in the content still carries a round, which is the
  // library's grouping for the facilitator — not a trigger. The board stays
  // exactly as the facilitator left it.
  const game = newGame();
  const len = { R0: 1200, R1: 900, R2: 900, R3: 720, R4: 480 };
  for (const id of ['R0', 'R1', 'R2', 'R3', 'R4']) {
    const res = game.activateRound(id);
    assert.equal(res.ok, true, `${id}: ${res.reason}`);
    assert.equal(res.dealt, undefined, `${id} still reports a deal`);
    assert.deepEqual(res.reset, []);
    assert.equal(game.state.round, id);
    assert.deepEqual([game.state.round_clock.status, game.state.round_clock.remaining_s, game.state.round_clock.running], ['ready', len[id], false], `${id}: timer`);
    assert.equal(allFaultCodes(game).length, 0, `${id} dealt faults onto the board`);
    assert.equal(logEvents(game, 'fault_fired').length, 0, `${id} fired a fault`);
    assert.ok(game.faultsForRound(id).length > 0, `${id} has no faults in the library`);
    game.clock('start'); game.tick(30000);
  }
  // The facilitator's hand is the only way a fault reaches a table — and it
  // works in any round, for any card, the library's round being advice.
  assert.equal(game.fireFault('F-101', 'POW').ok, true);
  assert.equal(game.fireFault('F-301', 'POW').ok, true);
  assert.equal(game.fireFault('F-507', 'TRN').ok, true);
  assert.equal(allFaultCodes(game).length, 3);
  assert.deepEqual(logEvents(game, 'fault_fired').map((e) => e.fault || e.code).filter(Boolean).length, 3);
  for (const code of ['F-101', 'F-301']) {
    const own = forSector(game, 'POW').sectors.POW.faults.map((f) => f.code);
    assert.ok(own.includes(code), `POW does not see ${code}`);
  }
});

test('round activation: the same round again is refused without restart; a restart resets the timer and the faults the facilitator fired, never a second record', () => {
  const game = newGame();
  game.activateRound('R2');
  // The facilitator fires this round's faults by hand, two per sector.
  for (const code of ['F-201', 'F-202', 'F-203', 'F-204', 'F-205', 'F-206', 'F-207', 'F-208', 'F-209', 'F-210', 'F-211', 'F-212']) {
    const def = game.faultsByCode.get(code);
    assert.equal(game.fireFault(code, def.sector).ok, true, code);
  }
  const ids = allFaultIds(game);
  assert.equal(ids.length, 12);
  game.clock('start'); game.tick(60000);
  // resolve one, clear one, leave the rest open
  const def = game.faultsByCode.get('F-201');
  game.setInventory('POW', { power: 9, water: 9, parts: 9, med: 9 });
  assert.equal(submitCode(game, { sector: 'POW', fault_code: 'F-201', code: def.valid_codes[0], workers_assigned: def.crew_required }).accepted, true);
  assert.equal(game.clearFault('WTR', 'F-203', 'cleared by hand'), true);
  // again, without restart: refused, nothing changes, timer untouched
  const again = game.activateRound('R2');
  assert.equal(again.ok, false); assert.equal(again.reason, 'round_already_active');
  assert.equal(game.state.round_clock.remaining_s, 840); assert.equal(game.state.round_clock.status, 'running');
  assert.deepEqual(allFaultIds(game), ids, 'a second click changed the board');
  // a refresh, a reconnect, a re-render: frames are read, nothing is written; a server restart keeps the records
  for (let i = 0; i < 5; i += 1) { forControl(game); forSector(game, 'POW'); forBigscreen(game); }
  const restored = newGame({ runId: 'activate-restore' });
  restored.restore(JSON.parse(JSON.stringify(game.serialise())));
  assert.deepEqual(allFaultIds(restored), ids, 'a restart of the server changed the board');
  assert.equal(restored.activateRound('R2').reason, 'round_already_active', 'the restored run forgot the round was active');
  // restart: timer back to 15:00 READY, every fired R2 fault active again, the same records, nothing new
  const restart = game.activateRound('R2', { restart: true });
  assert.equal(restart.ok, true); assert.equal(restart.restart, true);
  assert.equal(restart.reset.length, 12); assert.equal(restart.dealt, undefined);
  assert.deepEqual([game.state.round_clock.status, game.state.round_clock.remaining_s, game.state.round_clock.running], ['ready', 900, false]);
  assert.deepEqual(allFaultIds(game), ids, 'the restart created new records');
  const f201 = game.state.sectors.POW.faults.find((f) => f.code === 'F-201');
  assert.deepEqual([f201.resolved, f201.status, f201.resolved_at, f201.restarts], [false, 'ACTIVE', null, 1]);
  assert.equal(game.state.sectors.WTR.faults.find((f) => f.code === 'F-203').resolved, false, 'the cleared fault is not back');
  assert.equal(game.findFault('POW', 'F-201').id, f201.id);
  assert.equal(logEvents(game, 'round_activated').length, 2);
  assert.equal(logEvents(game, 'fault_reset').length, 12);
  // a restart of a round whose faults were never fired resets nothing and deals nothing
  const fresh = newGame();
  fresh.activateRound('R3');
  const r = fresh.activateRound('R3', { restart: true });
  assert.deepEqual([r.ok, r.reset], [true, []]);
  assert.equal(allFaultCodes(fresh).length, 0);
});

test('round activation: PREV, NEXT and a plain phase change all leave the board alone, and no scenario beat or clock fires a fault', () => {
  const game = newGame();
  assert.equal(game.state.round, 'R0');
  assert.equal(game.activateRound('R0').ok, true);
  assert.equal(game.activateRound('R0').reason, 'round_already_active');
  assert.equal(game.activateRound('R1').ok, true);
  const back = game.activateRound('R0');   // PREV ROUND
  assert.equal(back.ok, true); assert.deepEqual(back.reset, []);
  assert.deepEqual([game.state.round, game.state.round_clock.remaining_s, game.state.round_clock.status], ['R0', 1200, 'ready']);
  assert.equal(allFaultCodes(game).length, 0);
  game.setPhase('ROUND_2');                // a phase change on its own arms the script and deals nothing
  assert.equal(allFaultCodes(game).length, 0);
  assert.equal(game.activateRound('R2').ok, true);
  assert.equal(allFaultCodes(game).length, 0);
  assert.equal(game.activateRound('R9').reason, 'unknown_round');
  // no scenario beat deals a fault, and no clock may: a fault timeline item
  // marked AUTO still waits READY for the facilitator's press
  for (const items of Object.values(game.scenario.timelines || {})) assert.ok(items.every((it) => it.kind !== 'fault'), 'a timeline still fires faults');
  assert.deepEqual(game.scenario.fault_presets, []);
  game.state.timeline.push({ id: 'T-test', kind: 'fault', fault_code: 'F-202', sector: 'POW', offset_s: 0, mode: 'AUTO', status: 'PENDING' });
  game.clock('start'); game.tick(5000);
  const beat = game.state.timeline.find((t) => t.id === 'T-test');
  assert.equal(beat.status, 'READY', 'an AUTO fault beat fired itself');
  assert.equal(allFaultCodes(game).length, 0);
  // the facilitator presses it: that is the manual door, and it works
  assert.equal(game.fireTimelineItem('T-test').ok, true);
  assert.deepEqual(allFaultCodes(game), ['F-202']);
  // a delayed fault in the scheduled queue is dropped on the clock, logged, never fired
  game.schedule({ kind: 'fault', fault_code: 'F-204', sector: 'WTR', delay_s: 1, source: 'test' });
  game.tick(3000);
  assert.deepEqual(allFaultCodes(game), ['F-202']);
  assert.equal(logEvents(game, 'fault_auto_trigger_dropped').length, 1);
  // the console sends activate_round from every round button, and asks before a restart
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'control.js'), 'utf8');
  assert.ok(/type: 'activate_round'/.test(js), 'the console does not activate rounds');
  assert.ok(/Restart \$\{roundLabel\(p\)\}\? The timer reloads, and any of this round's faults you have already fired go back to active\. Nothing new is dealt\./.test(js), 'no restart confirmation');
  assert.ok(/No fault is dealt/.test(js), 'the round confirm still promises a deal');
  assert.ok(!/type: 'next_phase'/.test(js), 'NEXT ROUND still bypasses activation');
});

test('per-fault overrides: extra accepted codes; the content answer stays; an old deadline override is ignored', () => {
  const game = running();
  assert.equal(game.setFaultOverride('F-999', { extra_valid_codes: ['X'] }).ok, false);

  game.setFaultOverride('F-201', { deadline_s: 100, integrity_penalty: 3, extra_valid_codes: ['p-03-777', ''] });
  const { fault } = game.fireFault('F-201', 'POW');
  assert.equal('deadline_s' in fault, false, 'an old deadline override put a clock on the fault');
  assert.equal(forControl(game).config.fault_overrides['F-201'].deadline_s, undefined, 'the deadline override was kept');
  assert.equal(forControl(game).config.fault_overrides['F-201'].integrity_penalty, undefined, 'the penalty override was kept');
  assert.ok(fault.valid_codes.includes('P-03-340') && fault.valid_codes.includes('P-03-777'));
  assert.ok(!JSON.stringify(forSector(game, 'POW')).includes('P-03-777'), 'an extra code is still an answer key');

  const r = submitCode(game, { sector: 'POW', fault_code: 'F-201', code: 'P-03-777', workers_assigned: 2 });
  assert.equal(r.accepted, true, 'the extra code resolves it');

  game.setFaultOverride('F-201', null);
  assert.equal(forControl(game).config.fault_overrides['F-201'], undefined);
  const again = game.fireFault('F-201', 'POW').fault;
  assert.deepEqual([...again.valid_codes].sort(), ['P-03-290', 'P-03-340']);
  assert.equal(logEvents(game, 'fault_override').length, 2, 'both the override and its removal are logged');
});

test('RESET on the Council clock goes back to the configured minute, and follows a live edit of it', () => {
  const game = running();
  game.callCouncil();
  game.clock('set', 25, 'council');
  assert.equal(game.clock('reset', null, 'council').remaining_s, 60);
  game.patchConfig({ council_clock_s: 90 });
  game.clock('set', 25, 'council');
  assert.equal(game.clock('reset', null, 'council').remaining_s, 90, 'the timer length is a live setting');
});


test('each Council sitting gets its own 30-second warning', () => {
  const game = running();
  game.callCouncil();
  game.clock('set', 25, 'council');
  game.tick(1000);
  assert.equal(game.state.council.warned_30, true);
  game.endCouncil();
  game.callCouncil();
  assert.equal(game.state.council.warned_30, false);
  game.clock('set', 25, 'council');
  game.tick(1000);
  assert.equal(game.state.council.warned_30, true, 'the second sitting warns too');
});


test('the demo scenario extends the standard one: defaults and sectors merge, scripts are taken whole', () => {
  const lib = new ScenarioLibrary({ rounds, content: loadContent() });
  const demo = lib.resolve('haven9-demo');
  const std = lib.resolve('haven9-standard');
  assert.equal(demo.defaults.council_clock_s, 60, 'the demo runs the same minute');
  assert.equal(demo.defaults.lockout_s, std.defaults.lockout_s, 'unset defaults inherit');
  assert.equal(demo.sectors.MED.start_integrity, 55);
  assert.deepEqual(demo.sectors.MED.upkeep, std.sectors.MED.upkeep, 'unset sector fields inherit');
  assert.equal(demo.events.length, std.events.length, 'events inherit whole');
  assert.ok(demo.timelines.R2.some((t) => t.mode === 'AUTO'), 'the demo R2 script replaces the standard one');
  assert.deepEqual(demo.timelines.R1, std.timelines.R1, 'other rounds keep the parent script');

  const game = newGame();
  game.reset('demo', { silent: true, scenario: demo });
  assert.equal(game.state.scenario_id, 'haven9-demo');
  assert.equal(forBigscreen(game).sectors.MED.status_word, 'DEGRADED', 'MED starts visibly degraded');
  assert.equal(forBigscreen(game).sectors.COM.integrity, 95);
  assert.equal(game.cfg.council_clock_s, 60, 'the demo runs the same minute');
  assert.equal(game.state.cycle.number, 1, 'an upkeep pass ran at the reset');
  assert.equal(game.roundConfig('R2').length_s, 600);
});

test('the alert frame carries the full-screen seconds so clients never guess', () => {
  const game = running();
  game.patchConfig({ alert_full_screen_s: 3 });
  game.setAlert({ title: 'CORE INSTABILITY DETECTED' });
  assert.equal(forBigscreen(game).alert.full_s, 3);
  assert.equal(forSector(game, 'POW').alert.full_s, 3);
  assert.equal(forBigscreen(game).alert.full_screen, true);
});

test('the session registry opens a session on its chosen scenario; RESET RUN WITH SCENARIO switches it; a restart fills new settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undercity-reg-'));
  const store = new Store(path.join(dir, 'db.sqlite'));
  const content = loadContent();
  const scenarios = new ScenarioLibrary({ store, rounds, content });
  const { SessionRegistry } = require('../lib/sessions');
  const registry = new SessionRegistry({ store, content, rounds, dataDir: dir, scenarios });
  const sys = store.createFacilitator({ email: 'reg@test', name: 'Reg', passwordHash: 'x', isAdmin: true });
  const row = store.createSession({
    name: 'Reg run', clientName: null, facilitatorId: sys.id,
    sectors: Object.fromEntries(SECTORS.map((s) => [s, s])),
  });
  store.setSessionScenario(row.id, 'haven9-demo');

  const entry = registry.get(row.code);
  assert.equal(entry.game.state.scenario_id, 'haven9-demo', 'the session opens on the scenario it was created with');
  assert.equal(entry.game.cfg.council_clock_s, 60);   // the demo runs the same minute

  registry.resetRun(row.code, { runId: 'reg-2', scenarioId: 'haven9-standard' });
  assert.equal(entry.game.state.scenario_id, 'haven9-standard');
  assert.equal(entry.game.cfg.council_clock_s, 60);
  assert.equal(store.sessionById(row.id).scenario_id, 'haven9-standard', 'the choice is persisted');

  // A restart restores the run, keeps live edits, and fills settings the snapshot predates.
  entry.game.patchConfig({ council_clock_s: 240 });
  registry.evict(row.code);
  const snapPath = registry.paths(row.code).snapshot;
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  delete snap.scenario.defaults.degraded_below;
  fs.writeFileSync(snapPath, JSON.stringify(snap));
  const again = registry.get(row.code);
  assert.equal(again.game.state.run_id, 'reg-2');
  assert.equal(again.game.cfg.council_clock_s, 240, 'live edits survive the restart');
  assert.equal(again.game.cfg.degraded_below, 70, 'fresh defaults fill the gaps');
  registry.evict(row.code);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the first round is stamped when the run begins, deals nothing, and a restart changes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undercity-first-'));
  const store = new Store(path.join(dir, 'db.sqlite'));
  const content = loadContent();
  const scenarios = new ScenarioLibrary({ store, rounds, content });
  const { SessionRegistry } = require('../lib/sessions');
  const registry = new SessionRegistry({ store, content, rounds, dataDir: dir, scenarios });
  const sys = store.createFacilitator({ email: 'first@test', name: 'First', passwordHash: 'x', isAdmin: true });
  const row = store.createSession({
    name: 'First run', clientName: null, facilitatorId: sys.id,
    sectors: Object.fromEntries(SECTORS.map((c) => [c, c])),
  });
  const first = rounds.rounds[0].id;
  const onBoard = (g) => Object.values(g.state.sectors).flatMap((s) => s.faults).map((f) => f.code).sort();
  assert.ok(content.faults.faults.some((f) => f.round === first), 'the first round has no faults in the library');

  // Opening a session for the first time IS the run beginning: Round 0 is
  // stamped activated with its timer loaded READY — and the board is EMPTY.
  // Since 2026-10-04 no activation deals a fault; the first round's cards are
  // the facilitator's to fire from the library, like every other round's.
  const game = registry.get(row.code).game;
  assert.equal(game.state.round, first);
  assert.deepEqual(onBoard(game), [], 'the run began with faults dealt');
  assert.equal(typeof game.state.rounds_activated[first], 'string', 'the first round was not stamped activated');
  assert.equal(game.state.round_clock.status, 'ready', 'the run began with a running clock');
  assert.equal(game.log.readAll().split('\n').filter((l) => l.includes('"fault_fired"')).length, 0, 'the run start fired a fault');

  // Asking twice changes nothing.
  assert.equal(game.startFirstRound().ok, false);
  assert.equal(game.startFirstRound().reason, 'already_started');
  assert.deepEqual(onBoard(game), []);

  // A restart restores the run's own history and deals nothing on top of it.
  assert.equal(game.fireFault('F-001', 'POW').ok, true);   // the facilitator's hand
  registry.evict(row.code);
  const again = registry.get(row.code).game;
  assert.deepEqual(onBoard(again), ['F-001'], 'a restart changed the board');
  assert.deepEqual(Object.keys(again.state.rounds_activated), [first]);
  const fired = again.log.readAll().trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.ev === 'fault_fired');
  assert.equal(fired.length, 1, 'the restart fired a fault');

  // RESET RUN starts a run too: stamped, empty.
  registry.resetRun(row.code, { runId: 'first-2' });
  const reset = registry.get(row.code).game;
  assert.deepEqual(onBoard(reset), [], 'RESET RUN dealt a fault');
  assert.equal(typeof reset.state.rounds_activated[first], 'string');

  // A run past its first round is left alone. The stamp answers first; strip
  // it and the round itself still does.
  reset.clock('start'); reset.tick(1000);
  reset.activateRound('R1');
  assert.equal(reset.startFirstRound().reason, 'already_started');
  delete reset.state.rounds_activated[first];
  assert.equal(reset.startFirstRound().reason, 'past_first_round', 'a mid-game run was rewound');
  registry.evict(row.code);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
