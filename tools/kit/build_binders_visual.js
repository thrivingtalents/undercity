// HAVEN-9 — the twelve-page VISUAL binder renderer (2026-12-09).
// Reads binder_content.json -> six twelve-page A4 DOCX binders in "NEW BINDER/".
// Run: node tools/kit/build_binders_visual.js [binder_content.json] [outdir] [--only POW] [--mono]
//
// The pages are built by binder_visual.js; this file owns the look. It is a
// sibling of build_binders.js (the nine-page kit) and shares none of its
// output: the kit/ folder is not touched. What changes from the nine-page
// look: a coloured page band with a big page number, pictures built from
// table cells (the six-sector map, the console map, the round loop, the
// Health ladder, the generator ladder, the trading swim-lane), worked
// EXAMPLE boxes and TIP lines. Every page still starts on a fresh leaf and
// the plan is written to build/new_binder_pages.json for the page check.

const fs = require("fs");
const path = require("path");
const {
  Document, Packer, Paragraph, TextRun: BaseRun, Table, TableRow, TableCell,
  WidthType, ShadingType, AlignmentType, BorderStyle,
  Header, Footer, PageNumber, VerticalAlign, TabStopType,
} = require("docx");

/**
 * Every type size on these pages is written at the nine-page binder's scale
 * and set SCALE larger here, so a beginner reads it at arm's length. A run
 * marked `fixed` keeps its size exactly (the page title, which the page
 * check finds by its size).
 */
const SCALE = 1.12;
class TextRun extends BaseRun {
  constructor(o) {
    if (o && typeof o === "object") {
      const { fixed, ...rest } = o;
      if (rest.size && !fixed) rest.size = Math.round(rest.size * SCALE);
      super(rest);
    } else super(o);
  }
}
const visual = require("./binder_visual");
const { fill } = require("./binder_rules");
const P = require("./palette").from(process.argv);

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const positional = argv.filter((a, i) => !a.startsWith("--") && (i === 0 || !argv[i - 1].startsWith("--")));
const SRC = positional[0] || "build/binder_content.json";
const OUTDIR = positional[1] || "NEW BINDER";
const ONLY = (flag("--only") || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const data = JSON.parse(fs.readFileSync(SRC, "utf8"));

// ---------------------------------------------------------------- the system

const MARGIN = { top: 1000, bottom: 1000, left: 1100, right: 1100 };
const W = 11906 - MARGIN.left - MARGIN.right;
const { INK, MUTED, RULE, WARN: WARN_RED, AMBER } = P;
const WHITE = "FFFFFF";
const GREEN = P.mono ? "000000" : "2E7D32";
/** body, small, label, heading, page title (15 pt: the page check reads it), page number, fault code */
const SIZE = { body: 19, small: 17, label: 14, h2: 22, title: 36, num: 44, code: 26 };
const LINE = 245;

const col = (hex) => P.sector(hex);
/** The sector colour darkened: behind white text, and as coloured text on white, so yellow and grey stay readable. */
function deep(hex) {
  if (P.mono) return "000000";
  const n = parseInt(hex, 16);
  const d = (v) => Math.round(v * 0.68).toString(16).padStart(2, "0");
  return `${d((n >> 16) & 255)}${d((n >> 8) & 255)}${d(n & 255)}`.toUpperCase();
}
/** A light wash of the sector colour; grey bands in black and white. */
const wash = (hex, amt = 0.88) => (P.mono ? (amt >= 0.85 ? "F2F2F2" : amt >= 0.7 ? "E6E6E6" : "D9D9D9") : P.tint(hex, amt));

const NONE = { style: BorderStyle.NONE, size: 0, color: "auto" };
const noBorders = { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE };
const cellNone = { top: NONE, bottom: NONE, left: NONE, right: NONE };
/**
 * Thin rules, table dividers, frames and separators. In colour: 0.5 pt light
 * grey. In black and white: 0.75 pt solid black, because a monochrome printer
 * draws grey as a dot pattern and a hairline that thin breaks up or vanishes
 * on paper (seen on a printout, 2026-12-09).
 */
const RULE_COL = P.mono ? "000000" : RULE;
const RULE_W = P.mono ? 6 : 4;
const hairline = { style: BorderStyle.SINGLE, size: RULE_W, color: RULE_COL };
const dividers = { top: NONE, bottom: hairline, left: NONE, right: NONE, insideHorizontal: hairline, insideVertical: NONE };
const line = (color, size = 6, style = BorderStyle.SINGLE) => ({ style, size, color });
const frame = (color, size = 6) => ({ top: line(color, size), bottom: line(color, size), left: line(color, size), right: line(color, size) });

// Glyphs: the resource emoji keep the colour emoji font in colour; every
// symbol is set in Segoe UI Symbol in black and white (and the drawing
// symbols always, since Arial has none of them).
const EMOJI = /^[⚡💧🔧⚕👤⚠✋🔍]$/u;
const GLYPH_SPLIT = /([⚡💧🔧⚕👤⚠✋🔍✓✗↻★⇄✎➜♥①②③④⑤])/u;
const glyphFont = (g) => (P.mono || !EMOJI.test(g) ? "Segoe UI Symbol" : undefined);

const mono = (text, opts = {}) => new TextRun({ text, font: "Courier New", size: SIZE.body, color: INK, ...opts });
const body = (text, opts = {}) => new TextRun({ text, font: "Arial", size: SIZE.body, color: INK, ...opts });

function plain(s, o) {
  return String(s).split(GLYPH_SPLIT).filter((x) => x.length).map((seg) => {
    if (GLYPH_SPLIT.test(seg) && seg.length <= 2) {
      const f = glyphFont(seg);
      return body(seg, f ? { ...o, font: f } : o);
    }
    return body(seg, o);
  });
}

/** **bold** and `mono` inline markup. */
function runs(text, opts = {}) {
  const out = [];
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter((s) => s.length);
  for (const part of parts) {
    if (part.startsWith("**") && part.endsWith("**")) out.push(...plain(part.slice(2, -2), { ...opts, bold: true }));
    else if (part.startsWith("`") && part.endsWith("`")) out.push(mono(part.slice(1, -1), { ...opts, size: opts.size || SIZE.body }));
    else out.push(...plain(part, opts));
  }
  return out;
}

function stepRuns(text, opts = {}) {
  const s = String(text);
  const m = /^([A-Z][A-Z]{2,}(?: [A-Z][A-Z]{2,})?)(?=[ ,.:;])/.exec(s);
  if (!m || s.startsWith("**")) return runs(s, opts);
  return [...runs(`**${m[1]}**`, opts), ...runs(s.slice(m[1].length), opts)];
}

const para = (children, { after = 100, before = 0, line: ln = LINE, keepNext = false, keepLines = false, indent, alignment, border, tabStops, shading } = {}) =>
  new Paragraph({ children: Array.isArray(children) ? children : [children], spacing: { before, after, line: ln, lineRule: "auto" }, keepNext, keepLines, indent, alignment, border, tabStops, shading });

const pageStart = () => new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0, line: 20 }, children: [new TextRun({ text: "", size: 2 })] });
const gap = (after = 100) => Object.assign(new Paragraph({ children: [new TextRun({ text: "", size: 2 })], spacing: { before: 0, after, line: 20 } }), { __gap: true });
const rule = (color = RULE_COL, { before = 40, after = 100, size = RULE_W } = {}) =>
  Object.assign(new Paragraph({ spacing: { before, after, line: 20 }, border: { bottom: { style: BorderStyle.SINGLE, size, color } }, children: [new TextRun({ text: "", size: 2 })] }), { __gap: true });

