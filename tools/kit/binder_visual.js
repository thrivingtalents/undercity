'use strict';
/**
 * HAVEN-9 — the twelve-page VISUAL binder (2026-12-09).
 *
 * The same rules as the nine-page binder (binder_compact.js), re-set for a
 * reader who has never played: one idea per page, a picture for every flow,
 * a worked example for every rule that has arithmetic in it, and a glossary.
 * Built into "NEW BINDER/" by build_binders_visual.js; the nine-page kit in
 * kit/ is not touched.
 *
 *    1  START HERE                        sector: goal, who's who, starting stock, first 5 minutes
 *    2  HOW THE GAME WORKS                shared: console map, the round loop, the Health ladder
 *    3  EACH ROUND, STEP BY STEP          shared: timeline, upkeep + worked example, new-round checks
 *    4  YOUR SECTOR — WHAT YOU DO         sector: job at a glance + the one ACTION
 *    5  YOUR SECTOR — HOW TO DO IT WELL   sector: details + worked example
 *    6  WHEN A FAULT APPEARS              shared: three moves, steps, worked practice card
 *    7  TRADING                           shared: who does what, warning, worked example
 *    8  WORKERS, HEALING & TOKENS         shared
 *    9  WHEN SOMETHING GOES WRONG         shared: quick actions, banners, Council
 *   10  FAULT CARDS — PART 1              sector (data)
 *   11  FAULT CARDS — PART 2              sector (data) + ESCALATE TO
 *   12  YOUR VALUES & WORDS TO KNOW       sector values + glossary
 *
 * Every number comes from the scenario through binder_rules.js; every fault,
 * value and reference from binder_content.json. Console labels are written
 * exactly as the console prints them.
 */
const rules = require('./binder_rules');
const compact = require('./binder_compact');

const { RULES, SECTOR_JOB, GLYPH, RES_NAME } = rules;
const { brownoutRule, brownoutOutput, faultCard, SECTOR_PAGE_TITLE } = compact;

// block constructors (rendered by build_binders_visual.js)
const P = (text, o = {}) => ({ t: 'p', text, ...o });
const H = (text) => ({ t: 'h', text });
const STEPS = (items, o = {}) => ({ t: 'steps', items, ...o });
const LIST = (items, o = {}) => ({ t: 'list', items, ...o });
const TABLE = (head, rows, widths, o = {}) => ({ t: 'table', head, rows, widths, ...o });
const KV = (rows, o = {}) => ({ t: 'kv', rows, ...o });
const BOX = (kind, title, lines) => ({ t: 'box', kind, title, lines });
const EXAMPLE = (title, lines, o = {}) => ({ t: 'example', title, lines, ...o });
const TIP = (text) => ({ t: 'tip', text });
const TILES = (tiles, o = {}) => ({ t: 'tiles', tiles, ...o });

const TITLES = {
  1: 'START HERE',
  2: 'HOW THE GAME WORKS',
  3: 'EACH ROUND, STEP BY STEP',
  4: 'YOUR SECTOR — WHAT YOU DO',
  5: 'YOUR SECTOR — HOW TO DO IT WELL',
  6: 'WHEN A FAULT APPEARS',
  7: 'TRADING',
  8: 'WORKERS, HEALING & TOKENS',
  9: 'WHEN SOMETHING GOES WRONG',
  10: 'FAULT CARDS — PART 1',
  11: 'FAULT CARDS — PART 2',
  12: 'YOUR VALUES & WORDS TO KNOW',
};

/** "3 ⚡ Power" */
const qty = (n, key) => `${n} ${GLYPH[key]} ${RES_NAME[key]}`;
const isGen = (code) => RULES.generator.enabled && RULES.generator.sectors.includes(code);
const genKey = (code) => Object.keys(RULES.production[code] || {})[0];

// ---------------------------------------------------------------- page 1
function pageStart(b) {
  const stock = Object.entries(RULES.start_inventory).filter(([, v]) => v > 0)
    .map(([k, v]) => ({ big: `${GLYPH[k]} ${v}`, label: RES_NAME[k] }));
  return {
    num: 1, title: TITLES[1], lead: 'Read this page first. Nobody will brief you: this binder and your console are the briefing.', blocks: [
      P('The surface has been uninhabitable for forty years. HAVEN-9 survives three hundred metres underground on six sectors that need each other.', { lore: true }),
      BOX('GOAL', 'Keep {NAME} ({CODE}) running until the shift ends', [
        'Keep your **Health** above {DARK} (at {DARK} your sector goes DARK), and keep the city supplied with what only you provide.',
      ]),
      H('The six sectors — ★ is you'),
      { t: 'citymap' },
      H('What you start with'),
      TILES([...stock, { big: `${GLYPH.workers} {START_WORKERS}`, label: 'Workers' }, { big: '♥ {START_HEALTH}', label: 'Health' }], { small: true }),
      H('Your first 5 minutes'),
      STEPS([
        'TAKE the Role Cards and assign them: SECTOR CHIEF, LIAISON, SYSTEMS LEAD, ENGINEERS. The cards carry the duties.',
        'COUNT the chits and workforce tokens on the table: {START_STOCK}, {START_WORKERS} 👤.',
        'OPEN the sector console and click it once so sound is on. Page 2 shows you what is where on the screen.',
        'MATCH the table to the console: INVENTORY and WORKERS {START_WORKERS} / {START_WORKERS}. The console is the official count; the chits mirror it.',
        'READ pages 2 and 3, then your own pages 4 and 5. Then begin.',
      ], { tight: true }),
    ],
  };
}

