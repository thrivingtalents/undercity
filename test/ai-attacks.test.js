'use strict';
/**
 * AI ATTACKS (2026-12-08). THE AI hunts one sector at a time: the facilitator
 * presses AI ATTACK, every screen is warned, the named sector has warning_s
 * seconds to HIDE or loses health_damage Health. A hidden sector is locked
 * (but not DARK: it keeps its status and owes its upkeep) until it pays to
 * UNHIDE (1 Power, else 2 Water, else 3 Parts, else 5 Health — never down to
 * the DARK floor), another sector RELEASEs it for 1 Power, or a new round
 * starts. Three attacks a round, from Round 2. AI-001 … AI-024.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const { newGame, logEvents, testPort } = require('./helpers');
const { forSector, forControl, forBigscreen } = require('../lib/visibility');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SECTORS = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];
const ALL = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];

/** A run in `round` with its clock running and every table stocked. */
function at(round = 'R2') {
  const g = newGame();
  g.clock('start'); g.tick(1000);
  for (const r of ALL.slice(1, ALL.indexOf(round) + 1)) {
    for (const s of SECTORS) g.setInventory(s, { power: 9, water: 9, parts: 9, med: 9 });
    g.activateRound(r); g.clock('start'); g.tick(1000);
  }
  for (const s of SECTORS) g.setInventory(s, { power: 9, water: 9, parts: 9, med: 9 });
  return g;
}
const health = (g, s) => Math.round(g.state.sectors[s].integrity);
const secs = (g, n) => { for (let i = 0; i < n; i += 1) g.tick(1000); };
const hideFrom = (g, s) => { assert.equal(g.aiLaunch(s).ok, true); assert.equal(g.aiHide(s).ok, true); secs(g, 11); };

// -- the attack -----------------------------------------------------------------------------------------

test('AI-001: the scenario carries the rule — from Round 2, three a round, 10 s, −10 Health, the unhide ladder, 1 Power to release', () => {
  const g = newGame();
  const c = g.aiConfig();
  assert.equal(c.from_round, 'R2');
  assert.equal(c.attacks_per_round, 3);
  assert.equal(c.warning_s, 10);
  assert.equal(c.health_damage, 10);
  assert.deepEqual(c.unhide_costs, [{ power: 1 }, { water: 2 }, { parts: 3 }, { health: 5 }]);
  assert.deepEqual(c.release_cost, { power: 1 });
  const std = JSON.parse(read('config/scenarios/haven9-standard.json'));
  assert.equal(std.defaults.ai_attacks.attacks_per_round, 3, 'the standard scenario states the numbers');
});

test('AI-002: no attack before Round 2, and nothing is spent by the refusal', () => {
  for (const r of ['R0', 'R1']) {
    const g = at(r);
    const res = g.aiLaunch('WTR');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'ai_not_this_round');
    assert.equal(g.state.ai.pending, null);
    assert.equal(g.aiAttacksUsed(), 0);
  }
  assert.equal(at('R2').aiLaunch('WTR').ok, true);
});

test('AI-003: a warning counts down warning_s seconds; a sector that does not hide loses health_damage Health', () => {
  const g = at('R2');
  const res = g.aiLaunch('WTR');
  assert.equal(res.ok, true);
  assert.equal(res.target, 'WTR');
  secs(g, 9);
  assert.ok(g.state.ai.pending, 'still counting at 9 s');
  assert.equal(health(g, 'WTR'), 100);
  secs(g, 2);
  assert.equal(g.state.ai.pending, null);
  assert.equal(health(g, 'WTR'), 90);
  assert.equal(g.state.ai.last.outcome, 'HIT');
  assert.equal(g.state.ai.last.damage, 10);
  const hit = logEvents(g, 'ai_attack_hit');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].target, 'WTR');
  assert.equal(logEvents(g, 'ai_attack_warning').length, 1);
});

test('AI-004: only the named sector may HIDE, only inside its warning; a hidden sector takes no damage', () => {
  const g = at('R2');
  assert.equal(g.aiHide('WTR').reason, 'ai_not_targeted', 'no warning, no hiding');
  g.aiLaunch('WTR');
  assert.equal(g.aiHide('POW').reason, 'ai_not_targeted', 'another sector cannot hide');
  assert.equal(g.aiHide('WTR').ok, true);
  assert.equal(g.aiHide('WTR').reason, 'ai_already_hidden');
  secs(g, 11);
  assert.equal(health(g, 'WTR'), 100);
  assert.equal(g.state.ai.last.outcome, 'HID');
  assert.equal(g.aiHidden('WTR'), true, 'it stays hidden after the AI passes');
  assert.equal(logEvents(g, 'ai_attack_evaded').length, 1);
});

