'use strict';
/**
 * THE CROSSREF WORKBOOK RUNS TO ROUND 7 (2026-12-09).
 *
 * tools/haven-9-crossref-matrix.xlsx lists all sixty faults, Round 0 to
 * Round 7. Rounds 0-4 are its own thirty-six (exported into faults.json);
 * Rounds 5-7 are rows that MIRROR the two generated decks, which carry those
 * twenty-four in full. The exporter writes the mirror into
 * content/faults.json meta.mirrored, and this file holds the workbook and the
 * decks to one answer: the same round, sector, procedure, sources and code.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => require(path.join(ROOT, rel));
const faults = read('content/faults.json');
const decks = [...read('content/faults.reference-chain.json').faults, ...read('content/faults.late-shift.json').faults];

test('the workbook names every round from 0 to 7', () => {
  assert.deepEqual(faults.meta.rounds, ['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']);
  assert.equal(faults.faults.length, 36, 'only the workbook\'s own faults are exported as faults');
  assert.ok(faults.faults.every((f) => ['R0', 'R1', 'R2', 'R3', 'R4'].includes(f.round)));
});

test('Rounds 5-7 in the workbook are exactly the generated decks', () => {
  const mirrored = faults.meta.mirrored;
  assert.equal(mirrored.length, 24);
  assert.deepEqual(mirrored.map((m) => m.code).sort(), decks.map((f) => f.code).sort());
  for (const m of mirrored) {
    const f = decks.find((d) => d.code === m.code);
    assert.equal(m.round, f.round, `${m.code} round`);
    assert.equal(m.sector, f.sector, `${m.code} sector`);
    assert.equal(m.procedure, f.procedure, `${m.code} procedure`);
    assert.deepEqual(m.spec_ids, f.spec_refs.map((r) => r.spec_id), `${m.code} sources`);
    assert.deepEqual([m.valid_code], f.valid_codes, `${m.code}: the workbook's live code and the deck's disagree — re-run the generators, tools/build_crossref.py and the export`);
  }
});

test('Rounds 5-7 are dealt evenly: R5 two per sector, R6 and R7 one', () => {
  const per = { R5: 2, R6: 1, R7: 1 };
  for (const s of ['POW', 'WTR', 'MED', 'TRN', 'AGR', 'COM']) {
    for (const [r, n] of Object.entries(per)) {
      assert.equal(decks.filter((f) => f.sector === s && f.round === r).length, n, `${s} ${r}`);
    }
  }
  const proc = (p) => [...new Set(decks.filter((f) => f.procedure === p).map((f) => f.round))];
  assert.deepEqual(proc('P-07'), ['R5']);
  assert.deepEqual(proc('P-09'), ['R5']);
  assert.deepEqual(proc('P-10'), ['R6']);
  assert.deepEqual(proc('P-08'), ['R7']);
});