// ---------------------------------------------------------------- page 2
function pageBigPicture(b) {
  const R = RULES;
  return {
    num: 2, title: TITLES[2], lead: 'The whole game on one page: your screen, the round, and your Health.', blocks: [
      H('Your console — what is where'),
      { t: 'console' },
      H('The game is played in rounds'),
      { t: 'cycle', steps: [
        ['↻', 'Round starts', 'Upkeep is paid automatically'],
        ['★', 'Your job', 'Use your panel (p.4)'],
        ['🔧', 'Fix faults', 'Repair what breaks (p.6)'],
        ['⇄', 'Trade', 'Get what you lack (p.7)'],
        ['✓', 'Get ready', 'Make NEXT UPKEEP read READY'],
      ] },
      P('{ROUND_FIRST} is set-up; play runs to {ROUND_LAST}. Each round has its own clock (**Round time**). At 00:00 the clock stops and nothing else happens: faults keep bleeding until the control desk starts the next round. **Current round** changing is the only signal that it has.', { small: true }),
      H('Your Health decides your status'),
      { t: 'healthbar' },
      TABLE(['STATUS', 'WHAT IT MEANS', 'WHAT TO DO'], [
        ['STABLE', 'Health {DEGR} or above.', 'Operate normally.'],
        ['DEGRADED', 'Health below {DEGR}.', 'Repair before the next fault lands.'],
        ['CRITICAL', 'Health below {CRIT}. Red wash on the console; the big screen shows you red. Every control still works.', 'Repair the fastest-bleeding fault first. Ask for help.'],
        ['DARK', 'Health {DARK}. SECTOR OFFLINE: repairs lock, no output, no upkeep.', 'EMERGENCY RESTART (p.9).'],
        ['BROWNOUT', 'Not a Health level: imposed by the Authority. See p.9.', 'Keep operating, pay the smaller bill.'],
      ], [1300, 4400, 3326], { small: true, boldFirst: true, statusChips: true }),
    ],
  };
}

// ---------------------------------------------------------------- page 3
function pageRound(b) {
  const gen = isGen(b.code);
  const res = gen ? RES_NAME[genKey(b.code)].toUpperCase() : null;
  const refresh = {
    POW: 'One generator upgrade may be started again (p.5).',
    WTR: 'One generator upgrade may be started again (p.5).',
    MED: 'Your {MED_HEALS} heals are back (p.4). Requests you did not answer are still in the queue.',
    TRN: 'Your {TRN_APPROVALS} approvals are back (p.4). Transfers you did not answer are still waiting.',
    AGR: '{AGR_CARDS} new cards are dealt (p.4); a trade-off scheduled for this round has landed.',
    COM: 'Your board rows now carry last round\'s stamp: refresh what the city should see (p.4).',
  }[b.code];
  // the worked upkeep example, from the scenario's own numbers
  const inv = RULES.start_inventory;
  const up = RULES.upkeep;
  const keys = Object.keys(up);
  const before = keys.map((k) => qty(inv[k] || 0, k)).join(' + ');
  const bill = keys.map((k) => qty(up[k], k)).join(' + ');
  const after = keys.map((k) => qty((inv[k] || 0) - up[k], k)).join(' + ');
  const short = keys[0];
  const shortHold = keys.map((k, i) => qty(i === 0 ? Math.max(0, up[k] - 1) : (inv[k] || 0), k)).join(' + ');
  return {
    num: 3, title: TITLES[3], lead: 'What happens by itself when a round starts, and what you do before it ends.', blocks: [
      { t: 'timeline', cols: [
        ['AT THE START', 'automatic', ['Upkeep is taken from INVENTORY.', 'Allowances refresh.', 'Held workers come back.']],
        ['DURING THE ROUND', 'your team', ['Use your panel (p.4).', 'Repair faults (p.6).', 'Trade (p.7).']],
        ['BEFORE IT ENDS', 'your team', ['NEXT UPKEEP reads READY.', 'Chits match INVENTORY.', 'Log sheet up to date.']],
      ] },
      H('Upkeep: the bill every round'),
      BOX('REMEMBER', 'UPKEEP: {UPKEEP} · every round', [
        'Taken automatically from INVENTORY the moment the next round starts. NEXT UPKEEP on your console shows the bill and whether you can pay it (READY or SHORTFALL).',
        '**The whole bill or none of it:** short by even one unit, nothing is taken and you lose **{PENALTY} Health** once.',
        'Brownout halves the bill to {UPKEEP_HALF}; DARK pays nothing.',
      ]),
      EXAMPLE('Upkeep, worked through', [
        `**Paid:** you hold ${before}. The bill is ${bill}. The next round starts → you now hold ${after}. The console says **UPKEEP PAID**.`,
        `**Short:** you hold ${shortHold}. That is one ${RES_NAME[short]} short, so **nothing** is taken and you lose {PENALTY} Health. The console says **UPKEEP SHORTFALL**. Trade for the missing ${RES_NAME[short]} before the round ends (p.7).`,
      ]),
      H('New round — check these now'),
      STEPS([
        '**Upkeep** was taken: read the NEXT UPKEEP result line and move the chits.',
        gen ? `**Production** is open again: press GENERATE ${res} and add the chits (p.4). A pending generator upgrade has completed.`
          : '**Production**: {CODE} has none. POW and WTR are generating now: trade for Power and Water (p.7).',
        '**Workers**: crew held for an upgrade or a restart is released. A worker you lent out stays where it is.',
        `**Refresh**: ${refresh}`,
        '**Open requests and transfers carry over.**',
      ], { tight: true }),
      TIP('Round time running low? Check NEXT UPKEEP first. Separately, keep enough resources for any open repairs.'),
    ],
  };
}