test('AI-005: three attacks a round, one at a time; the count comes back with the next round', () => {
  const g = at('R2');
  assert.equal(g.aiLaunch('POW').ok, true);
  assert.equal(g.aiLaunch('WTR').reason, 'ai_attack_running', 'one warning at a time');
  secs(g, 11);
  assert.equal(g.aiLaunch('WTR').ok, true); secs(g, 11);
  assert.equal(g.aiLaunch('MED').ok, true); secs(g, 11);
  const fourth = g.aiLaunch('TRN');
  assert.equal(fourth.ok, false);
  assert.equal(fourth.reason, 'ai_no_attacks_left');
  assert.equal(g.aiAttacksLeft(), 0);
  g.activateRound('R3'); g.clock('start'); g.tick(1000);
  assert.equal(g.aiAttacksLeft(), 3);
  assert.equal(g.aiLaunch('TRN').ok, true);
});

test('AI-006: the AI never targets a hidden or DARK sector; RANDOM picks among the rest', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  g.setIntegrity('MED', 0);
  assert.equal(g.aiLaunch('WTR').reason, 'ai_target_hidden');
  assert.equal(g.aiLaunch('MED').reason, 'ai_target_unavailable');
  assert.deepEqual(g.aiTargetable().sort(), ['AGR', 'COM', 'POW', 'TRN']);
  for (let i = 0; i < 2; i += 1) {
    const r = g.aiLaunch(null);
    assert.equal(r.ok, true);
    assert.equal(r.picked, 'random');
    assert.ok(['AGR', 'COM', 'POW', 'TRN'].includes(r.target), r.target);
    g.aiCancel();
  }
});

test('AI-007: SESSION PAUSE holds the warning at its exact second; RESUME continues it', () => {
  const g = at('R2');
  g.aiLaunch('POW');
  secs(g, 4);
  g.pause();
  secs(g, 30);
  assert.ok(g.state.ai.pending, 'nothing strikes while the city is frozen');
  assert.equal(Math.round(g.state.ai.pending.remaining_s), 6);
  g.resume();
  secs(g, 5);
  assert.ok(g.state.ai.pending);
  secs(g, 2);
  assert.equal(g.state.ai.pending, null);
  assert.equal(health(g, 'POW'), 90);
});

test('AI-008: CALL OFF ends a warning with no damage and gives the attack back to the round', () => {
  const g = at('R2');
  g.aiLaunch('POW');
  assert.equal(g.aiAttacksLeft(), 2);
  const r = g.aiCancel();
  assert.equal(r.ok, true);
  secs(g, 12);
  assert.equal(health(g, 'POW'), 100);
  assert.equal(g.aiAttacksLeft(), 3);
  assert.equal(logEvents(g, 'ai_attack_cancelled').length, 1);
  assert.equal(g.aiCancel().reason, 'ai_no_attack_running');
});

// -- hidden ---------------------------------------------------------------------------------------------

test('AI-009: hidden is not DARK — the status stays, faults keep decaying, the round upkeep is still charged', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  assert.equal(g.state.sectors.WTR.status, 'ACTIVE');
  assert.notEqual(g.state.sectors.WTR.status, 'DARK');
  g.setInventory('WTR', { power: 9, water: 9, parts: 0, med: 0 });
  g.activateRound('R3');
  const bill = g.state.upkeep_results.R2.WTR;
  assert.equal(bill.upkeep_status, 'PAID', 'the hidden sector paid its upkeep like everyone else');
  assert.equal(g.state.sectors.WTR.inventory.power, 7);
  assert.equal(g.state.sectors.WTR.inventory.water, 8);
});

test('AI-010: UNHIDE pays the first price it can afford — 1 Power, else 2 Water, else 3 Parts, else 5 Health', () => {
  const cases = [
    [{ power: 1, water: 9, parts: 9, med: 0 }, { power: 0, water: 9, parts: 9 }, 100],
    [{ power: 0, water: 2, parts: 9, med: 0 }, { power: 0, water: 0, parts: 9 }, 100],
    [{ power: 0, water: 1, parts: 3, med: 0 }, { power: 0, water: 1, parts: 0 }, 100],
    [{ power: 0, water: 1, parts: 2, med: 0 }, { power: 0, water: 1, parts: 2 }, 95],
  ];
  for (const [stock, after, hp] of cases) {
    const g = at('R2');
    hideFrom(g, 'WTR');
    g.setInventory('WTR', stock);
    const r = g.aiUnhide('WTR');
    assert.equal(r.ok, true, JSON.stringify(stock));
    assert.equal(g.aiHidden('WTR'), false);
    for (const [k, v] of Object.entries(after)) assert.equal(g.state.sectors.WTR.inventory[k], v, `${JSON.stringify(stock)} ${k}`);
    assert.equal(health(g, 'WTR'), hp);
    assert.equal(logEvents(g, 'ai_unhide').length, 1);
  }
});

