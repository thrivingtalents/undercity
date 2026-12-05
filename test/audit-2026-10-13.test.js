'use strict';
/**
 * AUDIT 2026-10-13 — regressions.
 *
 * One test per confirmed bug the full-codebase audit found and fixed, each
 * named by its audit id, so a later change that brings one back fails here
 * by name. They drive the engine the way the server does: rounds through
 * activateRound, the round timer started before a round is left.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { newGame, logEvents, rounds, loadContent } = require('./helpers');
const { forSector } = require('../lib/visibility');
const { ScenarioLibrary } = require('../lib/config');

const SECTORS = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];

/** A run in `round`, reached the way the facilitator reaches it, every round on the way played. */
function at(round) {
  const g = newGame();
  const target = Number(round.slice(1));
  const stock = () => { for (const s of SECTORS) g.setInventory(s, { power: 9, water: 9, parts: 9, med: 9 }); };
  stock();
  g.clock('start');
  for (let n = 1; n <= target; n += 1) {
    stock();   // every bill paid, so no shortfall penalty clouds a Health assertion
    assert.equal(g.activateRound(`R${n}`).ok, true, `could not reach R${n}`);
    g.clock('start');
  }
  stock();
  return g;
}
const deal = (g, id) => { g.state.agr.offered = [id, ...g.state.agr.offered.filter((x) => x !== id)].slice(0, 3); };
const notices = (g, code) => g.state.announcements.filter((a) => a.sector === code).map((a) => a.text);

// -- the round machinery ------------------------------------------------------------------------

test('RND-05 going back a round and forward again refreshes nothing twice', () => {
  const g = at('R3');
  g.state.trn_stamps_used = undefined;
  const usedBefore = g.stampsUsed();
  deal(g, 'AGR_POWER_SURGE');
  assert.equal(g.agrActivate('AGR_POWER_SURGE', { by: 'AGR', target: { sector: 'POW' } }).ok, true);
  const hand = [...g.state.agr.offered];
  assert.equal(g.activateRound('R2').ok, true);
  assert.equal(g.activateRound('R3').ok, true);
  assert.equal(g.state.agr.used, true, 'AGR was handed a second decision in R3');
  assert.deepEqual(g.state.agr.offered, hand, 'AGR was dealt again for a round it had already played');
  assert.equal(g.stampsUsed(), usedBefore);
  assert.ok(logEvents(g, 'round_revisited').length >= 2);
});

test('RND-06 a restart reloads the timer and nothing else', () => {
  const g = at('R2');
  g.state.sectors.POW.inventory.parts = 9;
  const up = g.startGeneratorUpgrade('POW', { by: 'POW' });
  assert.equal(up.ok, true, up.reason);
  g.clock('start');
  const r = g.activateRound('R2', { restart: true });
  assert.equal(r.ok, true);
  assert.equal(r.charged, null, 'a restart billed the city');
  assert.ok(g.generatorFor('POW').pending, 'a restart finished the upgrade');
  assert.equal(g.state.round_clock.status, 'ready');
});

test('RND-07 a restart puts back the faults fired in that round, late shift included', () => {
  const g = at('R5');
  assert.equal(g.fireFault('F-601', 'POW').ok, true);
  const f = g.state.sectors.POW.faults.find((x) => x.code === 'F-601');
  f.resolved = true; f.status = 'RESOLVED';
  const r = g.activateRound('R5', { restart: true });
  assert.deepEqual(r.reset, ['F-601']);
  assert.equal(f.resolved, false);
});

test('RND-08 RESET of the round timer never forgives the round\'s bill', () => {
  const g = at('R2');
  g.clock('reset');
  const r = g.activateRound('R3');
  assert.equal(r.charged, 'R2', 'a played round went unbilled after RESET');
  assert.ok(g.state.upkeep_results.R2);
});

test('RND-09 the round timer refuses a time that is not a number', () => {
  const g = at('R1');
  assert.equal(g.clock('set', 'abc').reason, 'invalid_time');
  assert.equal(g.clock('add', Infinity).reason, 'invalid_time');
  assert.ok(Number.isFinite(g.state.round_clock.remaining_s));
});

