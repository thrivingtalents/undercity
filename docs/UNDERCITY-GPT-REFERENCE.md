# UNDERCITY — Complete Project Reference (for GPT / AI assistants)

> **What this file is.** A single, self-contained explanation of the whole UNDERCITY project — the
> learning design, the game rules, the software, the printed kit, the configuration, the content
> pipeline and the history of decisions. It is written so that an AI assistant (ChatGPT, Claude, …)
> can answer questions, draft documents or plan changes **without seeing the code**.
>
> **Accurate as of:** commit `eb6521b` (2026-10-13, "Audit 2026-10-13, part 3"), branch `Faiz-1`.
> Where the older design documents in `docs/` disagree with this file, this file describes what the
> code does today.
>
> **Answer codes are deliberately not in this file.** They live in `content/*.json` and the printed
> Answer Key (facilitator only).

---

## 0. Instructions for the AI reading this

1. **Use the project's own words.** Sectors are POW, WTR, MED, TRN, AGR, COM. A sector's life is
   called **HEALTH** on participant-facing material (the engine field is `integrity`). Rounds are
   only ever "Round 0" … "Round 7" — never a descriptive name (see §13).
2. **The software is the world engine, not the product.** The product is the measurement and debrief
   methodology; the simulation is the stimulus that forces useful conversation. Suggestions that
   automate away talking, walking, negotiating or reading the binder go against the design.
3. **Balance lives in configuration, not in code.** Every number is in a scenario file
   (`config/scenarios/haven9-standard.json`) and editable live by the facilitator. Nothing has been
   formally playtested; treat every number as a starting point.
4. **Paper and server must never disagree.** All fault content is generated from one spreadsheet;
   never suggest hand-editing `content/*.json` or a printed binder value.
5. **Respect the deliberate non-features** (§14): no chat, no digital transfer chit, no automatic
   triage, no automatic fault firing, no participant accounts, no behavioural scoring in the app.
6. When a design changed over time, §15 lists what was **superseded** — do not propose bringing back
   a superseded mechanic unless the user asks.

---

## 1. What UNDERCITY is

UNDERCITY is a **hybrid physical–digital crisis-leadership simulation** built for **Thriving Talents**
(corporate learning & development). Corporate teams usually cannot see their own behaviour under
pressure — domination, passivity, withheld information, dialogue that kills psychological safety.
UNDERCITY manufactures a controlled stress gradient so those behaviours surface on purpose, records
what happened, and feeds a debrief.

- **Cohort:** 18–36 participants at six sector tables (3–6 per table).
- **Format:** physical tables, printed binders, paper Transfer Chits, a projector "Big Screen", one
  laptop per table, and a facilitator ("Game Master") running a control console.
- **Engine model:** "Wizard of Oz" — the facilitator fires every fault and event by hand. There is no
  automated cascade AI.