test('AI-011: the Health price is refused when it would reach the DARK floor — then only a rescue (or the next round) gets it out', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  g.setInventory('WTR', { power: 0, water: 0, parts: 0, med: 0 });
  g.setIntegrity('WTR', 5);
  const offer = g.aiUnhideOffer('WTR');
  assert.equal(offer.price, null);
  assert.equal(offer.reason, 'cannot_afford_unhide');
  const r = g.aiUnhide('WTR');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'cannot_afford_unhide');
  assert.equal(health(g, 'WTR'), 5, 'nothing was taken');
  assert.equal(g.aiHidden('WTR'), true);
  g.setIntegrity('WTR', 6);
  assert.deepEqual(g.aiUnhideOffer('WTR').price, { health: 5 }, 'at 6 it can pay 5 and stay at 1');
});

test('AI-012: a sector cannot UNHIDE while the AI is still coming for it', () => {
  const g = at('R2');
  g.aiLaunch('WTR');
  g.aiHide('WTR');
  assert.equal(g.aiUnhide('WTR').reason, 'ai_still_coming');
  secs(g, 11);
  assert.equal(g.aiUnhide('WTR').ok, true);
});

test('AI-013: RELEASE — another sector pays 1 Power from its own stock and the hidden one is out', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  const wtrBefore = { ...g.state.sectors.WTR.inventory };
  const r = g.aiRelease('WTR', { rescuer: 'MED', by: 'MED' });
  assert.equal(r.ok, true);
  assert.equal(g.aiHidden('WTR'), false);
  assert.equal(g.state.sectors.MED.inventory.power, 8);
  assert.deepEqual(g.state.sectors.WTR.inventory, wtrBefore, 'the rescued sector pays nothing');
  const log = logEvents(g, 'ai_release');
  assert.equal(log.length, 1);
  assert.equal(log[0].payer, 'MED');
  assert.equal(log[0].sector, 'WTR');
});

test('AI-014: RELEASE is refused for a sector that is not hiding, for yourself, by a hidden or broke rescuer', () => {
  const g = at('R2');
  assert.equal(g.aiRelease('WTR', { rescuer: 'MED' }).reason, 'ai_not_hidden');
  hideFrom(g, 'WTR');
  assert.equal(g.aiRelease('WTR', { rescuer: 'WTR' }).reason, 'ai_release_self');
  g.setInventory('MED', { power: 0, water: 9, parts: 9, med: 9 });
  assert.equal(g.aiRelease('WTR', { rescuer: 'MED' }).reason, 'cannot_afford_release');
  hideFrom(g, 'POW');
  assert.equal(g.aiRelease('WTR', { rescuer: 'POW' }).reason, 'sector_hidden');
  assert.equal(g.aiHidden('WTR'), true);
  assert.equal(g.state.sectors.MED.inventory.water, 9, 'a refusal takes nothing');
});

test('AI-015: a new round releases every hidden sector free, and calls off a warning still running', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  hideFrom(g, 'POW');
  g.aiLaunch('MED');
  const before = { ...g.state.sectors.WTR.inventory };
  g.activateRound('R3');
  assert.equal(g.aiHidden('WTR'), false);
  assert.equal(g.aiHidden('POW'), false);
  assert.equal(g.state.ai.pending, null);
  secs(g, 12);
  assert.equal(health(g, 'MED'), 100, 'the called-off attack never lands');
  assert.equal(g.state.sectors.WTR.inventory.parts, before.parts);
  assert.equal(logEvents(g, 'ai_hidden_cleared').filter((e) => e.kind === 'round_release').length, 2);
});

test('AI-016: the facilitator can release a hidden sector for free', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  const stock = { ...g.state.sectors.WTR.inventory };
  assert.equal(g.aiFacilitatorRelease('WTR').ok, true);
  assert.equal(g.aiHidden('WTR'), false);
  assert.deepEqual(g.state.sectors.WTR.inventory, stock);
  assert.equal(g.aiFacilitatorRelease('WTR').reason, 'ai_not_hidden');
});