test('RND-01 / RND-02 / RND-03 / RND-04 / RND-10 the end of the simulation is final', () => {
  const g = at('R5');
  assert.equal(g.endSimulation().ok, true);
  assert.equal(g.state.round, 'R5');
  assert.equal(g.callCouncil().reason, 'run_ended');
  assert.equal(g.state.mode, 'ENDED');
  assert.equal(g.clock('start').reason, 'run_ended');
  assert.equal(g.fireFault('F-101').reason, 'run_ended');
  deal(g, 'AGR_POWER_SURGE');
  assert.equal(g.agrActivate('AGR_POWER_SURGE', { by: 'AGR', target: { sector: 'POW' } }).reason, 'run_ended');
  assert.equal(g.activateRound('R7').reason, 'run_ended', 'PREV from the end jumped the city to R7');
  const ended = logEvents(g, 'simulation_ended').pop();
  assert.equal(ended.round, 'R5', 'the end was logged as Round 7');
  // resuming the round the city ended in: no bill, no jump
  const back = g.activateRound('R5');
  assert.equal(back.ok, true);
  assert.equal(back.charged, null);
  assert.equal(g.state.round, 'R5');
  assert.equal(g.state.phase, 'ROUND_5');
});

test('COM-03 a Council called in the briefing keeps the city still and closes back into it', () => {
  const g = newGame();
  g.state.mode = 'BRIEFING';
  g.fireFault('F-101');
  const hp = g.state.sectors.POW.integrity;
  assert.equal(g.callCouncil().ok, true);
  for (let i = 0; i < 30; i += 1) g.tick(1000);
  assert.equal(g.state.sectors.POW.integrity, hp, 'the city decayed during a briefing Council');
  g.endCouncil();
  assert.equal(g.state.mode, 'BRIEFING');
});

test('RND-13 a snapshot with an unknown round is realigned, not read as Round 0', () => {
  const g = at('R2');
  const snap = JSON.parse(JSON.stringify(g.serialise()));
  snap.state.round = 'R9';
  const back = newGame({ runId: 'restore-r9' });
  back.restore(snap);
  assert.equal(back.state.round, 'R2');
  assert.ok(logEvents(back, 'restore_round_repaired').length);
});

test('RND-14 a scenario with no pool for a late round carries the nearest earlier one', () => {
  const g = newGame();
  g.cfg.agr_risk_pool_by_round = { R2: ['LOW', 'MEDIUM'], R3: ['MEDIUM', 'HIGH'] };
  assert.deepEqual([...g.agrRiskPoolFor('R6')].sort(), ['HIGH', 'MEDIUM']);
  assert.equal(g.agrRiskPoolFor('R0'), null);
});

// -- the economy ---------------------------------------------------------------------------------

test('ECO-01 a timed effect lasts its full duration', () => {
  const g = at('R1');
  const e = g.addEffect({ kind: 'com_blind', target: 'COM', remaining_s: 60 });
  for (let i = 0; i < 59; i += 1) g.tick(1000);
  assert.ok(g.state.effects.some((x) => x.id === e.id), 'a 60-second effect ended early');
  g.tick(1000);
  assert.ok(!g.state.effects.some((x) => x.id === e.id));
});

test('ECO-02 an emergency restart switches a hand-forced DARK sector back on, and never lowers Health', () => {
  const g = at('R2');
  g.setStatus('POW', 'DARK');
  const r = g.emergencyRestart('POW', { by: 'POW' });
  assert.equal(r.ok, true, r.reason);
  assert.notEqual(g.state.sectors.POW.status, 'DARK');
  assert.equal(g.state.sectors.POW.integrity, 100);
});

test('ECO-04 a worker loan sent back leaves both tables square', () => {
  const g = at('R2');
  const move = (from, to) => {
    const r = g.requestTransfer({ from, to, resource: 'workers', amount: 2, by: to });
    const f = g.fulfillRequest(r.request.id, { by: from });
    g.confirmChit(f.transfer.id, true, { by: 'TRN' });
    assert.equal(g.approveTransfer(f.transfer.id, { by: 'TRN' }).ok, true);
  };
  move('AGR', 'MED');
  move('MED', 'AGR');
  for (const s of ['AGR', 'MED']) {
    const w = g.state.sectors[s].workforce;
    assert.deepEqual([w.active, w.loaned, w.borrowed], [5, 0, 0], `${s} kept a settled loan on its books`);
  }
});

test('ECO-05 EXPIRE ALL PENDING voids every open item, whatever the round-change switches say', () => {
  const g = at('R2');
  const r = g.requestTransfer({ from: 'WTR', to: 'POW', resource: 'water', amount: 1, by: 'POW' });
  const n = g.expirePendingTransfers({ reason: 'facilitator', force: true });
  assert.ok(n >= 1);
  assert.equal(g.state.requests.find((x) => x.id === r.request.id).status, 'EXPIRED');
});