function fit(widths, total = W) {
  const sum = widths.reduce((a, b) => a + b, 0);
  const out = widths.map((w) => Math.floor((w * total) / sum));
  out[out.length - 1] += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/** A cell holding paragraphs; `kids` may be strings (rendered with runs) or Paragraph/Table objects. */
function box(kids, { width, fill: shade, borders = cellNone, margins = { top: 60, bottom: 60, left: 100, right: 100 }, valign = VerticalAlign.TOP, span, rowSpan } = {}) {
  return new TableCell({
    width: { size: width, type: WidthType.DXA }, verticalAlign: valign, columnSpan: span, rowSpan,
    shading: shade ? { type: ShadingType.CLEAR, fill: shade, color: "auto" } : undefined,
    margins, borders, children: kids,
  });
}
const grid = (rows, widths, borders = noBorders) => new Table({ columnWidths: widths, width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA }, borders, rows });
const row = (cells, { cantSplit = true, header = false } = {}) => new TableRow({ cantSplit, tableHeader: header, children: cells });

// ---------------------------------------------------------------- page furniture

/** The page band: a big number on the sector colour, the title on a light wash of it, the sector name above the title. */
function pageHead(pg, b) {
  const c = b.colour;
  const NUMW = 1100;
  const numCell = box([para([new TextRun({ text: String(pg.num), font: "Arial", size: SIZE.num, bold: true, color: WHITE })], { after: 0, alignment: AlignmentType.CENTER })],
    { width: NUMW, fill: deep(c), valign: VerticalAlign.CENTER, margins: { top: 60, bottom: 60, left: 60, right: 60 } });
  const titleCell = box([
    para([new TextRun({ text: `${b.code} · ${b.name.toUpperCase()}${pg.sub ? `  ·  ${fill(pg.sub, b)}` : ""}`, font: "Arial", size: 14, bold: true, color: deep(c), characterSpacing: 30 })], { after: 20 }),
    para([new TextRun({ text: fill(pg.title, b), font: "Arial", size: SIZE.title, bold: true, color: INK, fixed: true })], { after: 0 }),
  ], { width: W - NUMW, fill: wash(c, 0.86), valign: VerticalAlign.CENTER, margins: { top: 80, bottom: 80, left: 200, right: 120 } });
  const out = [grid([row([numCell, titleCell])], [NUMW, W - NUMW])];
  if (pg.lead) out.push(para(runs(fill(pg.lead, b), { size: 18, italics: true, color: MUTED }), { before: 80, after: 120 }));
  else out.push(gap(120));
  return out;
}

/** Section heading: a small square in the sector colour, then bold words. */
function headingBlock(text, colour) {
  return para([
    new TextRun({ text: "■ ", font: "Segoe UI Symbol", size: 20, color: deep(colour) }),
    ...runs(text, { size: SIZE.h2, bold: true }),
  ], { before: 140, after: 60, keepNext: true });
}

/** Numbered steps: the number in a filled circle-like run on the sector colour. */
function stepsBlock(items, colour, { tight = false } = {}) {
  return items.map((text, i) => para(
    [new TextRun({ text: ` ${i + 1} `, font: "Arial", size: SIZE.small, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: deep(colour), color: "auto" } }), new TextRun({ text: "\t", size: SIZE.body }), ...stepRuns(text, { size: tight ? SIZE.small + 1 : SIZE.body })],
    { after: tight ? 50 : 80, indent: { left: 440, hanging: 440 }, tabStops: [{ type: TabStopType.LEFT, position: 440 }], keepLines: true },
  ));
}

function listBlock(items, colour, { tight = false, small = false } = {}) {
  const size = small ? SIZE.small : SIZE.body;
  return items.map((text) => para(
    [new TextRun({ text: "●", font: "Segoe UI Symbol", size: 12, color: deep(colour) }), new TextRun({ text: "\t", size }), ...runs(text, { size })],
    { after: tight ? 40 : 70, indent: { left: 280, hanging: 280 }, tabStops: [{ type: TabStopType.LEFT, position: 280 }], keepLines: true },
  ));
}

/** Status words get their own colour chip in the first column. */
const STATUS_FILL = P.mono
  ? { STABLE: ["F2F2F2", INK], DEGRADED: ["D9D9D9", INK], CRITICAL: ["808080", WHITE], DARK: ["000000", WHITE], BROWNOUT: ["E6E6E6", INK] }
  : { STABLE: ["DCEFDD", "1B5E20"], DEGRADED: ["FFF0C2", "7A5200"], CRITICAL: ["F9D3CF", "A00000"], DARK: ["1A1A1A", WHITE], BROWNOUT: ["E9E1F3", "4A2C6E"] };