test('AI-017: a hidden sector that goes DARK stops hiding — DARK has its own curtain and its own way back', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  g.setIntegrity('WTR', 0);
  g.tick(1000);
  assert.equal(g.state.sectors.WTR.status, 'DARK');
  assert.equal(g.aiHidden('WTR'), false);
  assert.equal(g.state.ai.hidden.WTR, undefined);
});

test('AI-018: END SIMULATION refuses an attack', () => {
  const g = at('R2');
  g.endSimulation();
  assert.equal(g.aiLaunch('WTR').reason, 'run_ended');
});

test('AI-019: a snapshot from before AI ATTACKS restores without it and works', () => {
  const g = at('R2');
  delete g.state.ai;
  assert.equal(g.aiHidden('WTR'), false);
  assert.equal(g.aiLaunch('WTR').ok, true);
  assert.ok(g.state.ai.pending);
});

test('AI-020: switching ai_attacks off refuses every AI action', () => {
  const g = at('R2');
  g.patchConfig({ ai_attacks: { enabled: false } });
  assert.equal(g.aiLaunch('WTR').reason, 'ai_disabled');
  assert.equal(forSector(g, 'WTR').ai.enabled, false);
  assert.equal(forControl(g).ai_attacks.enabled, false);
});

// -- what each screen is told -----------------------------------------------------------------------------

test('AI-021: every frame carries the warning; the target is told it can HIDE, nobody else is', () => {
  const g = at('R2');
  g.aiLaunch('WTR');
  const wtr = forSector(g, 'WTR').ai;
  const pow = forSector(g, 'POW').ai;
  const wall = forBigscreen(g).ai;
  for (const v of [wtr, pow, wall]) {
    assert.equal(v.pending.target, 'WTR');
    assert.equal(v.pending.remaining_s, 10);
    assert.ok(v.pending.running);
    assert.ok(Number.isFinite(v.pending.target_end_at));
  }
  assert.equal(wtr.mine.targeted, true);
  assert.equal(wtr.mine.can_hide, true);
  assert.equal(pow.mine.targeted, false);
  assert.equal(pow.mine.can_hide, false);
  assert.equal(wall.mine, undefined, 'the wall has no table of its own');
  // nothing about anyone's stock reaches the wall through the AI block
  assert.ok(!/inventory/.test(JSON.stringify(wall)));
});

test('AI-022: a hidden sector sees its price; the others see it hiding, with RELEASE and its price', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  g.setInventory('WTR', { power: 0, water: 5, parts: 0, med: 0 });
  const wtr = forSector(g, 'WTR').ai;
  assert.equal(wtr.mine.hidden, true);
  assert.equal(wtr.mine.can_unhide, true);
  assert.equal(wtr.mine.unhide_text, '2 WATER');
  const med = forSector(g, 'MED').ai;
  assert.deepEqual(med.hidden, ['WTR']);
  assert.equal(med.release_text, '1 POWER');
  assert.equal(med.mine.can_release, true);
  assert.deepEqual(forBigscreen(g).ai.hidden, ['WTR']);
});

test('AI-023: the control frame — attacks left, the warning, who is hiding and what it costs, the history; NEEDS ATTENTION names them', () => {
  const g = at('R2');
  hideFrom(g, 'WTR');
  g.aiLaunch('POW');
  const v = forControl(g).ai_attacks;
  assert.equal(v.enabled, true);
  assert.equal(v.round_allowed, true);
  assert.equal(v.used, 2);
  assert.equal(v.left, 1);
  assert.equal(v.pending.target, 'POW');
  assert.equal(v.hidden.length, 1);
  assert.equal(v.hidden[0].code, 'WTR');
  assert.equal(v.hidden[0].unhide, '1 POWER');
  assert.ok(v.history.some((h) => h.kind === 'attack' && h.outcome === 'HID'));
  const attn = forControl(g).needs_attention;
  assert.ok(attn.some((a) => a.kind === 'ai' && /POW/.test(a.text)));
  assert.ok(attn.some((a) => a.kind === 'ai_hidden' && /WTR/.test(a.text)));
});