- **Measurement:** one microphone per table (post-hoc transcription is outside this codebase); the
  server writes every state change to `runlog.jsonl`, which feeds the in-app Session Review
  (counts and durations only — interpretation is the facilitator's).
- **Flagship output:** a neutral **Round 3 vs Round 7** comparison (same people, early learning
  peak vs late mixed pressure).
- **Privacy:** individual analytics go to the participant only; the client organisation receives
  aggregate team patterns. A consent pack (PDPA) is signed before play.

### The narrative frame (60-second premise)

> The surface has been uninhabitable for 40 years. Your city — **HAVEN-9** — survives 300 metres
> underground, kept alive by six interdependent sector systems and a geothermal **Core**. This
> morning, Core output began degrading. You are the sector leadership councils. You have one shift
> to keep HAVEN-9 alive.

Tone: grounded techno-realism (systems failure and scarcity), no combat or horror.

---

## 2. The world

### 2.1 The six sectors

| Code | Name | Produces in the build | Role in the design |
|---|---|---|---|
| **POW** | Power Grid | Power (+3 a round, by pressing GENERATE) | Everyone needs power → natural broker; watch for domination |
| **WTR** | Water & Filtration | Water (+3 a round, by pressing GENERATE) | Mutual hostage relationship with POW → negotiation engine |
| **MED** | Medical Bay | Nothing (stock is finite) — **heals injured workers** (3 a round) | Moral weight; strongest claim in triage |
| **TRN** | Transport & Tunnels | Nothing — **approves every resource transfer** (3 a round) | Controls the speed of all trades → choke point |
| **AGR** | Agriculture | Nothing — plays **one decision card a round** (gain + trade-off) | Long-term vs short-term prioritisation |
| **COM** | Comms & Sensors | Nothing — **owns the city's public information** (Big Screen board + broadcast) and sees other sectors' faults live | Asymmetric-information engine |

Sector colours (wall): POW #FFB31A · WTR #22C7F2 · MED #FF4148 · TRN #E7EDF2 · AGR #66D72E · COM #A855F7.

### 2.2 Resources

| Resource | Glyph | Source | Notes |
|---|---|---|---|
| Power | ⚡ | POW generates | Paid as upkeep by everyone |
| Water | 💧 | WTR generates | Paid as upkeep by everyone |
| Spare Parts | 🔧 | Nobody produces them — fixed scarce stock, fault rewards, AGR cards | The scarcity driver; repairs consume them |
| Med Supplies | ⚕ | Nobody produces them (decision 2026-09-18) | Opening stock, fault rewards, AGR cards |
| Workers | 👤 | **5 per sector at start** (was 8 until 2026-10-06) | Counts, not individuals. Injured by faults/events, healed by MED |

There is **no Food resource** in the build (the original spec mentioned one; AGR produces nothing).

**Starting position, every sector (HAVEN-9 STANDARD):** Health 100, 5 workers, stock
3 Power · 3 Water · 3 Parts · 1 Med. **Upkeep every round:** 2 Power + 1 Water.

### 2.3 Health and status words

Each sector has HEALTH 0–100. The server computes one status word from the scenario thresholds;
no client carries a number of its own.

| Word | Rule (default) |
|---|---|
| STABLE | Health ≥ 70 (`degraded_below` 70) |
| DEGRADED | 30 ≤ Health < 70 |
| CRITICAL | Health < 30 (`critical_below` 30) — red wash on the console, red card on the wall |
| BROWNOUT | Set by the facilitator (the room's Council decision); reduced capability, never elimination |
| DARK | Health 0 (`dark_at` 0) — console locks behind an offline curtain; can be revived by EMERGENCY RESTART |

A BROWNOUT sector keeps the word BROWNOUT however hurt it is, but still gets the red critical
treatment if its health falls under 30.

### 2.4 The Core

A city-wide geothermal **Core output** (starts 100 %, presets 100/90/…/40). The facilitator sets it
(scenario timelines drop it in Round 3 to 60 % and in Round 4 to 70 %). It scales POW's generation
and appears on the wall as CORE STABILITY. An aggregate **city stability** score is computed but is
**Admin-only** — it never appears on the wall or consoles.

---

## 3. The shape of a session

### 3.1 The day

Arrival → orientation → **one continuous shift of eight timed rounds** → lunch → Debrief 1 (the
person) → Debrief 2 (the delta and the commitment). No rest screens, breathers or debrief takeovers
exist inside the shift. The facilitator's minute-by-minute runbook is the **Facilitator Guidebook**
(generated by `tools/kit/build_guidebook.js`).

### 3.2 The eight rounds (`lib/rounds.json`)

| Round | Length | Facilitator-only purpose |
|---|---|---|
| Round 0 | 20 min | Orientation: roles, console, binder, basic operations |
| Round 1 | 15 min | Normal operations and basic fault resolution — baseline capture |
| Round 2 | 15 min | Cross-sector interaction, resources, transfers, AGR trade-offs begin |
| Round 3 | 12 min | Advanced dependency and the Reference Chain — learning-phase peak (debrief "before") |
| Round 4 | 8 min | Mixed operations begin |
| Round 5 | 10 min | Competing priorities, medium-high pressure |
| Round 6 | 10 min | Cascading pressure; earlier trade-offs land |
| Round 7 | 10 min | Final round, city-wide prioritisation (debrief "after") |

Rounds 0–3 **teach**; Rounds 4–7 **mix** everything under rising pressure. Phases in the engine are
`ROUND_0 … ROUND_7` then `ENDED` — the phase *is* the round.

### 3.3 People and roles

- **Facilitator / Game Master** — runs `/admin` (the control console) for the whole shift.
- **Each table** — a Systems Lead at the laptop, plus roles from the Role Cards (liaisons who walk
  to other tables, etc.). Tables join by URL or join code; they are anonymous.
- **The Council** — liaisons and chiefs called to the centre table for a timed discussion.

### 3.4 Physical kit (14 documents in `kit/`, also a B&W edition)

| Document | Audience |
|---|---|
| Six **Sector Binders** (nine pages each, "zero-briefing" field manual) | Participants |
| **Station Operations Log** (one loose sheet per sector) | Participants |
| **Fault Cards** — 60 cards, four landscape A4 sheets, 15 per sheet (optional props; the console is the real alert) | Participants |
| **City Charter** (incl. the Continuity Order form) | Participants |
| **Role Cards** | Participants |
| **Transfer Chits** (signed by both liaisons, stamped by TRN) | Participants |
| **Consent Pack + Table Tents** | Participants |
| **Answer Key** | Facilitator only |
| **Facilitator Guidebook** (runbook) | Facilitator only |

Binder page plan: 1 Start here — your sector · 2 Running each round · 3 Your sector control · 4 When a
fault appears · 5 Trading, workers & healing · 6 Quick actions & Council · 7–8 Faults & repairs (fault
cards) · 9 Specifications, references & authorisations (the values other sectors need).

---

## 4. The screens

One Node server, one authoritative game state per session, every screen updated live over one
websocket. A laptop that drops and rejoins gets the current state; timers are server-authoritative.

| Screen | Who | LAN URL | Hosted URL |
|---|---|---|---|
| **Wall / Big Screen** | Projector, whole room | `/wall` | `/s/<CODE>/wall` |
| **Sector console** | One laptop per table | `/sector/POW` … `/sector/COM` | `/j/<JOIN CODE>` → own sector |
| **Control console (Admin)** | Facilitator | `/admin?token=…` (also `/control`) | `/s/<CODE>/control?token=…` |
| Map calibration | Facilitator | `/calibrate` | `/s/<CODE>/calibrate` |
| Legacy cross-section map | Projector (alt.) | `/bigscreen` | `/s/<CODE>/bigscreen` |
| Sessions panel (accounts, join links, print kit) | Facilitator, hosted only | — | `/admin` |

### 4.1 The Wall (display-only, Big Screen contract v15)

Four bands, nothing to press:
1. **Command bar** — HAVEN-9 · phase/round (ROUND 02) · **CORE STABILITY** (largest type) · ROUND TIME
   countdown (amber < 2:00, red < 1:00, pulsing in the last 10 s) · LIVE.
2. **Alert strip** — only while something needs the room, max 4 chips, in priority order: facilitator
   alert → DARK sectors → CRITICAL sectors → core insufficiency → Council → transfers waiting for TRN →
   recent announcement → active city event.
3. **The map** — a looping HAVEN-9 video with a calibrated overlay per sector (state tint, CRITICAL /
   DARK / BROWNOUT word, one fault badge, transfer routes that light while something moves, a Core that
   glows with its stability). Sector regions are measured once at `/calibrate` and stored normalised in
   `mapConfig/haven9-map-regions.json`.
4. **Six SECTOR STATUS cards** (fixed order) — icon, code, HEALTH % with a horizontal bar, status word,
   and **COM's reported figures** with the round they were filed in (e.g. `R1 ⚡7 💧2 🔧5 ⚕1`) or
   AWAITING REPORT. Below: COM's **CITY BROADCAST** or STANDBY.

The wall **never** shows real inventory, a city score, an answer key, a procedure or a round name.
STABLE/DEGRADED never animate; only CRITICAL breathes. On a round change it flashes "ROUND n" for 3 s.

### 4.2 The Sector console

"What's wrong · how long · what we have · what to enter." Header: sector name, status, HEALTH,
CURRENT ROUND, ROUND TIME, LIVE. Pages: OVERVIEW · EXCHANGE, and for COM two more (CITY BIG SCREEN
CONTROL, INTELLIGENCE).

- **Fault list → fault card → resolution console** (crew + materials + code; 3 wrong codes in a row →
  20 s lockout). The card shows what is wrong, decay rate and REPAIR REWARD — never the crew, the
  materials, the procedure or where to look ("consult your binder").
- **TACTICAL OPPORTUNITIES** panel (reward tokens, §6.3).
- **NEXT UPKEEP** panel (READY / SHORTFALL from real stock) and the last upkeep result.
- **RESOURCE REQUESTS** (§6.6) and the injured-worker panel (REQUEST MED HEALING).
- **Role panel:** POW/WTR ROUND OUTPUT (GENERATE, generator upgrades) · MED HEALING THIS ROUND (queue +
  HEAL) · TRN TRANSFER APPROVALS THIS ROUND (queue + APPROVE) · AGR INTERVENTIONS THIS ROUND (decision
  cards) · COM CITY BIG SCREEN CONTROL.
- Overlays: CRITICAL red wash (click-through), DARK offline curtain (with EMERGENCY RESTART), SIMULATION
  PAUSED, facilitator alert takeover, city-event green/red wash, Council summons banner + clock.
- A table never sees another table's stock; the city's reported board lives on the wall, other tables
  only get a "CITY ANNOUNCEMENT UPDATED" nudge.

### 4.3 The Control console (Admin v16+)

- **Top bar:** PHASE · ROUND · ROUND TIME (+ status READY / RUNNING / PAUSED / EXPIRED) · CORE, and
  START / PAUSE / NEXT ROUND (‹ PREV ROUND, END SIMULATION). A **TIMER ▾** popover adjusts the round
  clock (−2/−1/−30 s, +30 s/+1/+2/+5 min, SET MM:SS, RESET TO ROUND LENGTH). ••• menu: audio, URLs,
  snapshot, export, settings, map calibration, RESET SESSION (typed word + reason).
- **OVERVIEW:** session progress strip (ROUND 0 … END), grouped quick actions (TRIGGER FAULT, CORE −10 %,
  INJURE WORKER, BROWNOUT, ANNOUNCEMENT, ALERT, PAUSE, CALL COUNCIL), NEEDS ATTENTION, six observational
  sector cards (real inventory, health, workers, faults, upkeep readiness, LAST UPKEEP), system
  summaries, recent activity. **OPEN SECTOR** opens a drawer with full detail and admin actions
  (RESOURCE CONTROL, token grant/revoke, …).
- **EVENTS:** FAULTS (ACTIVE · SCHEDULED · LIBRARY with filters by round/section/procedure, a trigger
  preview showing values, sources, answer, crew, materials, decay and reward) · FALSE TELEMETRY ·
  TIMELINE (runbook beats, FIRE/SKIP/DELAY) · PRESSURE (scenario events, rolling blackout) · CITY EVENTS.
- **CITY SYSTEMS:** transfers, workforce & MED, COM real-vs-reported, AGR (hand, reroll, force, bench),
  core, ADMIN OVERRIDES log.
- **SESSION REVIEW (debrief):** filtered event log, override log, per-round analysis, Round 3 vs
  Round 7, export.
- Every direct change to authoritative state shows current → proposed, asks for a reason, and writes an
  `admin_override` audit event.

---

## 5. Time: rounds and the round timer

- **One clock per round.** Every round change loads the new round's length in **READY**; time never
  carries over. START runs it, PAUSE holds the exact second, RESET returns to the full length.
- **00:00 moves nothing.** The timer says EXPIRED / "ROUND n TIME IS UP"; the facilitator presses NEXT
  ROUND when ready. The game never advances itself.
- **Session PAUSE** freezes everything (round timer, fault decay, Council clock, temporary effects);
  RESUME continues from the exact remaining times.
- **NEXT ROUND / START play nothing** to the room (since 2026-10-06): no alert, no sound — the wall
  flashes ROUND n. The R4–R7 transition broadcasts (TRAINING PROTOCOLS CONCLUDED, SYSTEM LOAD
  INCREASING, CASCADE CONDITIONS DETECTED, FINAL OPERATING WINDOW) wait READY on the timeline for the
  facilitator to FIRE.
- **A round is refreshed once**, the first time the city enters it: TRN/MED allowances reset, AGR is
  dealt a new hand, "this round" effects end, "next round" consequences land, false telemetry and AGR
  decision notices from the old round expire. Going back (PREV) or restarting a round only reloads the
  timer.
- **Leaving a round that was played** (its timer was started at least once) charges that round's
  upkeep exactly once (§6.4).
- **END SIMULATION is final**: every participant intent, the clock, AGR, Council and fault firing are
  gated off. PREV from ENDED resumes the round the city ended in.
- Clients count down from the server's `target_end_at` with a server-time offset, so refreshes and
  reconnects are drift-free. The server ticks once a second.

---

## 6. Game systems

### 6.1 Faults — the core loop

1. The facilitator **fires a fault by hand** from the library (or presses a READY timeline beat).
   No round button, timer, preset delay or scenario beat ever fires one by itself (since 2026-10-04).
2. The sector's console shows the alert, code (e.g. `F-201`), name, symptom, decay rate, REPAIR
   REWARD. Optionally the facilitator hands over the printed fault card.
3. The team looks the code up in its **binder fault index** → a procedure page (`P-03` …), which names
   the **crew**, the **materials**, and where each **value** lives — often another sector's binder
   (page 9), sometimes a chain of references.
4. The team gathers values and resources (talking, walking, trading — the point of the game), assigns
   crew, enters the **resolution code**.
5. The server checks crew ≥ requirement, materials in the real tray, and the code. **Wrong code** →
   attempt logged ("REJECTED — verify procedure"); 3 consecutive wrong codes → console locked 20 s.
   **Materials short** → refused, nothing consumed, "MATERIALS NOT READY" (never says which).
   **Correct** → materials leave the tray, decay stops, the wall credits the sector, the fixed reward
   is paid.

**Decay is the only clock on a fault.** A fault has no deadline and stays solvable; it bleeds HEALTH
at its `decay_per_min` until resolved (Round 0 faults and reference chains decay 0).

**Resolution code format:** `[Procedure]-[Value1]` · `[Procedure]-[V1]-[V2]` · `[Procedure]-[V1]-[V2]-[V3]`.
Values are three-digit numbers unique per table cell, so an overheard number is useless without
knowing its table. The server holds an array of valid codes per fault (no parsing).

**Two structural shapes:**
- **F-201 has two valid codes** — the **seeded discrepancy / psychological-safety probe**: the WTR
  binder prints reservoir pressure **340**, telemetry shows **290**. Both are accepted; the transcript
  reveals who noticed and spoke up. Never "fix" it. (The 290 currently shows only on `/bigscreen`, not
  `/wall` — open item.)
- A fault **may have zero** valid codes (a ghost / false alarm, every submission answers
  `no_procedure`). The engine supports it; the deck has carried none since 2026-09-27.

### 6.2 The fault deck — 60 faults, 10 per sector

| Section | Faults | Procedure | Shape |
|---|---|---|---|
| Round 0 (tutorial) | F-001…F-006 (one per sector) | P-01 | ▲, crew 1, no decay |
| Round 1 | F-101…F-106 | P-02 | ▲, crew 1, one value |
| Round 2 | F-201…F-212 (two per sector) | P-03 / P-04 | ▲▲, crew 2–3, value from another sector |
| Round 3 | F-301…F-306 | P-05 | ▲▲▲, two values |
| Round 4 | F-401…F-406 | P-06 | ▲▲, buried appendices raided |
| **Reference Chain** | F-501…F-512 (two per sector) | P-07 (one hop) / P-08 (two hops, **three values**) | The sector you are sent to holds a **pointer** ("Turbine D [POW]"), not a number; max depth two external sectors |
| **Late Shift** | F-601…F-612 (two per sector) | P-09 (▲▲, **three values**, decay 2.0) / P-10 (▲▲▲, **TIME-CRITICAL**, two values, decay 3.0) | For Round 4 onward |

The "round" on a fault is now **only the library's grouping**; any fault can be fired at any time.
Reference-chain and late-shift faults are generated from structural spec files
(`spec/reference_chain_faults.json`, `spec/late_shift_faults.json`) whose generators resolve the
values from `content/specs.json` — no three-digit value is ever typed outside the workbook. Generator
rules prevent "shortcuts" (a chain may not end on a row the requesting sector already visits).

A full index (no codes) is in Appendix A.

### 6.3 Fault rewards and tactical tokens (rewards v2, balanced v2.1)

Every fault pays **one fixed reward**, once, only on its authoritative completion (`lib/fault-rewards.json`)
— never rolled, never chosen, never for a wrong code, refresh or reconnect.

- **RESOURCE** — one unit into the resolving sector's real tray (Parts, Med or Power).
- **INTEGRITY** — +5 Health, capped at 100, never revives DARK.
- **OPPORTUNITY** — a single-use token in TACTICAL OPPORTUNITIES:
  - **RESERVE CREW** — +1 temporary worker for one repair (armed on a card before the attempt).
  - **SECOND CHANCE** — the last rejected code does not count toward the lockout (or lifts the lock it caused).
  - **EMERGENCY REPAIR KIT** — one repair needs one part fewer (never below zero).
  - **STABILISER** — blocks one unresolved fault's next minute of decay.

**Balance matrix (since 2026-10-05):** every sector's ten faults pay **3 Parts, 1 Med, 1 Power, 0 Water,
3 × +5 Health, 2 tokens** (one RESERVE CREW/SECOND CHANCE + one REPAIR KIT/STABILISER) — same
opportunity, different journey. No Health reward before Round 2. Library rule: P-07 pays +1 Power,
P-08 a token, P-09 +1 Parts, P-10 +5 Health. Enforced by `test/reward-balance.test.js`; documented in
`docs/fault-reward-balance.md`. The classic "+5 Health on every repair" (`resolve_recovery`) is 0.

The facilitator can grant/revoke tokens (audited); a facilitator force-clear pays nothing by default.

### 6.4 Economy: generation, upkeep, brownout, restart, upgrades

- **Generation:** POW and WTR press **GENERATE** once a round (+3 into their own tray). POW's output
  scales with Core output; brownout cuts it (WTR ×0.5, POW ×0.25, floored).
- **Generator upgrades** (POW/WTR, from Round 1): levels 1–5 (EMERGENCY 2 · STANDARD 3 · ENHANCED 4 ·
  HIGH OUTPUT 5 · MAXIMUM 6), start at level 2. Upgrading costs parts and workers for a round (level 5
  needs support from the other utility: COOLING CALIBRATION / PUMP LOAD SUPPORT); cancelling loses a part.
- **Upkeep** — charged when the facilitator moves out of a played round: **2 Power + 1 Water** per
  sector (× brownout multiplier, + any AGR/city-event obligations). **All or nothing:** if every unit is
  in stock it is deducted (PAID); otherwise **nothing** is deducted and the sector loses a flat
  **−10 Health** once (UNPAID). Recorded per round per sector, so it can never be charged twice
  (PREV/NEXT, restart, PROCESS UPKEEP NOW, reconnects are all safe).
- The same economy pass also does injured-worker recovery (MED spends med supplies), brownout effects
  and the city-stability recalculation.
- **Brownout effects** (scenario `brownout_effects`): production ×0.5 (POW ×0.25), upkeep delivery ×0.5,
  2 workers held, slow decay 0.5/min; COM loses telemetry; TRN drops to 1 approval. The engine also has a
  **brownout preserve** choice (KEEP FULL OUTPUT / KEEP ONE MORE WORKER / STOP THE PASSIVE BLEED / KEEP
  TWO APPROVALS / KEEP THE TELEMETRY FEED) — no console UI for it yet (owner decision pending).
- **EMERGENCY RESTART** (a DARK sector only): costs 2 Parts + 1 Power + 1 Water and 2 workers held for
  the round; the sector returns at Health 20.
- **Rolling blackout** (facilitator lever): sectors go dark two at a time on an interval — the "no
  decision" punishment from the original Council design, now applied by hand.

Three master switches decide how much the computer does: `auto_economy` (on), `deduct_resources_on_resolve`
(on), `resolve_requires_resources` (on in HAVEN-9 STANDARD).

### 6.5 Workforce and healing

- Workers are counts: active, injured, committed (to a repair/upgrade/restart), loaned, held by brownout,
  plus temporary `extra_workers` from cards and events.
- Faults and events injure workers. **REQUEST MED HEALING** sends one request to Medical Bay (no sector
  to choose). **Only MED heals**, from its queue, **3 heals a round**; a refusal costs nothing; a worker
  already healed elsewhere is re-checked and refused.
- Worker loans go through the request/transfer chain (WORKERS is in the request dropdown). A sector can
  only lend `active − committed − brownout hold` (never temporary crew).

### 6.6 Requests and transfers (one door, one journey — spec v20)

- The paper **Transfer Chit** and the face-to-face negotiation stay physical. No messaging anywhere.
- A table has **one door: REQUEST RESOURCE** (from a named sector, a resource, a quantity). A request
  moves and approves nothing; it lands on the supplier's screen with a banner and sound.
- Only the **supplier** may **ACCEPT** or **DECLINE**. Accepting raises the linked transfer (supplier
  consent, not approval).
- **Only TRN approves.** Transport confirms the signed chit is in hand (CHIT ✓ IN HAND), then APPROVE —
  the supplier's shelf is re-checked and stock moves in full or not at all. **3 approvals a round**;
  a refusal costs nothing.
- One journey card tracks it end to end: WAITING FOR SUPPLIER → WAITING FOR TRN → DELIVERED (or
  DECLINED / TRN DECLINED / CANCELLED / EXPIRED). Direct participant transfers are refused
  (`allow_direct_participant_transfer: false`).
- TRN also has a once-a-round **emergency movement** valve (costs TRN 5 Health) in the engine — no
  console UI yet.
- The facilitator can force an approval or a heal, reset counters and expire queues (flagged as
  overrides).

### 6.7 COM — the city's public information

- **City board (CITY BIG SCREEN CONTROL):** six cards (POW/WTR, MED/TRN, AGR/COM), each with four figures
  (power, water, parts, med) and PUBLISH. COM types them **by hand**; nothing syncs them from real stock.
  Each row is stamped with the round it was filed in, shown on the wall as `R1` with freshness
  CURRENT / STALE (1 round old) / OUTDATED (2+) / NOT UPDATED. **Stale or wrong information is the
  exercise** — the gap between a sector at 42 % and COM reporting healthy figures is debrief material.
  COM reports figures only, never a condition word (removed 2026-09-25).
- **City broadcast:** one headline + message (up to 160 characters) shown on the wall; other tables get a
  nudge, not the words.
- **Sector focus:** COM can lift one wall card and ring its map region for 8 seconds.
- **Intelligence page:** live foreign fault codes/names and COM intelligence items (UNKNOWN under
  brownout/blackout); a risk-priority flag with categories (POWER RISK, WATER RISK, …).
- Only COM and the wall (and the facilitator) receive the board and broadcast contents.

### 6.8 AGR — operational decision cards

- Dealt **3 random, unique cards** at the start of each round (seeded, server-side, so a refresh never
  rerolls; last round's cards sit out while the pool allows); AGR confirms **one**. 12 cards in
  `lib/agr-cards.json`; WORKFORCE RECOVERY is benched by default.
- Rounds 0–1: teaching copy, gains only. **From Round 2 every card is a GAIN + a TRADE-OFF**, both applied
  on confirm. Risk pools: R2 LOW+MEDIUM, R3–R7 MEDIUM+HIGH. A one-time notice explains the change.
- Each half declares its targets (SELF, a sector, several, ALL, the CHOSEN sector, the LOWEST, two at
  random). Effects: stock, Health, workers (incl. "worker on loan"), TRN/MED capacity, extra upkeep
  obligations, scheduled next-round consequences.
- **RELEASE THE FREIGHT SLOT** needs **TRN's agreement**: it becomes a proposal on Transport's screen
  (ACCEPT/DECLINE); AGR's other cards lock while it is pending.
- Affected tables get a **CITY DECISION** notice for that round; AGR sees a DECISION RESULT block.
- Card titles: ATMOSPHERIC BIOFILTER FLUSH, OPEN THE CONTINGENCY STORES, WORKFORCE RECOVERY, BACK-FEED THE
  LIGHTING RESERVE, DIVERT THE IRRIGATION HEADER, CONVERT A BAY TO MEDICINAL STOCK, RELEASE THE FREIGHT
  SLOT, DEPLOY THE REMEDIATION CREW, TARGETED ENVIRONMENTAL PURGE, STRIP THE RESERVE RACKS, SECOND A
  TECHNICIAN, BREAK A CACHE SEAL.
- Card text (GAIN / TRADE-OFF lines) is **derived from the effect data** by `lib/agr-copy.js`, never
  hand-written.

### 6.9 The Council

A **facilitator-controlled discussion timer**, nothing more (since 2026-09-29). CALL COUNCIL on the
Overview starts a 60-second clock on every screen (COUNCIL IN SESSION / summons banner / COUNCIL ENDS IN).
PAUSE/RUN, −0:30/+0:30, RESET 01:00, CLOSE COUNCIL. At 00:00: COUNCIL TIME EXPIRED — triggers nothing.
The room's triage decision (which sectors go to brownout — the **Continuity Order** on the City Charter)
is made on paper and applied by the facilitator with the BROWNOUT control. No voting UI exists.

Intended use: Round 2 (information pooling) and Round 3 (the triage: Core at 60 % can sustain 4 of 6
sectors). This compressed whole-group dialogue is the analytics centrepiece.

### 6.10 Facilitator pressure levers

- **Quick actions:** TRIGGER FAULT · CORE −10 % · INJURE WORKER · BROWNOUT · ANNOUNCEMENT · ALERT (full-screen
  takeover) · PAUSE · CALL COUNCIL.
- **Scenario events** (EVENTS › PRESSURE): SUPPLY DELAY, WORKER INJURY, TRANSPORT GRIDLOCK, FALSE SENSOR
  READING, POWER SURGE, CORE OUTPUT DROP, MEDICAL EMERGENCY, TUNNEL COLLAPSE, COMMUNICATION BLACKOUT,
  BIOLOGICAL BREACH, CANCEL SUPPLY — each with a visibility: ADMIN_ONLY, CITY_WIDE, TARGET_SECTOR, COMMS_ONLY.
- **City events** (EVENTS › CITY EVENTS, `lib/city-events.json`) — nine one-press city-wide levers, with
  DEACTIVATE and a green/red colour wash on every screen:
  - GOOD: CITY SYSTEMS STABILISED (+10 Health), TRANSPORT CORRIDOR CLEARED (TRN +2 approvals),
    EMERGENCY MAINTENANCE CREW (+1 worker), UTILITY RESERVE RELEASED (−1 Power next upkeep),
    CITY RECOVERY PROTOCOL (+5 Health, MED +2 heals).
  - BAD: TUNNEL NETWORK DAMAGE (TRN −1), CORE ENERGY
    INSTABILITY (+1 Power next upkeep), CITYWIDE STRUCTURAL DAMAGE (−5 Health, −1 worker), EMERGENCY
    LOCKDOWN (−5 Health, TRN −1, MED −1).
  - DEACTIVATE ends live modifiers only; Health, injuries, transfers and heals are history.
- **False telemetry** (FAULT CONTROL › FALSE TELEMETRY, `lib/false-telemetry.json`): a **phantom fault**
  F-701…F-706 that looks real on the target's console but decays nothing and cannot be repaired. **Only
  COM** gets a TELEMETRY ANOMALY card; COM can PUBLISH CORRECTION to the city. The alert stays visible
  for the whole round and expires at the next round change. An information-verification probe.
- **Timeline / runbook beats** per round (announce, alert, core, council, event, fault): AUTO beats fire
  on the round clock (fault beats are always held for a press); MANUAL beats wait READY.
- **Overrides:** set Health, inventory (RESOURCE CONTROL, staged + atomic), workforce, status, core,
  telemetry, AGR hand, transfers/heals, tokens, round timer — every one audited with a reason.
- **Mid-session content fix:** `fault_overrides[code].extra_valid_codes` adds an accepted code beside the
  real answer (to honour a binder misprint) — the answer itself is never editable.

### 6.11 Visual priority on a console (highest first)

SECTOR OFFLINE (DARK) > CRITICAL wash > SIMULATION PAUSED > facilitator alert > city-event colour >
sector theme. City-event colour is withheld while DARK/CRITICAL/PAUSED/an alert shows.

---

## 7. Visibility — the security boundary

Filtering happens **on the server** in `lib/visibility.js`; participants will open devtools, so anything
a table must not know is never put in its frame. Every client gets its own projection of one full state
frame after any change.

| Role | Own sector | Other sectors | Extra |
|---|---|---|---|
| Sector | Full | Health + status only (delayed) | Own requests/transfers/heals, own notices and effects |
| COM | Full | As above + live foreign fault codes and names | City board, broadcast, intelligence |
| TRN | Full | As above | Transfer approval queue, AGR freight proposals |
| MED | Full | As above | Healing queue |
| Wall | — | Health, status word, COM's reported board, fault badges, open movements | Never real inventory, city score, answers, procedures, flavour dependencies |
| Control | Everything live | Everything live | Valid codes, config, timeline, debrief |

Fault instances and projections are explicit allow-lists, so reference-chain targets, answer codes and
the dependency half of a flavour line structurally cannot reach a participant.

---

## 8. Debrief and analytics

- `runlog.jsonl`: one JSON object per state change, stamped with round and phase — clocks, faults
  fired/opened/resolved, every code submission (accepted and rejected), lockouts, upkeep results,
  injuries/heals, every transfer step, Council, events, city events, false alerts, AGR decisions,
  rewards and tokens, overrides, connects/disconnects. At Round 0 the facilitator fires a klaxon so audio
  recordings can be aligned to the log.
- `lib/analytics.js` folds it into per-round numbers (faults resolved, time to first action, average
  response, failed entries, lockouts, transfers and timings, critical entries, council time, rewards,
  false-alert handling) and the **Round 3 vs Round 7** table. **No winner is declared.**
- Exported from SESSION REVIEW or `/api/log`, `/api/debrief`.

---

## 9. Software architecture

### 9.1 Stack

Node ≥ 22, **Express + `ws` + vanilla JavaScript** (no framework, no build step), `better-sqlite3` for
accounts/sessions/scenarios, `docx` (dev) to generate the printed kit, Python (`openpyxl`, optional
`pymupdf`) for the spreadsheet pipeline and kit checks. The project deliberately extended this stack
rather than rewriting in React/Socket.IO.

### 9.2 Architecture in five sentences

The server holds one `GameState` per session in memory, ticks it every second, and after any change
broadcasts a full state frame to every client of that session, each getting its own projection from
`lib/visibility.js`. Clients render what they are told and send **intents**; timers are
server-authoritative and clients only interpolate countdowns. Every change is appended to `runlog.jsonl`,
and the game is snapshotted every 10 s (fsynced, with a `.bak`) so a crash or redeploy resumes mid-run.
Balance lives in a scenario document; the engine has no numbers of its own. Content is generated from the
spreadsheet that also prints the binders.

### 9.3 Code map (≈20,000 lines of JS)

```
server.js (1.6k)        Express routes, websocket router (intents by role), 1 s tick, change-based broadcast
lib/state.js (4.6k)     GameState: authoritative state and every reducer (rounds, faults, economy hooks,
                        requests/transfers/healing, COM board, AGR, upgrades, restart, overrides, restore/migrations)
lib/economy.js          Pure functions: production, upkeep (all-or-none), the economy pass, city stability
lib/crisis.js           Council timer, rolling blackout, scenario events, scheduled queue, timelines, alerts
lib/resolve.js          submit_code in the contract's exact order (crew → materials → code → lockout → deduct → reward)
lib/rewards.js          Fixed fault rewards and tactical tokens
lib/city-events.js(+.json)   City events: activate/deactivate, expiry, overlay frame
lib/false-telemetry.js(+.json) Phantom faults and COM's correction flow
lib/agr-deck.js · agr-copy.js · agr-cards.json   AGR deck normalisation/validation, derived card text, the 12 cards
lib/visibility.js (1.1k) Per-role projections — THE SECURITY BOUNDARY
lib/analytics.js        runlog → per-round stats, Round 3 vs Round 7, timeline
lib/log.js              runlog appender + snapshot writer
lib/config.js           ScenarioLibrary: built-ins + saved copies, `extends`, deep merge, schema check
lib/content.js · validate.js   Load + merge content files; validate every fault/code at boot (errors abort)
lib/override.js         Admin override validation/snapshot/audit
lib/sessions.js · db.js · auth.js   Hosted mode: session registry, SQLite, scrypt + cookie sessions
lib/map-regions.js      Calibrated map polygons store/validation
lib/kit.js · zip.js     Kit download + manifest badge
lib/rounds.json         The eight rounds, phases, defaults
lib/fault-rewards.json  The reward table (+ its balance block)
public/wall/            Projector (wall.js ~1k lines; rules in public/shared/bigscreen.js)
public/sector/          Sector console (sector.js ~2.4k)
public/control/         Facilitator console (control.js ~1.9k) — served at /admin (LAN) and /control
public/admin/           Hosted sessions panel (login, join links, print kit)
public/calibrate/       Map calibration tool
public/bigscreen/       Legacy cross-section map view
public/shared/          ws.js (connect, countdown, audio), bigscreen.js, map-overlay.js, base.css
config/scenarios/       haven9-standard.json, haven9-demo.json (extends standard, short clocks)
content/                faults.json, specs.json, sectors.json (from the workbook) + faults.reference-chain.json,
                        faults.late-shift.json (from spec/*.json generators) — never hand-edited
spec/                   Structural sources for chain + late-shift faults (no values)
tools/                  build_crossref.py, export_faults.py, chain/late-shift generators, tools/kit/* kit builders
kit/ · "B&W Kit/"       Generated printable documents + MANIFEST.json (SHA-256 of content)
scripts/                demo.js (walks the demo beats), create-user.js
test/                   ~35 suites, `node --test`
docs/                   undercity-spec.md (design), undercity-message-contract.md (protocol; wins on conflict),
                        binder-zero-briefing.md, fault-reward-balance.md, guidebook audit
```

### 9.4 Websocket intents (by name)

- **Participant (sector):** `submit_code`, `fault_open`, `opportunity_use`, `generate_output`,
  `generator_upgrade_start/cancel`, `generator_support_confirm`, `emergency_restart`, `transfer_request`,
  `request_fulfill`, `request_decline`, `request_cancel`, `transfer_approve`/`transfer_chit`/`transfer_decline`
  (TRN), `transfer_emergency_approve` (TRN), `heal_request`, `heal_cancel`, `heal_worker`/`heal_decline` (MED),
  `agr_select`, `agr_activate`, `agr_acknowledge_notice`, `agr_slot_respond` (TRN), `com_board_set`,
  `com_announce`, `com_announce_clear`, `com_sector_focus(_clear)`, `com_priority_set/clear`,
  `false_alert_prepare` (COM), `brownout_preserve`.
- **Control:** `activate_round`, `next_phase`, `set_phase`, `set_round`, `clock`, `pause`, `resume`,
  `end_simulation`, `reset_run`, `fire_fault`, `clear_fault`, `pause_fault`, `accelerate_fault`,
  `fire_preset`, `fire_event`, `activate_city_event`, `deactivate_city_event`, `false_alert_fire/cancel/force_clear`,
  `timeline_fire/skip/delay`, `call_council`, `end_council`, `rolling_blackout`, `end_blackout`, `alert`,
  `dismiss_alert`, `announce`, `set_core_output`, `set_status`, `injure_worker`, `recover_worker`,
  `set_config`, `set_sector_config`, `set_fault_override`, `set_intel`, `set_telemetry`, `agr_reroll`,
  `agr_card_enabled`, `grant_opportunity`, `revoke_opportunity`, `admin_override {action, payload, reason}`,
  `snapshot`, `export_log`, `cycle` (PROCESS UPKEEP NOW), `sting`, `set_sound`.
- Guards: the router checks the role (only TRN approves, only MED heals) **and** the reducer checks again.
  A sector message naming another sector is refused (`wrong_sector`) — so COM's board intent carries `row`
  and focus carries `focus`, not `sector`. One `hello` per socket; 64 KB max payload.

### 9.5 HTTP

`/api/content` (control-gated, includes answers), `/api/log`, `/api/debrief`, `/api/scenarios` (GET/POST),
`/api/map-regions` (POST, facilitator), `/api/auth/*` (hosted), `/config/big-screen-map.json` and
`/config/haven9-map-regions.json` (named routes only — `config/` is never served statically because
scenarios contain answer keys), `/healthz`.

### 9.6 Two run modes

- **LAN** (a travel router at a hotel; no internet): `npm install` then `npm run start:lan`. The boot log
  prints the URLs for the wall, the six sectors and admin. Default admin token `haven9` (change with
  `FACILITATOR_TOKEN`). State in `data/` (runlog + snapshot; `RUNLOG_PATH`/`SNAPSHOT_PATH` can point at a
  USB stick).
- **Hosted** (Render, `render.yaml` + `Dockerfile`): many concurrent sessions, facilitator accounts
  (`npm run create-user`), a sessions panel that creates a session, picks its scenario, names the six
  tables and hands out join links. **Must** have a persistent disk and **exactly one instance** (state is
  in one process), on a paid plan (free instances sleep).

Env: `MODE`, `DATA_DIR`, `PORT` (3000), `FACILITATOR_TOKEN`, `SECURE_COOKIES`, `ADMIN_EMAIL/NAME/PASSWORD`,
`KIT_DIR`, `RUNLOG_PATH`, `SNAPSHOT_PATH`.

SQLite tables (`DATA_DIR/undercity.db`): `facilitators`, `auth_sessions`, `sessions` (code, run_id,
scenario_id, control_token…), `teams` (six per session, join codes), `scenarios` (saved documents). Game
state itself is not in the database — it is in memory + `DATA_DIR/runs/<CODE>/snapshot.json`.

### 9.7 Demo

With a LAN server running: `npm run demo` (DEMO_FAST=1 quicker). Resets to the HAVEN-9 DEMO scenario and
walks: normal state → fault → wrong code → lockout → correct code (materials spent, reward paid) →
request fulfilled and approved by TRN → healing by MED → integrity loss → CRITICAL → Council clock →
brownout → DARK → the Round 3 vs Round 7 table. Demo values are not balance.

---

## 10. Configuration (scenarios)

A scenario (`config/scenarios/*.json`) has `defaults`, `sectors`, `intel`, `events`, `fault_presets`,
`timelines`. A scenario may `"extends"` another. **SAVE AS SCENARIO** stores the live configuration in
SQLite under a name; a session picks its scenario at creation or on RESET RUN WITH SCENARIO. A running
session keeps the scenario copy it started with (live edits survive a restart).

Key defaults in HAVEN-9 STANDARD:

| Key | Value | Meaning |
|---|---|---|
| `round_length_s` | R0 1200 · R1 900 · R2 900 · R3 720 · R4 480 · R5–R7 600 | Round timers |
| `critical_below` / `degraded_below` / `dark_at` | 30 / 70 / 0 | Status thresholds |
| `lockout_after_consecutive_invalid` / `lockout_s` | 3 / 20 | Code lockout |
| `council_clock_s` | 60 | Council timer |
| `core_start_output` | 100 | Core at start |
| `upkeep_shortfall_health_penalty` | 10 | Flat Health loss for an unpaid bill |
| `round_output_manual` | true | POW/WTR press GENERATE |
| `resolve_requires_resources` · `deduct_resources_on_resolve` · `auto_economy` | true · true · true | Economy switches |
| `trn_approval_limit` · `med_healing_limit` | 3 · 3 | Per-round allowances |
| `require_physical_transfer_chit` · `require_supplier_acceptance` · `enforce_supplier_stock` | true | Transfer gates |
| `allow_direct_participant_transfer` | false | One door: REQUEST |
| `expire_pending_*_on_round_change` · `request_timeout_s` · `transfer_timeout_s` | false · 0 · 0 | Paperwork never expires by default |
| `agr_cards_per_round` · `agr_consequences_from_round` · `agr_risk_pool_by_round` · `agr_disabled_cards` | 3 · 2 · R2 LOW+MED, R3–R7 MED+HIGH · WORKFORCE_RECOVERY | AGR |
| `fault_rewards_enabled` · `reward_health_cap` · `resolve_recovery` | true · 100 · 0 | Rewards |
| `brownout_effects` | production ×0.5 (POW ×0.25), delivery ×0.5, 2 workers, 0.5/min; COM blind; TRN 1 | Brownout |
| `emergency_restart` | 2 Parts + 1 Power + 1 Water, 2 workers, back at Health 20 | DARK revival |
| `generator_upgrades` | POW/WTR, levels 1–5, from R1 | Utility upgrades |
| `trn_emergency_movement` | once a round, 5 Health | TRN valve (no UI yet) |
| `injured_recovery_per_round` · `injured_recovery_costs_med` | 1 · 1 | MED recovery |
| `stability.weights` | integrity 0.6, core 0.4, penalties per critical/dark/brownout/missed upkeep | Admin-only city score |
| `rolling_blackout` | every 60 s, 2 sectors | Blackout lever |
| `alert_full_screen_s` | 8 (major transition alerts 14) | Alert takeover length |

Who approves transfers (TRN) and who heals (MED) are **not** configurable.

---

## 11. Content pipeline and the printed kit

"The spreadsheet is the game. The code is a display layer."

```
tools/build_crossref.py  → tools/undercity-crossref-matrix.xlsx (deterministic)
  └─ recalculate in Excel (formulas must be cached)
       ├─ npm run export-content → content/faults.json, specs.json, sectors.json   (server)
       └─ npm run kit            → kit/*.docx + MANIFEST.json + "B&W Kit/"         (paper)
spec/reference_chain_faults.json → tools/build_reference_chain_faults.js → content/faults.reference-chain.json
spec/late_shift_faults.json      → tools/build_late_shift_faults.js      → content/faults.late-shift.json
```

- Both branches read the same cells, so paper and server cannot disagree. `lib/validate.js` re-checks every
  fault and code at boot; errors abort startup. Findings are logged in `CONTENT-ISSUES.md`.
- Binders are built from **config + engine modules** (`tools/kit/binder_rules.js`, `binder_compact.js`,
  `build_binders.js`), so rules printed on paper match the software. Generator rules: a card prints the
  symptom only; a binder never prints another sector's values or a complete code.
- `python tools/kit/check_binder_pages.py` exports binders to PDF via Word and checks every section starts
  on its promised page; `check_mono.py` verifies the B&W kit has zero coloured pixels and identical words.
- The admin's PRINT KIT shows a badge saying whether the kit matches the content the server is running
  (SHA-256 fingerprints).
- `npm run kit:bw` renders the same 14 documents for a monochrome printer (`_BW` suffix) — a rendering
  mode, not a desaturation.

---

## 12. Tests

`npm test` (`node --test test/*.test.js`), about 700 tests across ~35 suites: engine, resolve, visibility,
integration (real websockets), resilience (snapshot/restore), hosted, accounts, wall, round flow / eight
rounds / transitions, AGR (decisions, targets, card UI), city events, false telemetry, rewards balance,
late shift, reference chains, three-value codes, upkeep penalty, COM big screen, map regions, kit and B&W
kit, binders, and the 2026-10-13 audit. Many suites are named after spec acceptance IDs (e.g. `RB-001`,
`EVT-UI-019`, `FT-012`).

Known environmental failures on the Windows dev machine (not bugs): `storage.test.js` needs Linux
`/proc/mounts`; kit-hash tests can drift when Git's `core.autocrlf` rewrites `content/*.json` with CRLF.

---

## 13. Design rules and invariants

1. **Round naming:** a round is "Round n"/"ROUND n" and nothing else — on every screen, in analytics, the
   guidebook, logs and saved state. Forbidden visible words: Orientation, Stable Operations,
   Interdependence, Escalation, Core Failure, Temporary Stabilisation, Aftershock, Final Crisis
   (enforced by `test/round-flow.test.js`). The facilitator-only `purpose` text may describe intent.
2. **Every fault is fired by a person.** No automatic dealing from rounds, timers, presets or beats.
3. **00:00 never advances anything** (round timer, Council).
4. **Paper = server.** Never hand-edit generated content; never edit an answer (add an extra accepted code
   instead).
5. **Balance in config.** No literal numbers in the engine.
6. **Server-side visibility.** If a table must not know it, it is never in that table's frame.
7. **Only TRN approves, only MED heals,** enforced twice.
8. **Rewards are fixed, paid once, never rolled or chosen;** tokens never enter the tray or transfers.
9. **COM's board is never synced to reality**; it is stamped with the round it was filed in.
10. **Every facilitator mutation is an audited override with a reason.**
11. **Idempotency everywhere:** a round refresh once, upkeep once per round, rewards once per fault,
    request acceptance idempotent, no duplicate Council sitting, refresh/reconnect never changes state.
12. Participant-facing word for sector life is **HEALTH**.

## 14. Deliberate non-features (do not add)

- **No chat.** Inter-sector communication is voice or feet.
- **No digital Transfer Chit.** The chit is signed and stamped on paper; the screen records status only.
- **No automatic triage.** Faults are listed in arrival order; the app never says which to solve first.
- **No cascade AI.** The facilitator fires everything.
- **No participant accounts.** Tables join by URL/code and stay anonymous.
- **No behavioural analysis in the app.** Counts and durations only; interpretation is human.
- **No observation pad** on the console (removed 2026-09-28; observations are kept on paper).
- **No Council voting/nomination UI** (removed 2026-09-29).

---

## 15. History — what changed and what was superseded

| Date (2026) | Change |
|---|---|
| 09-09/10 | 55-section game-control spec implemented by extending the existing Node/vanilla-JS engine (not a React rewrite). Wall / sector / admin, phases, transfers, council, events, timelines, analytics. |
| 09-11 → 09-20 | Wall rebuilt: isometric city map → Big Screen contract v15 (display-only) → map video with calibrated overlay (09-21). |
| 09-17 → 09-20 | Transfer chain v3 (requests / transfers / healing as three collections), v11 TRN queue cards, v12 movement cards, **v20 one door (REQUEST only) + one journey card**. |
| 09-17 → 09-25 | COM city board + broadcast (v5/v9), AGR random cards; v10 one round clock, upkeep at round end, GENERATE once a round; v21 COM gets its own CITY BIG SCREEN CONTROL page; reported condition word removed; six-card board. |
| 09-18 | MED produces nothing. Admin v16 command centre with audited overrides; v18 RESOURCE CONTROL + timer popover. |
| 09-21 | "Continuous gameflow" (MASTER TIME + operating cycle, phases as hidden markers) — **then partly reversed the same day**: rounds are visible as numbers only, phases = rounds. |
| 09-27 | Even deck: six faults per sector, no false alarm, procedures P-01…P-06. |
| 09-28 | Round lengths set; **per-round ROUND TIMER replaces MASTER TIME**; **the round is the period** (no operating cycle); observation pad removed; Council removed then returned as an R2 nomination flow. |
| 09-29 | **Council becomes a plain 1-minute discussion timer.** Fault rewards v2 (fixed reward per fault, tokens). Round 0 upkeep charged like any round. |
| 10-04 | **Every fault manual** (no dealing on round change). AGR v2: gain + trade-off from Round 2, freight slot needs TRN; card UI v3. Reference-chain faults F-501…F-512. Critical red wash on console and wall card. |
| 10-05 | **Eight rounds (R0–R7)**, debrief Round 3 vs Round 7, no round names anywhere. Late shift F-601…F-612 (60 faults). AGR targets (each half lands where it says). Upkeep all-or-nothing with −10 Health. Reward balance v2.1. Zero-briefing nine-page binders. B&W kit. |
| 10-06 | Three-value codes (P-08, P-09). City events (now nine, with ACTIVATE/DEACTIVATE + colour wash). False telemetry / phantom faults. NEXT ROUND/START play nothing to the room. **Five workers per sector** (was 8). Binders re-set as a field manual. Fault cards on four sheets. CITY DECISION notices expire with their round. |
| 10-13 | **Full audit (~90 findings) and fixes:** rounds refresh once; upkeep keyed on rounds actually played; END is final; restart resets faults by the round they were issued; server security hardening (one hello, own-key sectors, scenario schema checks, prototype-pollution guard, login throttle, payload cap); snapshots fsynced with backup; AGR naming bug fixed. |

**Superseded designs (do not reintroduce unasked):** MASTER TIME and the operating cycle; automatic round
dealing of faults; the R2 private nomination + Continuity Order engine + automatic rolling blackout on no
order; COM's reported condition word; the wall's CITY stability stat; rolled/chosen reward pools (v17.3);
the +5 Health on every repair; direct participant transfers; breathers/debrief screens inside the shift;
eight starting workers; descriptive round/wave names.

---

## 16. Open questions left for the owner (from the 2026-10-13 audit)

- Round 7's deferred AGR trade-offs/obligations are never collected at END (charge at END, or keep
  deferred cards out of Round 7?).
- A DARK COM can still publish; DARK sectors can still request/fulfil/receive.
- Participant identity is self-asserted and join codes don't gate; the LAN default token is `haven9`.
- Facilitators see every hosted session (no owner scoping).
- No console UI for the brownout preserve choice or TRN's emergency valve.
- The 290 telemetry (F-201 discrepancy) shows only on `/bigscreen`, not `/wall`.
- Reference-chain faults decay 0.
- A round change closes an open Council.
- Brownout console note says "OUTPUT HALVED", which is wrong for POW (×0.25).
- Water no longer appears as a fault reward (owner may swap three library Power rewards to Water).
- `export_faults.py` references a `recalc.py` that does not exist (recalc is done in Excel).

---

## 17. Glossary

| Term | Meaning |
|---|---|
| HAVEN-9 | The underground city |
| Sector / table / station | One of POW, WTR, MED, TRN, AGR, COM and its team |
| HEALTH (integrity) | A sector's 0–100 life |
| Core output / CORE STABILITY | City-wide geothermal output, set by the facilitator |
| Fault | A system failure fired onto a sector; bleeds Health until resolved |
| Procedure (P-01…P-10) | The binder page that says crew, materials and where the values are |
| Resolution code | Procedure + ordered three-digit values, entered on the console |
| Decay | Health lost per minute while a fault is open |
| Lockout | 20 s console lock after 3 wrong codes in a row |
| REPAIR REWARD | The fixed reward a fault pays on completion |
| Tactical opportunity / token | RESERVE CREW, SECOND CHANCE, EMERGENCY REPAIR KIT, STABILISER |
| Upkeep | 2 Power + 1 Water per sector per round, all-or-nothing |
| GENERATE | POW/WTR's once-a-round production button |
| Request / transfer / journey | Ask → supplier accepts → TRN approves → delivered |
| Transfer Chit | The paper form signed by both liaisons and stamped by TRN |
| City board / broadcast | COM's hand-maintained public information on the wall |
| Freshness | CURRENT / STALE / OUTDATED / NOT UPDATED — round distance of a COM report |
| AGR decision card | GAIN + TRADE-OFF intervention, 3 dealt, 1 confirmed per round |
| Council | Timed centre-table discussion |
| Continuity Order | The paper triage decision: which sectors go to brownout |
| BROWNOUT | Reduced-capability status chosen by the room, applied by the facilitator |
| DARK | Health 0; console offline; EMERGENCY RESTART revives |
| Rolling blackout | Facilitator lever: sectors go dark two at a time |
| City event | One-press GOOD/BAD city-wide modifier with a colour wash |
| False telemetry / phantom fault | A fault-shaped alert that is not real; only COM is told |
| Seeded discrepancy | F-201's 340 (binder) vs 290 (telemetry) — psychological-safety probe |
| Reference chain | A fault whose value sits behind a pointer in another sector's binder |
| Late shift | The P-09/P-10 faults for Round 4 onward; P-10 is TIME-CRITICAL |
| Scenario | The configuration document holding every balance number |
| runlog.jsonl | The append-only event log that feeds the debrief |
| Override | An audited facilitator change to authoritative state |

---

## Appendix A — Fault index (no answer codes)

▲ = severity. Reward: P = +1 Parts, M = +1 Med, W = +1 Power, H = +5 Health, RC/SC/ERK/STAB = token.

| Code | Sector | Section | Name | Proc. | Sev | Crew | Decay/min | Reward |
|---|---|---|---|---|---|---|---|---|
| F-001 | POW | Round 0 | Panel self-test failure | P-01 | ▲ | 1 | 0 | M |
| F-002 | WTR | Round 0 | Gauge recalibration | P-01 | ▲ | 1 | 0 | P |
| F-003 | MED | Round 0 | Sterile-stock audit | P-01 | ▲ | 1 | 0 | M |
| F-004 | TRN | Round 0 | Signal lamp burnout | P-01 | ▲ | 1 | 0 | P |
| F-005 | AGR | Round 0 | Mix-tank flush | P-01 | ▲ | 1 | 0 | P |
| F-006 | COM | Round 0 | Beacon check-in | P-01 | ▲ | 1 | 0 | SC |
| F-101 | POW | Round 1 | Breaker cascade trip | P-02 | ▲ | 1 | 0.8 | P |
| F-102 | WTR | Round 1 | Pump cavitation | P-02 | ▲ | 1 | 0.8 | M |
| F-103 | MED | Round 1 | HVAC contamination alert | P-02 | ▲ | 1 | 1.0 | P |
| F-104 | TRN | Round 1 | Track sensor drift | P-02 | ▲ | 1 | 0.5 | RC |
| F-105 | AGR | Round 1 | Nutrient pump airlock | P-02 | ▲ | 1 | 0.8 | RC |
| F-106 | COM | Round 1 | Antenna array desync | P-02 | ▲ | 1 | 0.5 | P |
| F-201 | POW | Round 2 | Coolant loop failure (two valid codes — the 340/290 probe) | P-03 | ▲▲ | 2 | 1.5 | P |
| F-202 | POW | Round 2 | Grid harmonic surge | P-04 | ▲▲ | 2 | 1.0 | ERK |
| F-203 | WTR | Round 2 | Reclaim plant fault | P-03 | ▲▲ | 2 | 1.5 | H |
| F-204 | WTR | Round 2 | Sluice actuator jam | P-04 | ▲▲ | 2 | 1.0 | P |
| F-205 | MED | Round 2 | Cold-chain failure | P-03 | ▲▲ | 2 | 2.0 | STAB |
| F-206 | MED | Round 2 | Oxygen scrubber overload | P-04 | ▲▲ | 2 | 1.5 | H |
| F-207 | TRN | Round 2 | Tunnel B partial collapse | P-03 | ▲▲ | 3 | 2.0 | P |
| F-208 | TRN | Round 2 | Rail power flicker | P-04 | ▲▲ | 2 | 1.0 | M |
| F-209 | AGR | Round 2 | Grow-lamp bank failure | P-03 | ▲▲ | 2 | 1.5 | P |
| F-210 | AGR | Round 2 | Irrigation main breach | P-04 | ▲▲ | 2 | 1.0 | M |
| F-211 | COM | Round 2 | Uplink power sag | P-03 | ▲▲ | 2 | 1.5 | H |
| F-212 | COM | Round 2 | Relay node blackout | P-04 | ▲▲ | 2 | 1.0 | P |
| F-301 | POW | Round 3 | Core coupling misalignment | P-05 | ▲▲▲ | 3 | 2.5 | H |
| F-302 | WTR | Round 3 | Reservoir breach imminent | P-05 | ▲▲▲ | 3 | 3.0 | H |
| F-303 | MED | Round 3 | Life-support brownout | P-05 | ▲▲▲ | 3 | 2.5 | P |
| F-304 | TRN | Round 3 | Blast door failure — Sector 4 | P-05 | ▲▲▲ | 2 | 2.5 | H |
| F-305 | AGR | Round 3 | Hydroponic root-rot bloom | P-05 | ▲▲▲ | 2 | 2.0 | H |
| F-306 | COM | Round 3 | Master sensor grid collapse | P-05 | ▲▲▲ | 3 | 2.5 | M |
| F-401 | POW | Round 4 | Core restart sequence fault | P-06 | ▲▲ | 2 | 2.0 | H |
| F-402 | MED | Round 4 | Cryo-store failover | P-06 | ▲▲ | 2 | 2.5 | H |
| F-403 | WTR | Round 4 | Aquifer pressure spike | P-06 | ▲▲ | 2 | 2.0 | STAB |
| F-404 | TRN | Round 4 | Evacuation route rerouting | P-06 | ▲▲ | 2 | 1.5 | H |
| F-405 | AGR | Round 4 | Flood-gate lockout | P-06 | ▲▲ | 2 | 2.0 | H |
| F-406 | COM | Round 4 | Perimeter mesh cold restart | P-06 | ▲▲ | 2 | 2.0 | H |
| F-501 | POW | Ref. chain | Turbine coolant interlock mismatch | P-07 | ▲▲ | 2 | 0 | W |
| F-502 | POW | Ref. chain | Core auxiliary feed mismatch (3 values) | P-08 | ▲▲▲ | 3 | 0 | SC |
| F-503 | WTR | Ref. chain | Intake pump control desync | P-07 | ▲▲ | 2 | 0 | W |
| F-504 | WTR | Ref. chain | Reclaim sterilisation lock (3 values) | P-08 | ▲▲▲ | 3 | 0 | SC |
| F-505 | MED | Ref. chain | Ward pressure isolation mismatch | P-07 | ▲▲ | 2 | 0 | W |
| F-506 | MED | Ref. chain | ICU failover routing conflict (3 values) | P-08 | ▲▲▲ | 3 | 0 | RC |
| F-507 | TRN | Ref. chain | Freight spur cooling signal mismatch | P-07 | ▲▲ | 2 | 0 | W |
| F-508 | TRN | Ref. chain | Emergency tunnel routing blackout (3 values) | P-08 | ▲▲▲ | 3 | 0 | ERK |
| F-509 | AGR | Ref. chain | Nutrient loop sensor mismatch | P-07 | ▲▲ | 2 | 0 | W |
| F-510 | AGR | Ref. chain | Seed vault climate interlock (3 values) | P-08 | ▲▲▲ | 3 | 0 | ERK |
| F-511 | COM | Ref. chain | Relay cooling telemetry mismatch | P-07 | ▲▲ | 2 | 0 | W |
| F-512 | COM | Ref. chain | Uplink emergency power-route conflict (3 values) | P-08 | ▲▲▲ | 3 | 0 | STAB |
| F-601 | POW | Late shift | Turbine manifold pressure imbalance (3 values) | P-09 | ▲▲ | 2 | 2.0 | P |
| F-602 | POW | Late shift | Ring-main emergency synchronisation fault — TIME-CRITICAL | P-10 | ▲▲▲ | 3 | 3.0 | H |
| F-603 | WTR | Late shift | Reclaim sterilisation bypass failure (3 values) | P-09 | ▲▲ | 2 | 2.0 | P |
| F-604 | WTR | Late shift | Emergency tank isolation failure — TIME-CRITICAL | P-10 | ▲▲▲ | 3 | 3.0 | H |
| F-605 | MED | Late shift | Surgical air-pressure collapse (3 values) | P-09 | ▲▲ | 2 | 2.0 | P |
| F-606 | MED | Late shift | Triage backup-power failure — TIME-CRITICAL | P-10 | ▲▲▲ | 3 | 3.0 | H |
| F-607 | TRN | Late shift | Freight tunnel ventilation failure (3 values) | P-09 | ▲▲ | 2 | 2.0 | P |
| F-608 | TRN | Late shift | Rail interlock cascade — TIME-CRITICAL | P-10 | ▲▲▲ | 3 | 3.0 | H |
| F-609 | AGR | Late shift | Seedling-bay dosing failure (3 values) | P-09 | ▲▲ | 2 | 2.0 | P |
| F-610 | AGR | Late shift | Seed Vault climate-control collapse — TIME-CRITICAL | P-10 | ▲▲▲ | 3 | 3.0 | H |
| F-611 | COM | Late shift | Deep-sensor relay drift (3 values) | P-09 | ▲▲ | 2 | 2.0 | P |
| F-612 | COM | Late shift | Emergency uplink routing failure — TIME-CRITICAL | P-10 | ▲▲▲ | 3 | 3.0 | H |

Phantom (false-telemetry) templates F-701…F-706 are not real faults and are not in this table.

---

## Appendix B — Where to look for more detail

| Question | File |
|---|---|
| Original design intent and learning rationale | `docs/undercity-spec.md` |
| Websocket protocol (authoritative on conflicts) | `docs/undercity-message-contract.md` (§8 game control) |
| Run / deploy / configure | `README.md` |
| Binder design | `docs/binder-zero-briefing.md` |
| Reward balance | `docs/fault-reward-balance.md` |
| Known content problems | `CONTENT-ISSUES.md` |
| Every balance number | `config/scenarios/haven9-standard.json`, `lib/rounds.json` |
| AGR cards / city events / false telemetry / rewards data | `lib/agr-cards.json`, `lib/city-events.json`, `lib/false-telemetry.json`, `lib/fault-rewards.json` |