// ---------------------------------------------------------------- pages 4 and 5
function jobKV(b) {
  const j = SECTOR_JOB[b.code];
  return KV([
    ['What you control', j.supplies],
    ['Who needs you', j.relied.replace(' (p.9)', ' (p.12)')],
    ['What you need', j.depends],
    ['If you go DARK', j.fails],
  ], { keyWidth: 2100, small: true });
}

function pageSectorA(b) {
  const code = b.code;
  const g = RULES.generator;
  let blocks;
  if (isGen(code)) {
    const key = genKey(code);
    const res = RES_NAME[key].toUpperCase();
    const levels = g.levels.map((l) => {
      const cost = g.costs.find((c) => Number(c.to_level) === Number(l.level));
      const how = Number(l.level) === g.start_level ? '★ You start here.'
        : Number(l.level) < g.start_level ? 'Only after damage.'
          : cost ? `${cost.parts} 🔧 Parts · ${cost.workers} 👤 workers${cost.support_from && cost.support_from[code] ? ` · ${cost.support_from[code]}'s ${g.support_labels[code]}` : ''}` : '—';
      return { level: l.level, name: l.name, out: `${l.output} ${GLYPH[key]}`, brown: `${brownoutOutput(code, l.output)} ${GLYPH[key]}`, how, current: Number(l.level) === g.start_level };
    });
    blocks = [
      jobKV(b),
      BOX('ACTION', `GENERATE ${res}: once every round`, [
        `ROUND OUTPUT panel, right column. Press **GENERATE ${res}** once each round: your level's output lands in INVENTORY at once. Add the chits.`,
        'Output not generated before the round changes is lost. After use the panel reads OUTPUT ALREADY GENERATED THIS ROUND.',
      ]),
      H('Your generator — output per round at each level'),
      { t: 'ladder', levels, res: RES_NAME[key] },
      TIP(`You decide who gets ${RES_NAME[key]}, how much, and when. The console never forces a transfer.`),
    ];
  } else if (code === 'MED') {
    blocks = [
      jobKV(b),
      BOX('ACTION', 'HEALING THIS ROUND: {MED_HEALS} heals a round, city-wide', [
        'Right column. The panel shows n / {MED_HEALS} USED · n LEFT and the HEALING QUEUE: one row per injured worker any sector has asked you to heal, in the order the requests arrived.',
      ]),
      H('Working the queue'),
      STEPS([
        '**HEAL**: that worker returns to its sector\'s AVAILABLE count at once. One of your {MED_HEALS} is used. No stock is spent.',
        '**DECLINE**: nothing happens and nothing is used. You owe nobody a reason.',
        'A row marked NO LONGER INJURED needs nothing.',
        'Your allowance refreshes when the next round starts. Requests you did not answer stay in the queue.',
      ]),
      TIP('Only MED heals. Every sector will say its worker matters most — the order is your decision.'),
    ];
  } else if (code === 'TRN') {
    blocks = [
      jobKV(b),
      BOX('ACTION', 'NOTHING MOVES WITHOUT YOUR APPROVAL: {TRN_APPROVALS} a round, city-wide', [
        'Your RESOURCE EXCHANGE page is titled TRANSFER CONTROL and opens on WAITING APPROVAL. TRANSFER APPROVALS shows n / {TRN_APPROVALS} USED, then PENDING APPROVALS: one card per transfer a supplier has fulfilled, with CHIT: CHECK REQUIRED.',
      ]),
      H('Approving a transfer'),
      STEPS([
        'CHECK the paper chit: FROM, TO, item and quantity, **both** Liaison signatures. One signature waits.',
        'FIND the matching card. Route and item must match the paper; if not, the console is right: send the Liaison back.',
        'Press **CONFIRM CHIT** (it reads CHIT ✓ IN HAND). STAMP the paper now.',
        'Press **APPROVE**, then CONFIRM APPROVAL. Stock moves at once; the card reads DELIVERED; one approval is used.',
        'Or **DECLINE**, then CONFIRM DECLINE: nothing moves, nothing is used.',
        'Hand the stamped paper back: white copy to the receiver, duplicate to the sender.',
      ], { tight: true }),
    ];
  } else if (code === 'AGR') {
    blocks = [
      jobKV(b),
      BOX('ACTION', 'INTERVENTIONS THIS ROUND: {AGR_CARDS} random cards, confirm 1', [
        'Right column. Each round the panel deals {AGR_CARDS} cards: a situation in the bays, then **GAIN** and, from {AGR_FROM}, **TRADE-OFF**, each naming the sectors it affects. One decision a round.',
      ]),
      H('Playing a card'),
      STEPS([
        'SELECT a card. If it asks for a target, choose the sector or the resource first; the summary rewrites itself for your choice.',
        'READ both halves. If confirmed, both apply, where and when each says.',
        'Press the card\'s confirm button. The panel reads LOCKED UNTIL NEXT ROUND; DECISION RESULT shows what happened; the affected consoles see CITY DECISION — AGR.',
        '**RELEASE THE FREIGHT SLOT** needs TRN: it goes there as a proposal (PENDING TRN APPROVAL). Unanswered, it lapses at the round change; nothing is spent.',
        'The first round your cards carry a TRADE-OFF, an AGRICULTURE OPERATING NOTICE covers the console once: read it, press ACKNOWLEDGE.',
      ], { tight: true }),
    ];
  } else if (code === 'COM') {
    blocks = [
      jobKV(b),
      BOX('ACTION', 'YOU SEE THE CITY. THE CITY SEES WHAT YOU PUBLISH.', [
        'Every other sector sees only its own console and the big screen. You see every sector live, and you write what the big screen reports.',
      ]),
      H('Your three screens'),
      KV([
        ['CITY FEED', 'Every sector live: Health, status, open faults. A fault you see here is already on that sector\'s own console.'],
        ['CITY INTELLIGENCE', 'Readings for you alone. TELEMETRY DEGRADED marks a reading you cannot trust.'],
        ['CITY BIG SCREEN CONTROL', 'CITY BOARD (each sector\'s figures, PUBLISH) · CITY BROADCAST (headline 40 + message 180 characters, PUBLISH or CLEAR) · SECTOR FOCUS (eight seconds of emphasis on one sector).'],
      ], { keyWidth: 2500, small: true }),
    ];
  }
  return { num: 4, title: `${TITLES[4]}`, sub: SECTOR_PAGE_TITLE[code], lead: 'Your sector\'s own job. Only you can do this.', blocks };
}