test('ECO-08 / SEC-03 junk values and inherited keys never reach the state', () => {
  const g = at('R1');
  assert.equal(g.setIntegrity('POW', 'abc'), false);
  assert.equal(g.state.sectors.POW.integrity, 100);
  assert.equal(g.injure('POW', -2), 0);
  assert.equal(g.state.sectors.POW.workforce.injured, 0);
  assert.equal(g.setIntegrity('__proto__', 5), false);
  assert.equal(g.setStatus('constructor', 'DARK'), false);
  assert.equal(({}).integrity, undefined, 'Object.prototype was polluted');
  assert.equal(({}).status, undefined, 'Object.prototype was polluted');
  assert.equal(g.setStatus('POW', 'CRITICAL'), false, 'a derived status was accepted as an override');
});

test('ECO-12 / EVT-02 Transport capacity: values first, deltas after, and DARK approves nothing', () => {
  const g = at('R2');
  g.addEffect({ kind: 'trn_capacity', delta: 1 });
  g.addEffect({ kind: 'trn_capacity', value: 0 });
  assert.equal(g.trnCapacity(), 1, 'the order the effects arrived in changed the answer');
  g.setStatus('TRN', 'DARK');
  assert.equal(g.trnCapacity(), 0);
});

test('ECO-16 the emergency valve is the approval beyond the limit', () => {
  const g = at('R2');
  const r = g.requestTransfer({ from: 'WTR', to: 'POW', resource: 'water', amount: 1, by: 'POW' });
  const f = g.fulfillRequest(r.request.id, { by: 'WTR' });
  g.confirmChit(f.transfer.id, true, { by: 'TRN' });
  assert.equal(g.useEmergencyMovement(f.transfer.id, { by: 'TRN' }).reason, 'regular_approvals_left');
  assert.equal(Math.round(g.state.sectors.TRN.integrity), 100);
});

// -- AGR ---------------------------------------------------------------------------------------------

test('AGR-01 DEPLOY THE REMEDIATION CREW names the sector it healed', () => {
  const g = at('R3');
  g.setIntegrity('MED', 40); g.setIntegrity('WTR', 50);
  deal(g, 'AGR_CRISIS_RESPONSE');
  const r = g.agrActivate('AGR_CRISIS_RESPONSE', { by: 'AGR' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(g.state.sectors.MED.integrity, 60);
  assert.ok(r.summary.MED, 'the healed sector is missing from the result');
  assert.ok(!r.summary.WTR, 'the result credited the sector that is lowest now');
  assert.ok(notices(g, 'MED').some((t) => /REMEDIATION CREW/.test(t)));
  assert.ok(!notices(g, 'WTR').some((t) => /REMEDIATION CREW/.test(t)));
});

test('AGR-02 before trade-offs switch on, no table is told about a cost', () => {
  const g = at('R1');
  deal(g, 'AGR_EMERGENCY_STOCKPILE');
  const r = g.agrActivate('AGR_EMERGENCY_STOCKPILE', { by: 'AGR' });
  assert.equal(r.ok, true, r.reason);
  for (const s of ['POW', 'WTR', 'MED', 'TRN', 'COM']) assert.equal(notices(g, s).length, 0, `${s} was told about a cost never collected`);
});

test('AGR-03 a dark Agriculture plays no card', () => {
  const g = at('R2');
  g.setIntegrity('AGR', 0);
  deal(g, 'AGR_POWER_SURGE');
  assert.equal(g.agrActivate('AGR_POWER_SURGE', { by: 'AGR', target: { sector: 'POW' } }).reason, 'sector_dark');
});

test('AGR-05 no card sits in every hand from Round 3 to Round 7', () => {
  let always = 0;
  for (let seed = 0; seed < 40; seed += 1) {
    const g = newGame({ runId: `draw-${seed}` });
    g.clock('start');
    const seen = [];
    for (let n = 1; n <= 7; n += 1) { g.activateRound(`R${n}`); g.clock('start'); if (n >= 3) seen.push(g.state.agr.offered); }
    if (seen.every((h) => h.includes('AGR_WATER_RESERVE'))) always += 1;
  }
  assert.equal(always, 0, 'DIVERT THE IRRIGATION HEADER was in every late hand');
});

test('AGR-13 a superseded notice is not brought back when a newer one expires', () => {
  const g = at('R2');
  g.announce('Old word', { sector: 'POW' });
  deal(g, 'AGR_POWER_SURGE');
  g.agrActivate('AGR_POWER_SURGE', { by: 'AGR', target: { sector: 'POW' } });
  g.activateRound('R3');
  assert.ok(!forSector(g, 'POW').announcements.some((a) => a.text === 'Old word'));
});

// -- false telemetry ------------------------------------------------------------------------------

test('FT-01 a cancelled false alert leaves nothing on the target\'s console', () => {
  const g = at('R2');
  const fired = g.fireFalseAlert({ sector: 'WTR', template: 'F-702' });
  assert.equal(fired.ok, true, fired.reason);
  const id = fired.alert.id;
  g.announce('about it', { sector: 'WTR' });
  g.state.announcements[0].about = id;
  assert.equal(g.falseAlertCancel(id).ok, true);
  assert.equal(notices(g, 'WTR').length, 0);
});

// -- content and persistence --------------------------------------------------------------------------

test('CNT-12 a fault lands only on the sector whose binder holds it', () => {
  const g = at('R1');
  assert.equal(g.fireFault('F-101', 'WTR').reason, 'wrong_sector_for_fault');
});

test('PER-02 a SETTINGS change to production replaces the map across a keep-scenario reset', () => {
  const g = at('R1');
  assert.equal(g.patchSectorConfig('POW', { production: { water: 1 } }), true);
  const library = new ScenarioLibrary({ rounds, content: loadContent() });
  g.reset('next', { scenario: g.refreshedScenario(library.resolve('haven9-standard')), keepSectorPatches: true });
  assert.deepEqual(g.scenario.sectors.POW.production, { water: 1 });
});

// -- part 2: content, kit, analytics, persistence, the wall --------------------------------------------

const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');

test('CNT-02 a generated fault whose code is taken stops the boot instead of vanishing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undercity-collide-'));
  for (const f of fs.readdirSync(path.join(ROOT, 'content'))) fs.copyFileSync(path.join(ROOT, 'content', f), path.join(dir, f));
  const late = JSON.parse(fs.readFileSync(path.join(dir, 'faults.late-shift.json'), 'utf8'));
  late.faults[0].code = 'F-101';   // a workbook fault's code
  fs.writeFileSync(path.join(dir, 'faults.late-shift.json'), JSON.stringify(late));
  const { loadContent: load } = require('../lib/content');
  assert.throws(() => load(dir), /F-101/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CNT-01 the kit manifest fingerprints every content file the server checks, and counts all sixty faults', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'kit', 'MANIFEST.json'), 'utf8'));
  const { CONTENT_FILES } = require('../lib/kit');
  assert.deepEqual(Object.keys(manifest.sources.content).sort(), [...CONTENT_FILES].sort());
  assert.equal(manifest.counts.faults, 60);
});

