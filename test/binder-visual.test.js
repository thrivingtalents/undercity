'use strict';
/**
 * TWELVE-PAGE VISUAL BINDERS (2026-12-09).
 *
 * The beginner edition built into "NEW BINDER/" by tools/kit/binder_visual.js
 * and build_binders_visual.js. It re-sets the nine-page binder's rules for a
 * first-time reader; these tests hold it to the same facts:
 *
 *   VB-001  twelve pages, in order, pages 4 and 5 named for the sector
 *   VB-002  every fault card is the nine-page binder's card, unchanged
 *   VB-003  every value, reference and authorisation is the sector's own, unchanged
 *   VB-004  nothing facilitator-only leaks: no real repair code, no stray fault code
 *   VB-005  no trainer is needed, Health is never called Integrity, nothing is left unfilled
 *   VB-006  the shared pages read the same in all six binders
 *   VB-007  the worked examples use the scenario's numbers
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const visual = require(path.join(ROOT, 'tools', 'kit', 'binder_visual.js'));
const compact = require(path.join(ROOT, 'tools', 'kit', 'binder_compact.js'));
const rules = require(path.join(ROOT, 'tools', 'kit', 'binder_rules.js'));
const faultsAll = [
  ...JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'faults.json'), 'utf8')).faults,
  ...JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'faults.reference-chain.json'), 'utf8')).faults,
  ...JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'faults.late-shift.json'), 'utf8')).faults,
];

const CONTENT_PATH = path.join(ROOT, 'build', 'binder_content.json');
const binders = fs.existsSync(CONTENT_PATH) ? JSON.parse(fs.readFileSync(CONTENT_PATH, 'utf8')).binders : null;
const CODES = ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM'];
const needContent = (t) => { if (!binders) { t.skip('build/binder_content.json not built; run npm run kit:content'); return false; } return true; };

const pagesOf = (code) => visual.visualFor(binders[code]);
/** Every string anywhere in a page's blocks, in order. */
function strings(x, out = []) {
  if (typeof x === 'string') out.push(x);
  else if (Array.isArray(x)) x.forEach((y) => strings(y, out));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) if (k !== 't' && k !== 'kind') strings(v, out);
  return out;
}
const textOf = (pg, b, { raw = false } = {}) => strings([pg.title, pg.sub, pg.lead, pg.blocks]).map((s) => (raw ? s : rules.fill(s, b))).join('\n');
const allText = (code) => pagesOf(code).map((pg) => textOf(pg, binders[code])).join('\n');

test('VB-001: twelve pages in order, pages 4 and 5 named for the sector', (t) => {
  if (!needContent(t)) return;
  for (const code of CODES) {
    const pages = pagesOf(code);
    assert.deepEqual(pages.map((p) => p.num), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(pages.map((p) => p.title), Object.values(visual.TITLES));
    assert.equal(pages[3].sub, compact.SECTOR_PAGE_TITLE[code]);
    assert.equal(pages[4].sub, compact.SECTOR_PAGE_TITLE[code]);
    for (const p of pages) assert.ok(p.lead, `${code} page ${p.num} has no lead line`);
  }
});

test('VB-002: every fault card is the nine-page binder\'s card, unchanged', (t) => {
  if (!needContent(t)) return;
  for (const code of CODES) {
    const cardsOf = (pages, i) => pages[i].blocks.find((x) => x.t === 'faultcards').cards;
    const nine = compact.compactFor(binders[code]);
    const twelve = pagesOf(code);
    assert.deepEqual([...cardsOf(twelve, 9), ...cardsOf(twelve, 10)], [...cardsOf(nine, 6), ...cardsOf(nine, 7)], code);
    assert.equal(cardsOf(twelve, 9).length + cardsOf(twelve, 10).length, binders[code].procedures.length);
  }
});

test('VB-003: values, references and the authorisation are the sector\'s own, unchanged', (t) => {
  if (!needContent(t)) return;
  for (const code of CODES) {
    const b = binders[code];
    const spec = pagesOf(code)[11].blocks.filter((x) => x.t === 'spectable');
    const want = [
      ...b.tables.map((tb) => tb.rows.map((r) => [r.label, String(r.value)])),
      ...(b.references && b.references.length ? [b.references.map((r) => [r.name, r.display])] : []),
      [[b.appendix.row_label, String(b.appendix.value)]],
    ];
    assert.deepEqual(spec.map((s) => s.rows), want, code);
  }
});

test('VB-004: nothing facilitator-only leaks into any binder', (t) => {
  if (!needContent(t)) return;
  for (const code of CODES) {
    const text = allText(code);
    for (const f of faultsAll) for (const vc of f.valid_codes || []) assert.ok(!text.includes(vc), `${code} prints code ${vc}`);
    for (const bad of ['discrepanc', 'false alarm', 'answer key', 'Answer Key', 'psycholog', 'observation', 'probe', 'runbook', 'inject', 'debrief', 'tutorial', 'buried']) {
      assert.ok(!text.includes(bad), `${code} mentions "${bad}"`);
    }
    const own = new Set(faultsAll.filter((f) => f.sector === code).map((f) => f.code));
    const esc = new Set(((pagesOf(code)[10].blocks.find((x) => Array.isArray(x.escalate)) || {}).escalate || []).map(([c]) => c));
    for (const m of new Set(text.match(/F-\d{3}/g) || [])) assert.ok(own.has(m) || esc.has(m), `${code} names ${m}`);
  }
});

test('VB-005: no trainer needed, Health never Integrity, nothing left unfilled', (t) => {
  if (!needContent(t)) return;
  for (const code of CODES) {
    const text = allText(code);
    for (const bad of ['facilitator', 'Facilitator', 'Game Master', 'trainer', 'wait for instructions', 'will explain']) assert.ok(!text.includes(bad), `${code}: "${bad}"`);
    assert.match(text, /Nobody will brief you/);
    assert.ok(!/Integrity|INTEGRITY/.test(text), `${code} says Integrity`);
    assert.deepEqual(text.match(/\{[A-Z_]+\}/g) || [], [], `${code} has unfilled placeholders`);
  }
});

test('VB-006: the shared pages read the same in all six binders', (t) => {
  if (!needContent(t)) return;
  const raw = (code, i) => textOf(pagesOf(code)[i], binders[code], { raw: true });
  for (const code of CODES.slice(1)) for (const i of [1, 5, 7]) assert.equal(raw(code, i), raw('POW', i), `${code} page ${i + 1}`);
});

test('VB-007: the worked examples use the scenario\'s numbers', (t) => {
  if (!needContent(t)) return;
  const R = rules.RULES;
  const text = allText('POW');
  const keys = Object.keys(R.upkeep);
  const after = keys.map((k) => `${R.start_inventory[k] - R.upkeep[k]} ${rules.GLYPH[k]} ${rules.RES_NAME[k]}`).join(' + ');
  assert.ok(text.includes(`you now hold ${after}`), 'the paid-upkeep example');
  assert.ok(text.includes(`you lose ${R.upkeep_penalty} Health`), 'the shortfall example');
  const g = R.generator;
  const next = g.levels.find((l) => Number(l.level) === g.start_level + 1);
  assert.ok(text.includes(`GENERATE now gives ${next.output} ⚡ Power`), 'the upgrade example');
  assert.ok(allText('MED').includes(`You have **${R.med_heals}** heals`), 'the healing example');
  assert.ok(allText('TRN').includes(`1 / ${R.trn_approvals} USED`), 'the transfer example');
});