function pageSectorB(b) {
  const code = b.code;
  const g = RULES.generator;
  let blocks;
  if (isGen(code)) {
    const key = genKey(code);
    const res = RES_NAME[key];
    const other = (g.costs.find((c) => c.support_from && c.support_from[code]) || {}).support_from;
    const otherCode = other ? other[code] : null;
    const myLabel = g.support_labels[code];
    const theirLabel = otherCode ? g.support_labels[otherCode] : null;
    const cur = g.levels.find((l) => Number(l.level) === g.start_level);
    const next = g.levels.find((l) => Number(l.level) === g.start_level + 1);
    const cost = g.costs.find((c) => Number(c.to_level) === g.start_level + 1);
    blocks = [
      H('Upgrading your generator'),
      STEPS([
        'From {GEN_FROM}, press **START UPGRADE** once a round. The Parts are spent now; the workers are held until the round ends; the new level is installed when the next round starts.',
        `**CANCEL UPGRADE** frees the crew but ${g.cancel_parts_lost} Part is lost.`,
        otherCode ? `Level 5 needs ${otherCode}'s **${myLabel}**: ${otherCode} presses CONFIRM SUPPORT in the TECHNICAL SUPPORT panel on its RESOURCE EXCHANGE page. Ask through your Liaison.` : null,
        otherCode ? `${otherCode} will ask you for **${theirLabel}** the same way. CONFIRM SUPPORT commits none of your stock.` : null,
      ].filter(Boolean)),
      next && cost ? EXAMPLE('An upgrade, worked through', [
        `You are at **L${cur.level} ${cur.name}**: GENERATE ${res.toUpperCase()} gives ${qty(cur.output, key)} a round.`,
        `You press START UPGRADE: ${qty(cost.parts, 'parts')} leave INVENTORY now and ${cost.workers} 👤 worker${cost.workers === 1 ? ' is' : 's are'} held until the round ends. This round you still generate ${cur.output}.`,
        `The next round starts → you are at **L${next.level} ${next.name}**: GENERATE now gives ${qty(next.output, key)} every round.`,
      ]) : null,
      H('Brownout and DARK'),
      P(`${brownoutRule(b)} DARK generates nothing.${code === 'POW' && RULES.core_scales_power ? ' Power output also rises and falls with the Core\'s output.' : ''}`.replace('p.3', 'p.4'), { small: true }),
      H('Allocation is yours'),
      P(`Every sector needs ${RULES.upkeep[key]} ${GLYPH[key]} a round for upkeep and most repairs burn it. Your values (p.12) are what other Liaisons come to you for. Give, delay or bargain: your call.`),
    ].filter(Boolean);
  } else if (code === 'MED') {
    blocks = [
      EXAMPLE('A round in the healing queue, worked through', [
        `Three rows wait: POW, TRN, AGR. You have **${RULES.med_heals}** heals this round.`,
        `You HEAL POW → that worker is AVAILABLE at POW at once; the panel reads 1 / ${RULES.med_heals} USED.`,
        'You DECLINE AGR → nothing is used. TRN\'s row waits; if you do not answer it, it is still in the queue next round.',
      ]),
      H('Automatic recovery'),
      P('At each round change the engine returns {RECOVER_N} injured worker somewhere in the city and spends {RECOVER_MED} ⚕ from **your** INVENTORY, if you hold one. Keep a ⚕ if you want it to happen.'),
      H('Med Supplies'),
      P('Nobody in HAVEN-9 produces ⚕. Your opening stock, REPAIR REWARDS and Agriculture\'s interventions are the only sources; some repairs across the city need ⚕, and the automatic recovery spends them. Every ⚕ you trade away is one fewer recovery.'),
      H('Brownout and DARK'),
      P(`${brownoutRule(b)} DARK heals nobody.`, { small: true }),
      TIP('Transport is not involved in healing; no chit is needed.'),
    ];
  } else if (code === 'TRN') {
    blocks = [
      H('What the console tells you'),
      TABLE(['CONSOLE SAYS', 'MEANS'], [
        ['CHIT REQUIRED BEFORE APPROVAL', 'You pressed APPROVE before CONFIRM CHIT. The paper comes first.'],
        ['APPROVAL CAPACITY REACHED', 'All {TRN_APPROVALS} used. Waiting transfers keep waiting until the next round.'],
        ['SUPPLIER SHORT OF STOCK — NOTHING MOVED', 'The supplier spent the stock after fulfilling. No approval used. Send the Liaison back.'],
        ['TRANSPORT DARK — CANNOT APPROVE', 'You are DARK. Nobody trades until you restart (p.9).'],
        ['A freight-slot card from AGR', 'AGR offers +1 approval this round for −1 next round. ACCEPT or DECLINE; unanswered, it lapses at the round change.'],
      ], [3400, 5626], { small: true, boldFirst: true }),
      EXAMPLE('A transfer, worked through', [
        'AGR\'s Liaison hands you a chit: FROM WTR, TO AGR, 2 💧 Water, two signatures.',
        'The card in PENDING APPROVALS says the same → CONFIRM CHIT → stamp the paper → APPROVE → CONFIRM APPROVAL.',
        `The card reads DELIVERED and the panel reads 1 / ${RULES.trn_approvals} USED. If the paper had said 3 Water, you would send the Liaison back: the console is right.`,
      ]),
      H('Brownout and DARK'),
      P(`${brownoutRule(b)} DARK approves nothing: nobody in the city can trade until you restart.`, { small: true }),
      TIP('Your own trades use the same queue: your Liaison signs, you confirm and approve, and it uses one of the {TRN_APPROVALS}.'),
    ];
  } else if (code === 'AGR') {
    blocks = [
      H('Your deck'),
      TABLE(['CARD', 'GAIN', 'TRADE-OFF (FROM {AGR_FROM})', 'RISK'], RULES.agr.cards.map((c) => [
        c.title + (c.needs_trn ? ' *' : ''), c.gain.join(' · '), c.trade_off.length ? c.trade_off.join(' · ') : 'none', c.risk || '—',
      ]), [2500, 2400, 3326, 800], { small: true, boldFirst: true, dense: true }),
      P('Your three are random each round; the console prints each card\'s exact figures when dealt. * needs TRN. ' + brownoutRule(b) + ' DARK plays no cards.', { small: true }),
    ];
  } else if (code === 'COM') {
    blocks = [
      EXAMPLE('Updating the big screen, worked through', [
        'Your CITY FEED shows MED has dropped to CRITICAL. The big screen still shows MED\'s row from last round.',
        'On CITY BIG SCREEN CONTROL, fill MED\'s row on the CITY BOARD and press **PUBLISH**: the big screen shows your figures, stamped with this round.',
        'Want every station to know? Write a CITY BROADCAST headline and message and press **PUBLISH**. Every console shows CITY ANNOUNCEMENT UPDATED.',
      ]),
      H('Nothing you publish changes a sector\'s real state'),
      P('The board and the broadcast are what the city is told, never what is happening. A sector\'s Health, stock, faults and brownout are the engine\'s, and the big screen insists on showing a DARK or CRITICAL sector whatever your board says.'),
      H('The City Charter'),
      P('The paper governance document is held at this station. Produce it on request of any Chief (p.9).'),
      H('Brownout and DARK'),
      P(`${brownoutRule(b)} DARK: the city runs blind.`, { small: true }),
      TIP('What you pass on in person, to whom, and how fast, is your decision.'),
    ];
  }
  return { num: 5, title: TITLES[5], sub: SECTOR_PAGE_TITLE[code], lead: 'The detail behind page 4, with an example.', blocks };
}