test('ANA-01 / ANA-02 the debrief counts transfers, and the run totals carry every round figure', () => {
  const { analyse } = require('../lib/analytics');
  const at2 = (ev, extra = {}) => JSON.stringify({ t: new Date().toISOString(), ev, round: 'R3', ...extra });
  const text = [
    at2('run_reset', { run_id: 'x' }),
    at2('transfer_created', { id: 'T-1', from: 'WTR', to: 'POW', resource: 'water', amount: 1 }),
    at2('city_event_activated', { event_id: 'TUNNEL_NETWORK_DAMAGE' }),
  ].join('\n');
  const d = analyse(text);
  assert.equal(d.comparison.R3.transfers, 1, 'a delivered transfer counted as 0');
  assert.equal(d.rounds.R3.city_events, 1);
  assert.equal(d.overall.city_events, 1, 'the run total dropped the round City Event');
});

test('PER-03 an unreadable snapshot is set aside and the backup copy is read', () => {
  const { RunLog } = require('../lib/log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undercity-snap-'));
  const log = new RunLog(path.join(dir, 'runlog.jsonl'), path.join(dir, 'snapshot.json'));
  log.writeSnapshot({ state: { run_id: 'first' } });
  log.writeSnapshot({ state: { run_id: 'second' } });   // the first becomes the .bak
  fs.writeFileSync(path.join(dir, 'snapshot.json'), '{"state": {"run_id": "sec');   // a torn write
  const snap = log.readSnapshot();
  assert.equal(snap.state.run_id, 'first', 'the backup was not read');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('snapshot.json.unreadable-')), 'the bad file was not set aside');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('UI-11 the wall\'s City Event wash stops at the sector-status column', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'wall', 'wall.css'), 'utf8');
  assert.match(css, /\.takeover\.city \{[^}]*right: 26%/);
  assert.match(css, /\.main \{[^}]*grid-template-columns: 74fr 26fr/, 'the column split moved; move the wash edge with it');
});