function tableBlock(head, rows, declared, colour, { small = false, boldFirst = false, dense = false, statusChips = false, warnRows = false } = {}) {
  const widths = fit(declared);
  const size = dense ? 16 : small ? SIZE.small : SIZE.body;
  const pad = dense ? 30 : 50;
  const headFill = deep(colour);
  const out = [row(head.map((h, i) => box([para(runs(h, { size: 15, bold: true, color: WHITE }), { after: 0 })], { width: widths[i], fill: headFill, margins: { top: 40, bottom: 40, left: 80, right: 80 } })), { header: true })];
  rows.forEach((r, ri) => {
    const warn = warnRows && /^⚠/.test(r[0]);
    out.push(row(r.map((c, i) => {
      const chip = statusChips && i === 0 ? STATUS_FILL[c] : null;
      const shade = chip ? chip[0] : warn ? (P.mono ? "E6E6E6" : "FBE9E7") : ri % 2 ? (P.mono ? "F7F7F7" : wash(colour, 0.95)) : null;
      return box([para(runs(c, { size, bold: (boldFirst && i === 0) || !!chip, color: chip ? chip[1] : INK }), { after: 0 })],
        { width: widths[i], fill: shade, margins: { top: pad, bottom: pad, left: 80, right: 80 } });
    })));
  });
  return grid(out, widths, dividers);
}

function kvBlock(rows, colour, { keyWidth = 2400, small = false } = {}) {
  const size = small ? SIZE.small : SIZE.body;
  return grid(rows.map(([k, v]) => row([
    box([para(runs(k, { size: SIZE.small, bold: true, color: deep(colour) }), { after: 0 })], { width: keyWidth, fill: wash(colour, 0.92), margins: { top: 50, bottom: 50, left: 100, right: 100 } }),
    box([para(runs(v, { size }), { after: 0 })], { width: W - keyWidth, margins: { top: 50, bottom: 50, left: 120, right: 80 } }),
  ])), [keyWidth, W - keyWidth], dividers);
}

/** Boxes: a coloured label tab, a bold title, plain lines, on a light wash, with a thick left bar. */
const BOX_STYLE = {
  GOAL: (c) => ({ bar: col(c), label: "★ YOUR GOAL", fill: wash(c, 0.9) }),
  ACTION: (c) => ({ bar: col(c), label: "★ YOUR MAIN ACTION", fill: wash(c, 0.9) }),
  WARNING: () => ({ bar: WARN_RED, label: "⚠ WARNING", fill: P.mono ? "E6E6E6" : "FBE9E7" }),
  REMEMBER: () => ({ bar: P.mono ? INK : AMBER, label: "REMEMBER", fill: P.mono ? "F2F2F2" : "FFF4D6" }),
};
function boxBlock(kind, title, lines, colour) {
  const st = (BOX_STYLE[kind] || BOX_STYLE.REMEMBER)(colour);
  const kids = [
    para([new TextRun({ text: st.label, font: "Arial", size: SIZE.label, bold: true, color: kind === "GOAL" || kind === "ACTION" ? deep(colour) : (P.mono ? INK : st.bar), characterSpacing: 40 })], { after: 20, keepNext: true }),
    para(runs(title, { size: SIZE.h2, bold: true }), { after: 50, keepNext: true }),
    ...lines.map((l, i) => para(runs(l, { size: SIZE.small + 1 }), { after: i === lines.length - 1 ? 0 : 50 })),
  ];
  return grid([row([box(kids, { width: W, fill: st.fill, borders: { ...cellNone, left: line(st.bar, 36) }, margins: { top: 80, bottom: 80, left: 220, right: 160 } })])], [W]);
}

/** EXAMPLE: a dashed frame, a label, numbered lines — the rule played out with real numbers. */
function exampleBlock(title, lines, colour) {
  const edge = deep(colour);
  const kids = [
    para([
      new TextRun({ text: " EXAMPLE ", font: "Arial", size: SIZE.label, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: P.mono ? "000000" : edge, color: "auto" }, characterSpacing: 30 }),
      new TextRun({ text: "  ", size: SIZE.body }),
      ...runs(title, { size: SIZE.body, bold: true }),
    ], { after: 60, keepNext: true }),
    ...lines.map((l, i) => para(
      [new TextRun({ text: `${i + 1}`, font: "Arial", size: SIZE.small, bold: true, color: edge }), new TextRun({ text: "\t", size: SIZE.small }), ...runs(l, { size: SIZE.small })],
      { after: i === lines.length - 1 ? 0 : 40, indent: { left: 300, hanging: 300 }, tabStops: [{ type: TabStopType.LEFT, position: 300 }] },
    )),
  ];
  const dash = { style: BorderStyle.DASHED, size: 8, color: edge };
  return grid([row([box(kids, { width: W, fill: P.mono ? null : "FFFFFF", borders: { top: dash, bottom: dash, left: dash, right: dash }, margins: { top: 80, bottom: 80, left: 160, right: 160 } })])], [W]);
}

/** TIP: one line, a green check, a light wash. */
function tipBlock(text) {
  return grid([row([box([para([
    new TextRun({ text: "✓ TIP  ", font: "Segoe UI Symbol", size: SIZE.small, bold: true, color: GREEN }),
    ...runs(text, { size: SIZE.small }),
  ], { after: 0 })], { width: W, fill: P.mono ? "F2F2F2" : "E8F5E9", borders: { ...cellNone, left: line(GREEN, 24) }, margins: { top: 60, bottom: 60, left: 160, right: 120 } })])], [W]);
}

/** Tiles: big figure over a small label, in a row of washed squares. */
function tilesBlock(tiles, colour) {
  const n = tiles.length;
  const G = 80;
  const tw = Math.floor((W - G * (n - 1)) / n);
  const widths = [];
  const cells = [];
  tiles.forEach((t, i) => {
    widths.push(tw);
    cells.push(box([
      para(runs(t.big, { size: 30, bold: true }), { after: 0, alignment: AlignmentType.CENTER }),
      para(runs(t.label, { size: 15, color: MUTED }), { after: 0, alignment: AlignmentType.CENTER }),
    ], { width: tw, fill: wash(colour, 0.88), margins: { top: 60, bottom: 60, left: 40, right: 40 }, valign: VerticalAlign.CENTER }));
    if (i < n - 1) { widths.push(G); cells.push(box([para("", { after: 0 })], { width: G })); }
  });
  widths[widths.length - 1] += W - widths.reduce((a, b) => a + b, 0);
  return grid([row(cells)], widths);
}