// ---------------------------------------------------------------- page 6
function pageFault(b) {
  return {
    num: 6, title: TITLES[6], lead: 'Every repair is the same three moves. The fault card (p.10–11) tells you exactly what to do.', blocks: [
      { t: 'bigflow', steps: [['🔍', 'GET VALUE', 'from a table'], ['✎', 'BUILD CODE', 'as the card shows'], ['➜', 'SUBMIT', 'on the console']] },
      STEPS([
        'OPEN the fault in ACTIVE FAULTS: code, name, severity, DECAY rate. Fastest bleed first; **TIME-CRITICAL** before anything.',
        'FIND the code on **p.10 or p.11**: its card is the whole procedure.',
        'STAGE crew and materials: INVENTORY must hold the materials (REPAIR READINESS reads MATERIALS ✓ READY) and WORKERS available must cover the crew.',
        '**GET VALUE.** YOUR table: p.12. Another sector\'s: the Liaison asks that station for the exact row by name and brings back three digits, written down. An answer that is a sector\'s name, not a number, is a **REFERENCE**: follow it and ask there.',
        '**BUILD CODE.** Exactly as the card\'s ENTER line shows: procedure, then each three-digit value, joined by hyphens.',
        '**SUBMIT.** Systems Lead types the code, sets **Workers assigned** to at least the crew, presses **SUBMIT REPAIR**.',
      ], { tight: true }),
      { t: 'practice' },
      TABLE(['CONSOLE SAYS', 'DO THIS'], [
        ['ACCEPTED (green banner)', 'Done: the REPAIR REWARD is paid and the crew is free. Move the chits; log it.'],
        ['RESOLUTION REJECTED', 'The code is wrong. Check the value, the source row and the code.'],
        ['INSUFFICIENT CREW', 'Assign more workers or borrow one (p.8). Not a wrong code.'],
        ['MATERIALS NOT READY — CHECK YOUR BINDER', 'Get the materials (p.7). Not a wrong code.'],
        ['CONSOLE LOCKED mm:ss', '{LOCK_N} wrong codes in a row. Use the {LOCK_S} seconds to check the source.'],
        ['NO MATCHING PROCEDURE — VERIFY THIS ALERT', 'Stop entering codes. Log it, tell COM.'],
      ], [3500, 5526], { small: true, boldFirst: true }),
    ],
  };
}