test('AI-024: the screens are wired — control tab and quick action, console HIDE / UNHIDE / RELEASE, wall warning and HIDING card', () => {
  const html = read('public/control/index.html');
  const js = read('public/control/control.js');
  assert.ok(html.includes('data-sub="ai">AI ATTACKS<'));
  for (const id of ['ai-target', 'ai-fire', 'ai-live', 'ai-hidden', 'ai-history', 'btn-ai-quick']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(/type: 'ai_attack'/.test(js) && /type: 'ai_attack_cancel'/.test(js) && /type: 'ai_release_sector'/.test(js));
  const sh = read('public/sector/index.html');
  const sj = read('public/sector/sector.js');
  for (const id of ['ai-warn', 'ai-target', 'ai-hide-btn', 'ai-hidden', 'ai-unhide-btn', 'banner-ai-hidden', 'ai-result']) assert.ok(sh.includes(`id="${id}"`), id);
  assert.ok(/type: 'ai_hide'/.test(sj) && /type: 'ai_unhide'/.test(sj) && /type: 'ai_release', target/.test(sj));
  const wh = read('public/wall/index.html');
  const wj = read('public/wall/wall.js');
  assert.ok(wh.includes('id="ai-takeover"'));
  assert.ok(/function renderAi/.test(wj) && /aiHidden/.test(wj));
});

// -- the router: over real websockets ---------------------------------------------------------------------

const PORT = testPort(3226);
const TOKEN = 'test-token';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function client(hello) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}`);
    const api = { ws, state: null, messages: [], say: (m) => ws.send(JSON.stringify(m)) };
    const timer = setTimeout(() => reject(new Error(`${hello.role} never welcomed`)), 5000);
    ws.on('open', () => ws.send(JSON.stringify(hello)));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      api.messages.push(msg);
      if (msg.type === 'state') api.state = msg;
      if (api.state) { clearTimeout(timer); resolve(api); }
    });
    ws.on('error', reject);
  });
}
const lastOf = (c, type) => [...c.messages].reverse().find((m) => m.type === type);

test('AI-025: over the wire — HIDE from the target only, a hidden console is locked but for UNHIDE, RELEASE names the target', async (t) => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'undercity-ai-'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), FACILITATOR_TOKEN: TOKEN, RESUME: '0', MODE: 'lan',
      RUNLOG_PATH: path.join(runDir, 'runlog.jsonl'), SNAPSHOT_PATH: path.join(runDir, 'snapshot.json'), DATA_DIR: path.join(runDir, 'data'),
    },
    stdio: 'ignore',
  });
  const clients = [];
  t.after(() => {
    for (const c of clients) { try { c.ws.terminate(); } catch { /* gone */ } }
    server.kill();
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  let up = false;
  for (let i = 0; i < 40 && !up; i += 1) {
    try { const probe = await client({ type: 'hello', role: 'bigscreen' }); probe.ws.terminate(); up = true; } catch { await wait(250); }
  }
  assert.ok(up, 'server never came up');

  const control = await client({ type: 'hello', role: 'control', token: TOKEN }); clients.push(control);
  const wtr = await client({ type: 'hello', role: 'sector', sector: 'WTR' }); clients.push(wtr);
  const pow = await client({ type: 'hello', role: 'sector', sector: 'POW' }); clients.push(pow);
  control.say({ type: 'reset_run', run_id: 'ai-run', confirm: true });
  await wait(200);
  control.say({ type: 'set_round', round: 'R2' });
  control.say({ type: 'clock', action: 'start' });
  await wait(200);

  control.say({ type: 'ai_attack', target: 'WTR' });
  await wait(300);
  assert.equal(lastOf(control, 'ai_result').ok, true);
  assert.equal(pow.state.ai.pending.target, 'WTR', 'the other table is warned');

  pow.say({ type: 'ai_hide' });
  await wait(200);
  assert.equal(lastOf(pow, 'ai_result').reason, 'ai_not_targeted');

  wtr.say({ type: 'ai_hide' });
  await wait(200);
  assert.equal(lastOf(wtr, 'ai_result').ok, true);
  assert.equal(wtr.state.ai.mine.hidden, true);

  // Locked: a request is refused at the router; UNHIDE is let through (and refused only because the AI is still coming).
  wtr.say({ type: 'transfer_request', from: 'POW', to: 'WTR', resource: 'power', amount: 1 });
  await wait(200);
  const err = lastOf(wtr, 'error');
  assert.equal(err.reason, 'sector_hidden');
  assert.equal(err.got, 'transfer_request');
  wtr.say({ type: 'ai_unhide' });
  await wait(200);
  assert.equal(lastOf(wtr, 'ai_result').reason, 'ai_still_coming');

  // RELEASE with `sector` naming the other table is refused upstream; with `target` it is the rescue.
  await wait(10500);
  pow.say({ type: 'ai_release', sector: 'WTR' });
  await wait(200);
  assert.equal(lastOf(pow, 'error').reason, 'wrong_sector');
  pow.say({ type: 'ai_release', target: 'WTR' });
  await wait(300);
  const rel = lastOf(pow, 'ai_result');
  assert.equal(rel.ok, true, JSON.stringify(rel));
  assert.equal(rel.rescuer, 'POW');
  assert.equal(wtr.state.ai.mine.hidden, false);
});