/** The six sectors in a 3 × 2 grid; this binder's sector filled and starred. */
const SECTOR_LINE = {
  POW: "Makes ⚡ Power", WTR: "Makes 💧 Water", MED: "Heals injured workers",
  TRN: "Approves every transfer", AGR: "Plays emergency cards", COM: "Runs the big screen",
};
function cityMapBlock(b) {
  const order = [["POW", "WTR", "MED"], ["TRN", "AGR", "COM"]];
  const G = 100;
  const tw = Math.floor((W - 2 * G) / 3);
  const widths = [tw, G, tw, G, W - 2 * tw - 2 * G];
  const rows = [];
  order.forEach((codes, ri) => {
    const cells = [];
    codes.forEach((code, i) => {
      const s = data.binders[code];
      const me = code === b.code;
      const c = s.colour;
      cells.push(box([
        para([
          new TextRun({ text: code, font: "Arial", size: 26, bold: true, color: deep(c) }),
          ...(me ? [new TextRun({ text: "   " }), new TextRun({ text: " ★ YOU ", font: "Segoe UI Symbol", size: 16, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: deep(c), color: "auto" } })] : []),
        ], { after: 0 }),
        para(runs(s.name, { size: 16, bold: true }), { after: 0 }),
        para(runs(SECTOR_LINE[code], { size: 15, color: me ? INK : MUTED }), { after: 0 }),
      ], {
        width: widths[i * 2], fill: wash(c, me ? 0.72 : 0.9),
        borders: me ? frame(deep(c), 24) : cellNone,
        margins: { top: 70, bottom: 70, left: 140, right: 80 },
      }));
      if (i < 2) cells.push(box([para("", { after: 0 })], { width: G }));
    });
    rows.push(row(cells));
    if (ri === 0) rows.push(row(widths.map((w) => box([para("", { after: 0, line: 20 })], { width: w, margins: { top: 0, bottom: 0, left: 0, right: 0 } }))));
  });
  return grid(rows, widths);
}

/** The console, drawn as its screen: header bar, three columns, a number on each zone. */
function consoleBlock(b) {
  const c = b.colour;
  const frameCol = P.mono ? "000000" : "404040";
  const z = (num, name, what, width, opts = {}) => box([
    para([new TextRun({ text: `${num} `, font: "Segoe UI Symbol", size: 22, bold: true, color: deep(c) }), ...runs(name, { size: 16, bold: true })], { after: 10 }),
    para(runs(what, { size: 15, color: MUTED }), { after: 0 }),
  ], { width, fill: opts.fill || (P.mono ? "F7F7F7" : "F7F7F7"), borders: frame(RULE_COL, RULE_W), margins: { top: 60, bottom: 60, left: 100, right: 80 }, rowSpan: opts.rowSpan, span: opts.span });
  const w = fit([2900, 3300, 2900]);
  const head = box([para([
    new TextRun({ text: "① ", font: "Segoe UI Symbol", size: 22, bold: true, color: WHITE }),
    new TextRun({ text: "HEADER  ", font: "Arial", size: 16, bold: true, color: WHITE }),
    new TextRun({ text: "status · Health · Current round · Round time", font: "Arial", size: 15, color: WHITE }),
  ], { after: 0 })], { width: W, span: 3, fill: P.mono ? "000000" : "333333", borders: frame(frameCol, 4), margins: { top: 60, bottom: 60, left: 120, right: 80 } });
  return grid([
    row([head]),
    row([
      z("②", "INVENTORY", "Your stock and WORKERS. The official count.", w[0]),
      z("④", "ACTIVE FAULTS", "Problems to repair. Each drains Health until fixed (p.6).", w[1], { rowSpan: 2, fill: P.mono ? "F2F2F2" : wash(c, 0.92) }),
      z("⑤", "YOUR PANEL", "Your sector's own job (p.4).", w[2], { rowSpan: 2, fill: P.mono ? "F2F2F2" : wash(c, 0.92) }),
    ]),
    row([z("③", "NEXT UPKEEP", "The bill for the next round: READY or SHORTFALL (p.3).", w[0])]),
  ], w, { top: line(frameCol, 12), bottom: line(frameCol, 12), left: line(frameCol, 12), right: line(frameCol, 12), insideHorizontal: NONE, insideVertical: NONE });
}

/** A row of steps joined by arrows: symbol, bold name, small line. `compact` is shorter. */
function cycleBlock(steps, colour, { compact = false } = {}, b) {
  const n = steps.length;
  const A = 300;
  const sw = Math.floor((W - A * (n - 1)) / n);
  const widths = [];
  const cells = [];
  steps.forEach(([sym, name, what], i) => {
    widths.push(sw);
    cells.push(box([
      para(runs(sym, { size: compact ? 24 : 30, bold: true, color: deep(colour) }), { after: 0, alignment: AlignmentType.CENTER }),
      para(runs(fill(name, b), { size: 17, bold: true }), { after: 0, alignment: AlignmentType.CENTER }),
      para(runs(fill(what, b), { size: 14, color: MUTED }), { after: 0, alignment: AlignmentType.CENTER }),
    ], { width: sw, fill: wash(colour, 0.9), valign: VerticalAlign.CENTER, margins: { top: compact ? 40 : 60, bottom: compact ? 40 : 60, left: 40, right: 40 } }));
    if (i < n - 1) {
      widths.push(A);
      cells.push(box([para([new TextRun({ text: "➜", font: "Segoe UI Symbol", size: 22, color: deep(colour) })], { after: 0, alignment: AlignmentType.CENTER })], { width: A, valign: VerticalAlign.CENTER, margins: { top: 0, bottom: 0, left: 0, right: 0 } }));
    }
  });
  widths[widths.length - 1] += W - widths.reduce((a, x) => a + x, 0);
  const out = [grid([row(cells)], widths)];
  if (!compact) {
    out.push(para([
      new TextRun({ text: "↻ ", font: "Segoe UI Symbol", size: 20, bold: true, color: deep(colour) }),
      ...runs("**Then the control desk starts the next round, and it begins again at the left.**", { size: 16 }),
    ], { before: 50, after: 40, alignment: AlignmentType.CENTER }));
  }
  return out;
}