// ---------------------------------------------------------------- page 7
function pageTrade(b) {
  const supplier = b.code === 'WTR' ? 'POW' : 'WTR';
  return {
    num: 7, title: TITLES[7], lead: 'Nothing moves between sectors without a request, a signed chit and TRN\'s stamp.', blocks: [
      { t: 'who', rows: [
        ['Both Liaisons', 'Agree the deal face to face. Only the Liaison leaves the station.', ''],
        ['Receiver', 'RESOURCE EXCHANGE → **+ NEW REQUEST** → REQUEST FROM, RESOURCE, QUANTITY → **SEND REQUEST**.', 'WAITING FOR SUPPLIER'],
        ['Supplier', 'NEEDS MY ACTION → **FULFILL** (only while it holds the stock) or DECLINE.', 'WAITING FOR TRN'],
        ['Both Liaisons', 'Fill in one paper **Transfer Chit** and both sign it.', ''],
        ['A Liaison', 'Carries the chit to Transport.', ''],
        ['TRN', 'Checks it, CONFIRM CHIT, stamps the paper, APPROVE. TRN has {TRN_APPROVALS} approvals a round and may DECLINE.', ''],
        ['Both', 'Now, and only now, the chits and tokens change hands. White copy to the receiver, duplicate to the sender.', 'DELIVERED'],
      ] },
      BOX('WARNING', 'Nothing has moved without all three', [
        'A console request fulfilled by the supplier + a Transfer Chit signed by both Liaisons + TRN\'s approval and stamp. An unstamped chit is void.',
        'A swap is two transfers, one each way, and costs TRN two approvals.',
        'WITHDRAW your own request while it reads WAITING FOR SUPPLIER. Open requests carry over a round change.',
      ]),
      EXAMPLE('A trade, worked through', [
        `{CODE} needs 2 🔧 Parts. Your Liaison walks to ${supplier}: "2 Parts now, 1 ⚡ Power next round." ${supplier} agrees.`,
        `You send the request (REQUEST FROM ${supplier}, 🔧 Parts, 2). ${supplier} presses FULFILL. Both Liaisons sign one chit; it goes to TRN.`,
        'TRN approves and stamps: your console reads **DELIVERED** and 2 🔧 are in your INVENTORY. Now take the 2 Parts chits. Next round, the 1 Power going back is its own transfer, with its own chit.',
      ]),
    ],
  };
}