/** The Health ladder: a bar cut where the statuses change, 0 at the left. */
function healthBarBlock() {
  const R = require("./binder_rules").RULES;
  const top = R.start_integrity;
  const bands = [
    ["DARK", `${R.dark_at}`, Math.max(6, 0)],
    ["CRITICAL", `1–${R.critical_below - 1}`, R.critical_below - 1],
    ["DEGRADED", `${R.critical_below}–${R.degraded_below - 1}`, R.degraded_below - R.critical_below],
    ["STABLE", `${R.degraded_below}–${top}`, top - R.degraded_below + 1],
  ];
  const widths = fit(bands.map((x) => x[2]));
  const cells = bands.map(([name, range], i) => {
    const [bg, fg] = STATUS_FILL[name];
    return box([
      para(runs(name, { size: 15, bold: true, color: fg }), { after: 0, alignment: AlignmentType.CENTER }),
      para(runs(range, { size: 14, color: fg }), { after: 0, alignment: AlignmentType.CENTER }),
    ], { width: widths[i], fill: bg, borders: frame(WHITE, 8), margins: { top: 40, bottom: 40, left: 20, right: 20 }, valign: VerticalAlign.CENTER });
  });
  return [
    grid([row(cells)], widths),
    para([...runs("◄ worse", { size: 14, color: MUTED }), new TextRun({ text: "\t", size: 14 }), ...runs("Health   better ►", { size: 14, color: MUTED })],
      { after: 60, tabStops: [{ type: TabStopType.RIGHT, position: W }] }),
  ];
}

/** Three columns: what happens at the start, during, and before the end of a round. */
function timelineBlock(cols, colour) {
  const G = 120;
  const cw = Math.floor((W - 2 * G) / 3);
  const widths = [cw, G, cw, G, W - 2 * cw - 2 * G];
  const cells = [];
  cols.forEach(([name, who, items], i) => {
    cells.push(box([
      para([new TextRun({ text: name, font: "Arial", size: 17, bold: true, color: WHITE })], { after: 0 }),
      para([new TextRun({ text: who, font: "Arial", size: 14, italics: true, color: WHITE })], { after: 0 }),
    ], { width: widths[i * 2], fill: P.mono ? (i === 0 ? "555555" : "000000") : (i === 0 ? "6B6B6B" : deep(colour)), margins: { top: 50, bottom: 50, left: 120, right: 80 } }));
    if (i < 2) cells.push(box([para([new TextRun({ text: "➜", font: "Segoe UI Symbol", size: 20, color: deep(colour) })], { after: 0, alignment: AlignmentType.CENTER })], { width: G, valign: VerticalAlign.CENTER, margins: { top: 0, bottom: 0, left: 0, right: 0 } }));
  });
  const items = [];
  cols.forEach(([, , list], i) => {
    items.push(box(list.map((t) => para([new TextRun({ text: "✓ ", font: "Segoe UI Symbol", size: 15, color: deep(colour) }), ...runs(t, { size: 16 })], { after: 20 })),
      { width: widths[i * 2], fill: wash(colour, 0.93), margins: { top: 50, bottom: 50, left: 120, right: 80 } }));
    if (i < 2) items.push(box([para("", { after: 0 })], { width: G }));
  });
  return grid([row(cells), row(items)], widths);
}

/** The generator ladder: one row per level, the current one marked; output as a bar of symbols. */
function ladderBlock(levels, colour) {
  const widths = fit([2300, 2700, 1400, 2700]);
  const headFill = deep(colour);
  const hdr = ["LEVEL", "OUTPUT PER ROUND", "BROWNOUT", "TO REACH IT"].map((h, i) => box([para(runs(h, { size: 15, bold: true, color: WHITE }), { after: 0 })], { width: widths[i], fill: headFill, margins: { top: 40, bottom: 40, left: 80, right: 80 } }));
  const rows = [row(hdr, { header: true })];
  for (const l of levels.slice().reverse()) {
    const n = Number(String(l.out).split(" ")[0]);
    const sym = String(l.out).split(" ")[1];
    const shade = l.current ? wash(colour, 0.78) : null;
    const m = { top: 50, bottom: 50, left: 80, right: 80 };
    rows.push(row([
      box([para(runs(`**L${l.level}** ${l.name}`, { size: SIZE.small }), { after: 0 })], { width: widths[0], fill: shade, margins: m }),
      box([para([...runs(sym.repeat(n), { size: 16 }), ...runs(`  **${n}**`, { size: SIZE.small })], { after: 0 })], { width: widths[1], fill: shade, margins: m }),
      box([para(runs(l.brown, { size: SIZE.small }), { after: 0 })], { width: widths[2], fill: shade, margins: m }),
      box([para(runs(l.how, { size: 16, bold: l.current }), { after: 0 })], { width: widths[3], fill: shade, margins: m }),
    ]));
  }
  return grid(rows, widths, dividers);
}

/** GET VALUE → BUILD CODE → SUBMIT as three big filled tiles. */
function bigFlowBlock(steps, colour) {
  const A = 500;
  const n = steps.length;
  const sw = Math.floor((W - A * (n - 1)) / n);
  const widths = [];
  const cells = [];
  steps.forEach(([sym, name, what], i) => {
    widths.push(sw);
    cells.push(box([
      para([new TextRun({ text: `${i + 1}  `, font: "Arial", size: 30, bold: true, color: WHITE }), ...runs(sym, { size: 26, color: WHITE })], { after: 0, alignment: AlignmentType.CENTER }),
      para([new TextRun({ text: name, font: "Arial", size: 26, bold: true, color: WHITE })], { after: 0, alignment: AlignmentType.CENTER }),
      para([new TextRun({ text: what, font: "Arial", size: 15, color: WHITE })], { after: 0, alignment: AlignmentType.CENTER }),
    ], { width: sw, fill: deep(colour), valign: VerticalAlign.CENTER, margins: { top: 80, bottom: 80, left: 40, right: 40 } }));
    if (i < n - 1) {
      widths.push(A);
      cells.push(box([para([new TextRun({ text: "➜", font: "Segoe UI Symbol", size: 36, color: deep(colour) })], { after: 0, alignment: AlignmentType.CENTER })], { width: A, valign: VerticalAlign.CENTER, margins: { top: 0, bottom: 0, left: 0, right: 0 } }));
    }
  });
  widths[widths.length - 1] += W - widths.reduce((a, x) => a + x, 0);
  return grid([row(cells)], widths);
}