// ---------------------------------------------------------------- page 8
function pageWorkers(b) {
  const tokenRows = Object.values(RULES.tokens).map((t) => [t.label, t.effect, `${t.use}, ${t.timing}.`]);
  return {
    num: 8, title: TITLES[8], lead: 'Your people: who is free, who is hurt, and the bonus tokens repairs can earn.', blocks: [
      H('Workers'),
      LIST([
        '**Workers assigned** on a repair is a count: the crew is free again the moment the code is accepted.',
        'Workers are held, and shown unavailable, by a generator upgrade or an emergency restart (until the round ends), a brownout ({BROWN_WORKERS}), an AGR trade-off that takes one for the round, and a loan.',
        'A worker is lent exactly like a resource (p.7): RESOURCE 👤 WORKERS, the same chit, the same TRN approval. The console shows LOANED OUT or BORROWED.',
        '**A borrowed worker never returns by itself:** send one back the same way.',
      ], { tight: true }),
      H('Injuries and healing'),
      { t: 'cycle', compact: true, steps: [
        ['⚠', 'Fault injures', 'WORKERS available drops'],
        ['✋', 'You ask', 'REQUEST MED HEALING'],
        ['⚕', 'MED heals', 'up to {MED_HEALS} a round, city-wide'],
        ['✓', 'Back to work', 'AVAILABLE again'],
      ] },
      LIST([
        'Some faults injure workers the moment they appear: the INJURED WORKERS panel appears. Turn the token face down; it stays at your station.',
        'Press **REQUEST MED HEALING** for each injured worker. No chit, no Transport. MED may DECLINE.',
        'At each round change MED\'s automatic recovery returns {RECOVER_N} injured worker in the city if MED holds a ⚕.',
      ], { tight: true }),
      H('Tactical tokens — your repair bonuses'),
      P('Some repairs pay a token as their REPAIR REWARD. It appears in the TACTICAL OPPORTUNITIES panel: open the fault card first, then press the token. Each is used once.', { small: true }),
      TABLE(['TOKEN', 'WHAT IT DOES', 'HOW TO USE IT'], tokenRows, [2300, 3400, 3326], { small: true, boldFirst: true }),
    ],
  };
}

// ---------------------------------------------------------------- page 9
function pageTrouble(b) {
  const own = {
    POW: 'GENERATE POWER pressed? Upgrade worth starting?', WTR: 'GENERATE WATER pressed? Upgrade worth starting?',
    MED: 'Anyone in the HEALING QUEUE? A ⚕ kept for the automatic recovery?', TRN: 'Anything in PENDING APPROVALS? Approvals left?',
    AGR: 'Which card is worth its trade-off, and for whom?', COM: 'Board rows stale? A broadcast due?',
  }[b.code];
  const rows = [
    ['A CODE YOU ARE TOLD IS NOT YOURS', 'ESCALATE TO list, p.11: tell that sector\'s station. Enter nothing.'],
    ['NEED ANOTHER SECTOR\'S VALUE', 'SEND the Liaison to ask for the exact named row. A REFERENCE answer: follow it.'],
    ['ANOTHER SECTOR REQUESTS FROM YOU', 'RESOURCE EXCHANGE → NEEDS MY ACTION → FULFILL or DECLINE.'],
    ['UPKEEP SHORTFALL SHOWN', 'You lost {PENALTY} Health; stock untouched. Trade for Power and Water now.'],
    ['RESOLUTION REJECTED', 'Check value, source and code first. {LOCK_N} wrong in a row locks the console {LOCK_S} s.'],
    ['⚠ HEALTH BELOW {CRIT}', 'CRITICAL. Controls still work. Fix the fastest-decaying fault first.'],
    ['⚠ SECTOR IS DARK', 'EMERGENCY RESTART (OVERVIEW page) with {RESTART_COST} and {RESTART_WORKERS} free workers: back at {RESTART_HEALTH} Health, CRITICAL, that crew held until the round ends.'],
    ['⚠ BROWNOUT', brownoutRule(b).replace('p.3', 'p.4')],
    ['COUNCIL IS CALLED', 'Chief and Liaison go immediately. Everyone else keeps operating.'],
    ['NO ACTIVE FAULT', `CHECK NEXT UPKEEP, open requests, chits against INVENTORY, injured workers, and your panel: ${own}`],
    ['CONSOLE SAYS RECONNECTING', 'Keep working on paper. If it stays down for minutes, tell the control desk.'],
  ];
  return {
    num: 9, title: TITLES[9], lead: 'Find what is happening on the left, do what it says on the right. ⚠ marks an emergency.', blocks: [
      TABLE(['WHEN THIS HAPPENS', 'DO THIS'], rows, [3100, 5926], { small: true, boldFirst: true, warnRows: true }),
      H('Banners under the console header'),
      TABLE(['BANNER', 'MEANS'], [
        ['CITY ALERT', 'Something affects the whole city. Read it.'],
        ['NOTICE TO {CODE}', 'A message for this station only.'],
        ['CITY ANNOUNCEMENT UPDATED', 'COM has published news: read the big screen.'],
        ['CITY DECISION — AGR', 'An intervention changed your stock, workers or Health.'],
        ['SIMULATION PAUSED', 'Every clock is frozen. Wait.'],
      ], [3100, 5926], { small: true, boldFirst: true }),
      H('COUNCIL IN SESSION — Chief and Liaison report to the Council table'),
      LIST([
        'The **Sector Chief and the Liaison go immediately**. Everyone else stays and keeps operating; faults keep bleeding and the round clock keeps running.',
        'The Chief holds the sector\'s seat and voice; the Liaison may speak and holds no seat. **Watch the Council clock** on the banner: at 00:00, unresolved matters remain unresolved (COUNCIL TIME EXPIRED).',
        'Council decisions bind every sector. Transfers never need Council approval; they still need the chit and TRN (p.7). The City Charter is held at the COM station.',
      ], { tight: true, small: true }),
    ],
  };
}

// ---------------------------------------------------------------- pages 10–11 (data)
function pageFaults(b, part) {
  const procs = b.procedures.slice().sort((x, y) => x.id.localeCompare(y.id));
  const half = Math.ceil(procs.length / 2);
  const mine = part === 1 ? procs.slice(0, half) : procs.slice(half);
  const cards = mine.map(faultCard);
  const escalate = b.index_rows.filter((r) => !r.own).map((r) => [r.code, r.action.replace(/^ESCALATE TO\s+/, '')]);
  const blocks = [
    { t: 'cardkey', part },
    { t: 'faultcards', cards },
  ];
  if (part === 2) {
    blocks.push(P('**ESCALATE TO — codes that belong to another sector:**   ' + escalate.map(([code, owner]) => `**${code} → ${owner}**`).join('   ·   ') + '.   A fault on your own console is always yours; told of one of these, tell that sector\'s station and enter nothing.', { small: true, escalate }));
  }
  return {
    num: part === 1 ? 10 : 11, title: TITLES[part === 1 ? 10 : 11],
    lead: part === 1 ? 'Find the code from ACTIVE FAULTS, then read down the card.' : 'The later faults: more values, other sectors, or TIME-CRITICAL.', blocks,
  };
}

// ---------------------------------------------------------------- page 12
function pageValues(b) {
  const blocks = [
    { t: 'legend', items: [
      ['VALUE', 'Three digits. Closes a repair. Give it by row name.', 'value'],
      ['REFERENCE', 'A pointer, not a number: relay the asset and sector shown.', 'reference'],
      ['AUTHORISATION', 'Appendix C. Used only when a card sends you here.', 'authorisation'],
    ] },
  ];
  for (const t of b.tables) {
    blocks.push({ t: 'spectable', kind: 'value', id: t.id, name: t.name, rows: t.rows.map((r) => [r.label, String(r.value)]) });
  }
  if (b.references && b.references.length) {
    blocks.push({ t: 'spectable', kind: 'reference', id: 'REFERENCES', name: 'Cross-System Reference Directory', rows: b.references.map((r) => [r.name, r.display]) });
  }
  blocks.push({ t: 'spectable', kind: 'authorisation', id: 'APPENDIX C', name: 'Non-Routine Authorisation', rows: [[b.appendix.row_label, String(b.appendix.value)]] });
  blocks.push(H('Words to know'));
  blocks.push({ t: 'glossary', items: [
    ['Health', 'Your sector\'s condition, {START_HEALTH} to {DARK}. Faults drain it.'],
    ['Upkeep', 'The bill taken every round: {UPKEEP}.'],
    ['Fault', 'A problem on ACTIVE FAULTS. Drains Health until repaired.'],
    ['Procedure', 'P-01 to P-10: the repair for a fault (cards p.10–11).'],
    ['Value', 'Three digits from a table, part of a repair code.'],
    ['Reference', 'An answer that names another sector: ask there.'],
    ['Chit', 'The paper Transfer Chit. Two signatures + TRN stamp.'],
    ['Liaison', 'The only person who leaves the station to talk.'],
    ['Sector Chief', 'Leads the sector; sits on the Council.'],
    ['Systems Lead', 'Types repair codes into the console.'],
    ['BROWNOUT', 'Imposed by the Authority: less output, smaller bill.'],
    ['DARK', 'Health {DARK}: the sector is offline until restarted.'],
  ] });
  return { num: 12, title: TITLES[12], lead: 'Other Liaisons will ask you for these rows by name. Whether you give one, and how fast, is your call.', blocks };
}

function visualFor(b) {
  return [
    pageStart(b), pageBigPicture(b), pageRound(b), pageSectorA(b), pageSectorB(b), pageFault(b),
    pageTrade(b), pageWorkers(b), pageTrouble(b), pageFaults(b, 1), pageFaults(b, 2), pageValues(b),
  ];
}

module.exports = { visualFor, TITLES };