/** The trading swim-lane: number, who (as a chip), what to do, what the console shows. */
const WHO_FILL = P.mono
  ? { Receiver: "D9D9D9", Supplier: "D9D9D9", TRN: "808080", default: "F2F2F2" }
  : { Receiver: "DCEBFB", Supplier: "FFF0C2", TRN: "E6E6E6", default: "EFEFEF" };
function whoBlock(rows, colour) {
  const widths = fit([500, 1800, 4900, 2100]);
  const headFill = deep(colour);
  const hdr = ["", "WHO", "WHAT TO DO", "CONSOLE SHOWS"].map((h, i) => box([para(runs(h, { size: 15, bold: true, color: WHITE }), { after: 0 })], { width: widths[i], fill: headFill, margins: { top: 40, bottom: 40, left: 80, right: 80 } }));
  const out = [row(hdr, { header: true })];
  rows.forEach(([who, what, shows], i) => {
    const m = { top: 50, bottom: 50, left: 80, right: 80 };
    out.push(row([
      box([para([new TextRun({ text: String(i + 1), font: "Arial", size: 22, bold: true, color: deep(colour) })], { after: 0, alignment: AlignmentType.CENTER })], { width: widths[0], margins: m, valign: VerticalAlign.CENTER }),
      box([para(runs(who, { size: 16, bold: true, color: P.mono && who === "TRN" ? WHITE : INK }), { after: 0 })], { width: widths[1], fill: WHO_FILL[who] || WHO_FILL.default, margins: m, valign: VerticalAlign.CENTER }),
      box([para(runs(what, { size: SIZE.small }), { after: 0 })], { width: widths[2], margins: m }),
      box([para(shows ? [mono(shows, { size: 15, bold: true, color: deep(colour) })] : [body("", { size: 15 })], { after: 0 })], { width: widths[3], margins: m, valign: VerticalAlign.CENTER }),
    ]));
  });
  return grid(out, widths, dividers);
}

// ---------------------------------------------------------------- fault cards

const CARD_W = [2200, 1900, W - 40 - 300 - 4100];   // fits inside the card frame
function faultCardBlock(c, colour) {
  const label = (text) => new TextRun({ text, font: "Arial", size: 13, bold: true, color: MUTED, characterSpacing: 40 });
  const fact = (lab, value, { monoValue = false, width } = {}) => box([
    para([label(lab)], { after: 0 }),
    para(monoValue ? [mono(value, { bold: true, size: 20 })] : runs(value, { bold: true, size: 18 }), { after: 0 }),
  ], { width, margins: { top: 20, bottom: 20, left: 0, right: 80 } });
  const valueLine = (lab, text) => {
    const [first, ...rest] = String(text || "—").split("\n");
    return [
      para([label(lab), new TextRun({ text: "\t", size: SIZE.body }), ...runs(first, { size: 18 })], { after: rest.length ? 0 : 20, indent: { left: 1000, hanging: 1000 }, tabStops: [{ type: TabStopType.LEFT, position: 1000 }], keepNext: true, keepLines: true }),
      ...rest.map((l) => para(runs(l, { size: 15, italics: true, color: AMBER }), { after: 20, indent: { left: 1000 }, keepNext: true })),
    ];
  };
  const codeChip = new TextRun({ text: ` ${c.code} `, font: "Courier New", size: SIZE.code, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: deep(colour), color: "auto" } });
  const head = para([
    codeChip, body("   "), body(c.name, { bold: true, size: 20 }),
    ...(c.time_critical ? [body("   "), new TextRun({ text: " ⚠ TIME-CRITICAL ", font: P.mono ? "Segoe UI Symbol" : "Arial", size: 15, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: WARN_RED, color: "auto" } })] : []),
  ], { after: 40, keepNext: true, keepLines: true });
  const facts = grid([row([
    fact("PROCEDURE", c.proc, { monoValue: true, width: CARD_W[0] }),
    fact("CREW", c.crew, { width: CARD_W[1] }),
    fact("MATERIALS", c.materials, { width: CARD_W[2] }),
  ])], CARD_W);
  const values = [...valueLine("VALUE 1", c.v1), ...(c.v2 ? valueLine("VALUE 2", c.v2) : []), ...(c.v3 ? valueLine("VALUE 3", c.v3) : [])];
  const enter = para([label("ENTER"), new TextRun({ text: "\t", size: SIZE.body }), mono(c.format, { bold: true, size: 20 })], { after: 0, indent: { left: 1000, hanging: 1000 }, tabStops: [{ type: TabStopType.LEFT, position: 1000 }], keepLines: true });
  // a card that looks like a card: a thin frame, a thick bar in the sector colour (red when TIME-CRITICAL), never split across a page
  const bar = c.time_critical ? WARN_RED : col(colour);
  const CW = W - 40;
  return [grid([row([box([head, facts, para("", { after: 0, line: 60 }), ...values, enter], {
    width: CW, fill: c.time_critical ? (P.mono ? "F2F2F2" : "FDF3F2") : null,
    borders: { top: line(RULE_COL, RULE_W), bottom: line(RULE_COL, RULE_W), right: line(RULE_COL, RULE_W), left: line(bar, 30) },
    margins: { top: 70, bottom: 70, left: 180, right: 120 },
  })])], [CW]), gap(90)];
}

/** How to read a card (p.10), or the reference rule (p.11): one line under the page band. */
function cardKeyBlock(part, colour) {
  const text = part === 1
    ? '**How to read a card:** the code on your console → PROCEDURE · how many CREW · what MATERIALS → where each VALUE comes from → what to ENTER. "YOUR Table" is on p.12; "WTR → Table W-4" is in Water\'s binder: your Liaison fetches it by row name.'
    : '**"ASK MED → …"** means a REFERENCE: your Liaison asks Medical for it, and the answer is a number or a sector\'s name to follow on.';
  return tipBlock(text.replace(/^\*\*/, "**"));
}

/** A practice card that is not one of the sector's faults, then the code it builds. */
function practiceBlock(b) {
  const c = b.colour;
  const edge = deep(c);
  const dash = { style: BorderStyle.DASHED, size: 8, color: edge };
  const lab = (t) => new TextRun({ text: t, font: "Arial", size: 13, bold: true, color: MUTED, characterSpacing: 40 });
  const tab = [{ type: TabStopType.LEFT, position: 1100 }];
  const kids = [
    para([
      new TextRun({ text: " EXAMPLE ", font: "Arial", size: SIZE.label, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: P.mono ? "000000" : edge, color: "auto" }, characterSpacing: 30 }),
      ...runs("  **A practice card — not one of your faults**", { size: SIZE.body }),
    ], { after: 60 }),
    para([lab("VALUE 1"), new TextRun({ text: "\t" }), ...runs("YOUR Table X-1 → Row A   ➜  you read **123** on p.12", { size: SIZE.small })], { after: 20, tabStops: tab, indent: { left: 1100, hanging: 1100 } }),
    para([lab("VALUE 2"), new TextRun({ text: "\t" }), ...runs("WTR → Table W-9 → Row B   ➜  your Liaison brings back **456**", { size: SIZE.small })], { after: 20, tabStops: tab, indent: { left: 1100, hanging: 1100 } }),
    para([lab("ENTER"), new TextRun({ text: "\t" }), mono("P-00-[VALUE]-[VALUE 2]", { size: 18, bold: true })], { after: 20, tabStops: tab, indent: { left: 1100, hanging: 1100 } }),
    para([lab("YOU TYPE"), new TextRun({ text: "\t" }), mono("P-00-123-456", { size: 24, bold: true, color: edge }), ...runs("   then set Workers assigned and press **SUBMIT REPAIR**.", { size: SIZE.small })], { after: 0, tabStops: tab, indent: { left: 1100, hanging: 1100 } }),
  ];
  return grid([row([box(kids, { width: W, borders: { top: dash, bottom: dash, left: dash, right: dash }, margins: { top: 80, bottom: 80, left: 160, right: 160 } })])], [W]);
}

// ---------------------------------------------------------------- page 12

const KIND_STYLE = {
  value: { bar: INK, tag: "VALUE", left: "ASSEMBLY", right: "RATED VALUE", border: BorderStyle.SINGLE },
  reference: { bar: P.mono ? INK : AMBER, tag: "REFERENCE", left: "REFERENCE NAME", right: "REFERENCE — NOT A VALUE", border: P.mono ? BorderStyle.DASHED : BorderStyle.SINGLE },
  authorisation: { bar: WARN_RED, tag: "AUTHORISATION", left: "AUTHORISATION", right: "VALUE", border: P.mono ? BorderStyle.DOUBLE : BorderStyle.SINGLE },
};

function legendBlock(items) {
  return items.map(([tag, text, kind]) => para([
    new TextRun({ text: ` ${tag} `, font: "Arial", size: 15, bold: true, color: WHITE, shading: { type: ShadingType.CLEAR, fill: KIND_STYLE[kind].bar, color: "auto" } }),
    new TextRun({ text: "\t", size: SIZE.body }),
    ...runs(text, { size: SIZE.small }),
  ], { after: 40, indent: { left: 1900, hanging: 1900 }, tabStops: [{ type: TabStopType.LEFT, position: 1900 }] }));
}

/** Value tables sit side by side when there are two of them, so the glossary fits under them. */
function specTable(blk, colour, width) {
  const st = KIND_STYLE[blk.kind || "value"];
  const LEFT = Math.floor(width * 0.62);
  const m = { top: 40, bottom: 40, left: 80, right: 80 };
  const frameB = P.mono ? { top: line(st.bar, 6, st.border), bottom: line(st.bar, 6, st.border), left: line(st.bar, 6, st.border), right: line(st.bar, 6, st.border), insideHorizontal: hairline, insideVertical: NONE } : dividers;
  const rows = [
    row([box([para([
      new TextRun({ text: blk.id === "REFERENCES" || blk.id === "APPENDIX C" ? blk.id : `TABLE ${blk.id}`, font: "Courier New", size: 18, bold: true, color: WHITE }),
      new TextRun({ text: `  ${blk.name}`, font: "Arial", size: 15, bold: true, color: WHITE }),
    ], { after: 0 })], { width, span: 2, fill: P.mono ? "000000" : (blk.kind === "value" ? deep(colour) : st.bar), margins: m })], { header: true }),
  ];
  for (const [label, value] of blk.rows) {
    rows.push(row([
      box([para(runs(label, { size: SIZE.small }), { after: 0 })], { width: LEFT, margins: m }),
      box([para([mono(value, { bold: true, size: blk.kind === "value" ? 22 : 17, color: blk.kind === "value" ? INK : (P.mono ? INK : st.bar) })], { after: 0, alignment: AlignmentType.CENTER })], { width: width - LEFT, margins: m, valign: VerticalAlign.CENTER }),
    ]));
  }
  return grid(rows, [LEFT, width - LEFT], frameB);
}

function sideBySide(left, right) {
  const G = 200;
  const w = Math.floor((W - G) / 2);
  return grid([row([
    box([left, para("", { after: 0, line: 20 })], { width: w, margins: { top: 0, bottom: 0, left: 0, right: 0 } }),
    box([para("", { after: 0 })], { width: G, margins: { top: 0, bottom: 0, left: 0, right: 0 } }),
    box([right, para("", { after: 0, line: 20 })], { width: W - w - G, margins: { top: 0, bottom: 0, left: 0, right: 0 } }),
  ])], [w, G, W - w - G]);
}

function glossaryBlock(items, colour, b) {
  const half = Math.ceil(items.length / 2);
  const G = 200;
  const w = Math.floor((W - G) / 2);
  const kw = 1250;
  const m = { top: 30, bottom: 30, left: 60, right: 60 };
  const cellPair = (it, width) => (it ? [
    box([para(runs(it[0], { size: 16, bold: true, color: deep(colour) }), { after: 0 })], { width: kw, margins: m }),
    box([para(runs(fill(it[1], b), { size: 16 }), { after: 0 })], { width: width - kw, margins: m }),
  ] : [box([para("", { after: 0 })], { width: kw }), box([para("", { after: 0 })], { width: width - kw })]);
  const rows = [];
  for (let i = 0; i < half; i += 1) {
    rows.push(row([...cellPair(items[i], w), box([para("", { after: 0 })], { width: G }), ...cellPair(items[i + half], W - w - G)]));
  }
  return grid(rows, [kw, w - kw, G, kw, W - w - G - kw], { ...noBorders, insideHorizontal: hairline, bottom: hairline });
}

// ---------------------------------------------------------------- dispatch

function renderBlocks(blocks, b) {
  const f = (t) => fill(t, b);
  const out = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    // two value tables in a row sit side by side
    if (blk.t === "spectable" && blk.kind === "value" && blocks[i + 1] && blocks[i + 1].t === "spectable" && blocks[i + 1].kind === "value") {
      const w = Math.floor((W - 200) / 2);
      out.push(sideBySide(specTable(blk, b.colour, w), specTable(blocks[i + 1], b.colour, W - w - 200)), gap(100));
      i += 1;
      continue;
    }
    out.push(...renderBlock(blk, b, f));
  }
  return out;
}

function renderBlock(blk, b, f) {
  const c = b.colour;
  switch (blk.t) {
    case "p": return [para(
      runs(f(blk.text), blk.lore ? { size: 18, italics: true, color: P.LORE } : blk.small ? { size: SIZE.small } : {}),
      { after: blk.small ? 70 : 100 },
    )];
    case "h": return [headingBlock(f(blk.text), c)];
    case "steps": return [...stepsBlock(blk.items.map(f), c, blk), gap(40)];
    case "list": return [...listBlock(blk.items.map(f), c, blk), gap(40)];
    case "table": return [tableBlock(blk.head.map(f), blk.rows.map((r) => r.map(f)), blk.widths, c, blk), gap(100)];
    case "kv": return [kvBlock(blk.rows.map(([k, v]) => [f(k), f(v)]), c, blk), gap(100)];
    case "box": return [boxBlock(blk.kind, f(blk.title), blk.lines.map(f), c), gap(100)];
    case "example": return [exampleBlock(f(blk.title), blk.lines.map(f), c), gap(100)];
    case "tip": return [tipBlock(f(blk.text)), gap(100)];
    case "tiles": return [tilesBlock(blk.tiles.map((t) => ({ big: f(t.big), label: f(t.label) })), c), gap(80)];
    case "citymap": return [cityMapBlock(b), gap(60)];
    case "console": return [consoleBlock(b), gap(60)];
    case "cycle": return [...cycleBlock(blk.steps, c, blk, b), gap(blk.compact ? 80 : 40)];
    case "healthbar": return healthBarBlock();
    case "timeline": return [timelineBlock(blk.cols, c), gap(60)];
    case "ladder": return [ladderBlock(blk.levels, c), gap(100)];
    case "bigflow": return [bigFlowBlock(blk.steps, c), gap(120)];
    case "who": return [whoBlock(blk.rows.map(([w, x, s]) => [w, f(x), s]), c), gap(100)];
    case "practice": return [practiceBlock(b), gap(100)];
    case "cardkey": return [cardKeyBlock(blk.part, c), gap(100)];
    case "faultcards": return blk.cards.flatMap((card) => faultCardBlock(card, c));
    case "legend": return [...legendBlock(blk.items), gap(60)];
    case "spectable": return [specTable(blk, c, W), gap(100)];
    case "glossary": return [glossaryBlock(blk.items, c, b)];
    default: throw new Error(`build_binders_visual: unknown block ${blk.t}`);
  }
}

// ---------------------------------------------------------------- assemble

const NAV = "1 Start · 2 Basics · 3 Round · 4–5 Sector · 6 Faults · 7 Trade · 8 Workers · 9 Trouble · 10–11 Cards · 12 Values";

function buildBinder(b) {
  const pages = visual.visualFor(b);
  const children = [];
  pages.forEach((pg, i) => {
    if (i > 0) children.push(pageStart());
    children.push(...pageHead(pg, b));
    children.push(...renderBlocks(pg.blocks, b));
    while (children.length && children[children.length - 1].__gap) children.pop();
  });
  const plan = pages.map((pg) => ({ id: `p${pg.num}`, num: pg.num, title: fill(pg.title, b), page: pg.num, pages: 1 }));
  return {
    children, plan,
    header: `HAVEN-9 · ${b.code} ${b.name.toUpperCase()} · OPERATIONS BINDER · KEEP AT STATION`,
    footer: ["Page ", PageNumber.CURRENT, ` of ${pages.length}     ${NAV}`],
  };
}

const docOf = ({ children, header, footer }) => new Document({
  styles: { default: { document: { run: { font: "Arial", size: SIZE.body, color: INK } } } },
  sections: [{
    properties: { page: { margin: { top: MARGIN.top, bottom: MARGIN.bottom, left: MARGIN.left, right: MARGIN.right, header: 450, footer: 450 } } },
    headers: { default: new Header({ children: [new Paragraph({
      alignment: AlignmentType.RIGHT,
      children: [new TextRun({ text: header, font: "Arial", size: 13, color: MUTED })],
    })] }) },
    footers: { default: new Footer({ children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      border: { top: { style: BorderStyle.SINGLE, size: RULE_W, color: RULE_COL, space: 4 } },
      children: [new TextRun({ children: footer, font: "Arial", size: 13, color: MUTED })],
    })] }) },
    children,
  }],
});

fs.mkdirSync(OUTDIR, { recursive: true });
const plans = {};
const codes = Object.keys(data.binders).filter((c) => !ONLY.length || ONLY.includes(c));
const jobs = codes.map((code) => {
  const b = data.binders[code];
  const built = buildBinder(b);
  plans[code] = built.plan;
  const file = path.join(OUTDIR, P.out(`HAVEN-9_Binder_${b.code}.docx`));
  return Packer.toBuffer(docOf(built)).then((buf) => {
    fs.writeFileSync(file, buf);
    console.log("✓", file, `(${built.plan.length} pages)`);
  });
});
Promise.all(jobs).then(() => {
  fs.mkdirSync("build", { recursive: true });
  fs.writeFileSync(path.join("build", P.mono ? "new_binder_pages.bw.json" : "new_binder_pages.json"), `${JSON.stringify(plans, null, 2)}\n`);
});
