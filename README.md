# UNDERCITY — HAVEN-9

The game control system for the UNDERCITY crisis-leadership simulation: one
server, three synchronised screens, one live game state.

Six sector tables (18–36 participants) keep an underground city alive through
an eight-round shift (Rounds 0–7) while a facilitator turns the pressure dials from a game
master console. **The software is the world engine, not the product** — it
creates time pressure, scarcity and visible consequences, and records what
happened. The participants still talk, negotiate, walk, consult binders, sign
Transfer Chits and sit in Council. `runlog.jsonl` is what feeds the debrief.

Design authority: `docs/undercity-spec.md`.
Protocol authority: `docs/undercity-message-contract.md` (§8 is the game
control extension). Where the two differ, **the contract wins**.

---

## The three screens

```text
                 /admin  (facilitator's game master console)
                     │
                 GAME STATE   ← one authoritative process, server-side timers
              ╱       │        ╲
          /wall   /sector/POW   … /sector/COM
       projector   one laptop per sector (POW WTR MED TRN AGR COM)
```

| Screen | Who | LAN URL | What it does |
|---|---|---|---|
| **Wall** | projector, whole room | `/wall` | The participant Big Screen (contract v15), display-only, in four bands: a command bar (phase · CURRENT ROUND · CORE STABILITY · NEXT ROUND IN · LIVE, the timer going amber under 2:00, red under 1:00, pulsing in the last ten seconds); an alert strip drawn only while something needs the room (the facilitator's emergency, DARK sectors, CRITICAL sectors with their health, core insufficiency, the Council, transfers waiting for TRN — one FROM → TO route and item, or a count — then a recent facilitator announcement, in that order); the full HAVEN-9 illustration (`Asset/Map reference`, prepared into `public/wall/art` by `node tools/prepare-wall-art.js`) with live labels, state tints, a CRITICAL / DARK / BROWNOUT word under the label, one fault badge per district, transfer routes that light only while something moves, and a Core that glows with its stability; six fixed-order SECTOR HEALTH cards beside it (icon, code, name, HEALTH %, STABLE / DEGRADED / CRITICAL / BROWNOUT / DARK, what COM reported or NO REPORT, and UPDATED ROUND n · CURRENT / STALE / OUTDATED or NOT UPDATED); and COM's CITY BROADCAST, readable from the back of the room, or NO ACTIVE CITY BROADCAST. STABLE and DEGRADED never move; only CRITICAL breathes. Nothing to press; never real inventory, an aggregate city score, an answer key or a procedure |
| **Sector** | the Systems Lead | `/sector/POW` … `/sector/COM` | What's wrong · how long · what we have · what to enter. Fault list → open card → resolution console with 3-strike 20 s lockout. All six get RESOURCE REQUESTS & TRANSFERS — REQUEST RESOURCE / TRANSFER RESOURCE on top, then ACTIVE (one card per movement, oldest first, ALL / INCOMING / OUTGOING, FULFILL or DECLINE on a request for our stock) and a folded HISTORY — and an injured-worker panel that asks Medical for healing. TRN alone gets the resource approval queue with APPROVE; MED alone gets the healing queue with HEAL; COM gets City Intelligence and CITY BROADCAST CONTROL (the only editable big screen); AGR gets its three intervention cards. The city's reported board lives on the wall, not on the laptops: a table sees only a CITY ANNOUNCEMENT UPDATED nudge |
| **Admin** | the facilitator | `/admin?token=haven9` | The command centre (v16): a top bar with PHASE · ROUND · ROUND TIME · CORE and START / PAUSE / NEXT PHASE (STOP CLOCK beside it; audio, URLs, snapshot, export, settings and RESET SESSION behind •••); four destinations — OVERVIEW (session progress, grouped quick actions, NEEDS ATTENTION, six observational sector cards with real inventory · HEALTH · workers · faults · next-round readiness · each role's round capability, five system summaries, five rows of recent activity), EVENTS (faults ACTIVE · SCHEDULED · LIBRARY with a confirm on every trigger — every fault is fired by hand from the library; no round button, clock, scenario beat or preset delay fires one (2026-10-04) — timeline, pressure), CITY SYSTEMS (transfers, workforce · MED, COM real-vs-reported, AGR, core, ADMIN OVERRIDES), DEBRIEF (filtered event log, override log, analysis and export). OPEN SECTOR slides a drawer with the detail and, folded, the admin actions. Every direct change to authoritative state shows current → proposed, asks for a reason, and writes an admin_override audit event; RESET asks for the typed word |

Every screen updates in real time over one websocket; no refresh, ever. A
laptop that drops and rejoins gets the current state and its timers continue
from where the server has them. `/bigscreen` is still there: the original
HAVEN-9 cross-section map, fed from the same frame.

---

## Run it

### LAN — the travel router (use this in a hotel)

No internet is needed during play. The facilitator's laptop runs the server;
the projector and six sector laptops join over the same Wi-Fi/LAN.

```bash
npm install
npm run start:lan            # or: MODE=lan node server.js
```

The boot log prints the addresses to read out to the room, e.g.

```text
  WALL (projector)      http://192.168.1.20:3000/wall
  SECTOR laptops        http://192.168.1.20:3000/sector/POW  …/WTR  …/MED  …/TRN  …/AGR  …/COM
  ADMIN (facilitator)   http://192.168.1.20:3000/admin?token=haven9
```

Admin → **URLS** shows the same list on screen. Change the facilitator token
with `FACILITATOR_TOKEN=…`. A second Admin connection is allowed (a dead
laptop must not end the run). The Admin page asks for the token if the URL
does not carry one.

```bash
PORT=3000 FACILITATOR_TOKEN=haven9 MODE=lan node server.js
RUNLOG_PATH=/media/usb/run.jsonl SNAPSHOT_PATH=/media/usb/snap.json MODE=lan node server.js   # log to a stick
npm test                                                                            # ~700 tests
```

### Demo scenario

With a LAN server running, open `/wall`, `/sector/POW`, `/sector/TRN` and
`/admin?token=haven9`, then:

```bash
npm run demo                 # DEMO_FAST=1 for a quicker run; DEMO_URL / DEMO_TOKEN to point elsewhere
```

It resets the run to the **HAVEN-9 DEMO** scenario
(`config/scenarios/haven9-demo.json`: short round clocks and six sectors
that start at visibly different integrity and stock) and walks the beats of
spec §50 — normal state, fault, wrong code, lockout, correct code (materials
spent, the fault's fixed reward paid), a request fulfilled and approved by
TRN, healing by MED, integrity loss, CRITICAL, the Council's discussion
clock, brownout, sector DARK, and the Round 3 against Round 7 table in Admin
› SESSION REVIEW. Every fault is fired by hand, as in a real session. `DEMO_SCENARIO=haven9-standard` runs the
same beats on the standard clocks. Demo values are demo values, not balance;
pick HAVEN-9 STANDARD again (Admin → SETTINGS → RESET RUN WITH SCENARIO)
before a real cohort.

### Hosted — the platform

Many concurrent sessions, facilitator accounts, a sessions panel that creates
a session, picks its scenario, names the six tables and hands each one a join
link.

```bash
npm run create-user -- you@example.com "Your Name"   # prints a password once
npm start                                            # http://localhost:3000/admin
```

| Screen | URL |
|---|---|
| Sessions panel (accounts) | `/admin` |
| Wall | `/s/<CODE>/wall` |
| Admin console | `/s/<CODE>/control?token=…` |
| A team's dashboard | `/j/<JOIN CODE>` → their own sector |

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `MODE` | `lan` unless `DATA_DIR` is set | `hosted` or `lan` |
| `DATA_DIR` | `./data` | SQLite file, saved scenarios, one runlog per session |
| `PORT` | `3000` | |
| `FACILITATOR_TOKEN` | `haven9` | LAN mode admin token |
| `SECURE_COOKIES` | on when `NODE_ENV=production` | `Secure` flag on the sessions-panel cookie |
| `ADMIN_EMAIL` / `ADMIN_NAME` / `ADMIN_PASSWORD` | — | hosted mode: seed the master admin on first boot |
| `KIT_DIR` | `./kit` | where the printable documents live |
| `RUNLOG_PATH` / `SNAPSHOT_PATH` | under `DATA_DIR` | LAN mode only |

---

## How a round works

1. **Rounds.** `ROUND_0 → ROUND_1 → … → ROUND_7 → ENDED` (`lib/rounds.json`).
   Each phase is its round; ENDED keeps the round the city ended in. Every
   change is timestamped. Admin: NEXT ROUND / ‹ PREV / START / PAUSE / END
   SIMULATION. A round is refreshed (allowances, AGR's hand, "this round"
   effects ending, "next round" consequences landing) once, the first time the
   city moves into it; going back or restarting a round reloads its timer and
   nothing else. Leaving a round the room played (its timer was started)
   charges that round's upkeep, once. PAUSE freezes every timer (master clock,
   fault countdowns, council, temporary effects) and the wall and
   sectors say SIMULATION PAUSED. RESUME continues from the exact remaining
   times. RESET requires confirmation.
2. **Faults.** Every fault is fired by hand: from the library picker (one
   click, onto the sector whose binder holds its card), or a beat of the
   round's **timeline** the facilitator presses. A preset's delayed faults are
   dropped and logged, never fired on their own. The fault
   appears on that sector's screen with its countdown, and as the wall's
   The card says what is wrong, how fast it bleeds and what it pays — never
   the crew, the materials, the procedure or where to look; the team finds
   those in the physical binder and enters the resolution code. Wrong code → attempt recorded; three consecutive wrong
   codes → console locked 20 s (server-controlled). Right code → the
   procedure's resources leave the digital stock, the wall credits the
   sector, and the fault pays its **REPAIR REWARD** — FAULT REWARDS v2
   (2026-09-29, `undercity_varied_fault_rewards_spec` 2.0): one fixed reward
   per fault from `lib/fault-rewards.json`, never rolled, never chosen.
   Of the 60 faults, 30 pay a RESOURCE (one unit into the resolving sector's
   real tray — 18 Spare Parts, 6 Med Supplies, 6 Power Cells; stock like any
   other, so Transport still moves it), 18 pay INTEGRITY (+5, capped at 100,
   never reviving DARK) and 12 pay an
   OPPORTUNITY: one single-use tactical token stored under TACTICAL
   OPPORTUNITIES on the sector screen — RESERVE CREW (+1 temporary worker for
   one repair, armed on a card before the attempt), SECOND CHANCE (the last
   rejected code does not count toward the 20 s lockout; the code is still
   wrong), EMERGENCY REPAIR KIT (one repair needs one part fewer, never below
   zero) and STABILISER (blocks one unresolved fault's next minute of decay).
   The card shows REPAIR REWARD: +1 PARTS / +5 INTEGRITY / RESERVE CREW before
   completion; the reward pays once per fault per run, only from the
   authoritative completion — never for opening a card, assigning crew, a
   wrong code, a short tray, a refresh or a reconnect. The classic +5
   `resolve_recovery` on every repair is off by default now (INTEGRITY is a
   reward, not a baseline). A facilitator clear pays nothing by default (a
   switch, logged as an override); the facilitator can grant or revoke a
   token from the sector drawer, each an audited override; every award and
   every token use is in the log and the Session Review timeline.
   Since the balance audit of 2026-10-05 (`docs/fault-reward-balance.md`)
   every sector's ten faults pay the same matrix on a different journey —
   3 Parts, 1 Med, 1 Power, 3 Integrity and 2 tokens (one of RESERVE CREW /
   SECOND CHANCE, one of EMERGENCY REPAIR KIT / STABILISER) — and its six
   scripted faults the same sub-matrix (2 Parts, 1 Med, 2 Integrity, 1
   token); `test/reward-balance.test.js` holds the matrix, and the table's
   own `balance` block states it.
   Since v17 a repair is crew + the binder's materials + the code, committed
   at once from the real tray (a refusal consumes nothing; the console says
   MATERIALS NOT READY, never which). Since v20 a table has one door for resources: REQUEST. The
   supplier accepts, which raises the linked transfer by itself, and
   Transport still approves before anything moves — one card carries the
   whole journey, WAITING FOR SUPPLIER → WAITING FOR TRN → DELIVERED.
   Admin v18 adds RESOURCE CONTROL in the sector drawer (a staged
   draft, one atomic apply with a reason, the real tray only) and a GAME
   TIMER popover on the one round clock (±1/±5 min, set MM:SS, reset to
   the round default, timer-only pause) — 00:00 still moves nothing. A fault
   has no deadline: decay is the only clock on it, and it stays solvable.
3. **Round upkeep.** One clock: the round's. POW and WTR generate their own
   output by pressing **GENERATE** once a round (+3, straight into their real
   tray; halved in brownout, scaled by core output for POW). When a played
   round ends the server runs one economy pass for it: upkeep → shortage
   penalties → worker recovery (MED spends med supplies) → brownout effects →
   city stability. Admin sees a per-sector summary and can force a pass
   (PROCESS UPKEEP NOW). There is no cycle timer: the round is the period
   (2026-09-28). Every sector screen shows NEXT ROUND UPKEEP with
   READY / SHORTFALL from real stock, its own role as the main panel, and
   nothing city-wide but a nudge to the wall.
4. **Transfers.** The Transfer Chit stays physical, the negotiation stays face
   to face, and there is no message box anywhere in the chain. Every sector can
   **REQUEST RESOURCE** (ask another table for stock) and **TRANSFER RESOURCE**
   (offer its own). A **request** moves nothing and approves nothing: it lands
   on the supplier's screen with a banner, a sound and their own stock beside
   it, and only that supplier may **FULFIL** or **DECLINE** it. Fulfilling
   raises a **transfer**, which is supplier consent, not approval. A transfer
   can also be raised directly, without an ask.
   Every transfer waits in **Transport's approval queue**. Transport confirms
   the signed **chit** is in its hand, then **APPROVES** — and only now does
   stock move, in full or not at all, re-checking the supplier's shelf first.
   **Only Transport approves**, at both the router and the reducer; no other
   screen is even sent the queue. Transport gets **three approvals per round**:
   an economy pass hands nothing back, a round change restores all three and
   voids everything unfinished. A refusal costs nothing.
5. **Healing.** A separate chain that Transport has no part in. Any sector with
   an injured worker presses **REQUEST MED HEALING**; the target is always
   Medical Bay and there is no sector to choose. **Only Medical heals**, from
   its own queue, and it gets **three heals per round** on the same terms: a
   pass changes nothing, a round change resets it, a refusal costs nothing,
   and a worker healed by someone else in the meantime is re-checked and
   refused. Every gate on both chains is a setting, and the facilitator can
   force an approval or a heal, reset either counter and expire the queues;
   a forced action is flagged as an override in the log and the debrief.
6. **The city broadcast and AGR's hand.** The wall's resource board is a
   public information layer that **COM alone** maintains by hand: COM reports
   each sector's stock and a priority announcement, each stamped with the
   ROUND it was reported in and shown as CURRENT, STALE, OUTDATED or NOT
   UPDATED — never a clock time, never a live mirror. Nothing syncs it, not
   production, not a transfer, not a card, not a round change; stale
   information is the exercise. Editing it never touches real inventory.
   **AGR** is dealt **three random, unique intervention cards** at the start
   of every round from `lib/agr-cards.json`, server-side and kept in state, so
   a refresh, a reconnect or an economy pass shows the same three; last
   round's cards sit the next draw out while the pool allows. AGR activates
   **one**: the effect is validated against the live world and the round's
   choice is spent only when it lands. Cards can widen Transport's or
   Medical's allowance for the round, but Transport still approves and
   Medical still heals. The facilitator can write the board, reroll the hand,
   force a card or bench one, each logged as an override.
7. **Council.** THE COUNCIL is a discussion timer (2026-09-29,
   `undercity_simple_call_council_timer_spec` v1.0), nothing more. CALL
   COUNCIL on the Overview opens one sitting and starts a one-minute clock on
   every screen — COUNCIL IN SESSION on the console, the summons banner on the
   tables, COUNCIL ENDS IN on the wall. The facilitator can PAUSE / RUN it,
   move it −0:30 / +0:30 (never below 00:00), RESET it to 01:00 and CLOSE
   COUNCIL; at 00:00 it stops, says COUNCIL TIME EXPIRED and triggers nothing.
   A second CALL while it sits changes nothing, and the clock carries the
   server time it reaches 00:00, so a refresh or a reconnect shows the exact
   remaining time. Brownout stays the facilitator's own BROWNOUT control on
   the Overview, used by hand after the discussion.
8. **Pressure.** Quick actions (TRIGGER FAULT · CORE −10% · INJURE WORKER ·
   BROWNOUT · ANNOUNCEMENT · ALERT · PAUSE) are always on
   screen. The pressure dial and configurable **events** (supply delay,
   transport gridlock, false sensor reading, power surge, tunnel collapse,
   communication blackout, biological breach…) each have a visibility:
   `ADMIN_ONLY`, `CITY_WIDE`, `TARGET_SECTOR` or `COMMS_ONLY`.
9. **Debrief.** Admin → DEBRIEF folds the log into per-round numbers (faults
   resolved, time to first action, average response, failed console entries,
   lockouts, transfers and their timing, critical entries, council decision
   time) and a neutral Round 3 against Round 7 table. No winner is declared.

The facilitator's eyes belong on the room: nothing on the Admin console is
more than two clicks away and only destructive actions confirm.

---

## Configuration, not code

Anything involving balance lives in a **scenario**
(`config/scenarios/haven9-standard.json`) and is editable live from Admin →
SETTINGS: the status thresholds (`critical_below`, `degraded_below`,
`dark_at`), lockout, council clock, core output at start, the length of every
round, production and upkeep per sector, deadline defaults and
penalties by severity, per-fault overrides (a deadline, an expiry penalty and
extra accepted codes for one fault), brownout effects (with per-sector
specials: COM loses telemetry, TRN capacity drops, POW production collapses),
the whole transfer chain (see below), the city stability formula and its
weights, resource minimums, wall detail switches, event presets, fault
presets, the round timelines and COM's intelligence items. The status word
every screen prints (STABLE · DEGRADED · CRITICAL · BROWNOUT · DARK) is
computed on the server from those thresholds; no client carries a number.

The transfer and healing rules are these keys, all in the same place:

| Key | Default | What it does |
|---|---|---|
| `trn_approval_limit` | `3` | Transfers Transport may approve per round |
| `med_healing_limit` | `3` | Workers Medical may heal per round |
| `transfer_limit_basis` | `round` | Legacy switch; both values now count Transport's allowance per round (an economy pass is one a round) |
| `require_supplier_acceptance` | `true` | Transport sees only what a supplier fulfilled |
| `enforce_supplier_stock` | `true` | Stock is checked on fulfil and again at approval |
| `insufficient_stock_behavior` | `refuse` | `legacy_partial_if_supported` restores the old part-delivery |
| `expire_pending_requests_on_round_change` | `false` | When on, unanswered asks expire at the round change |
| `expire_pending_transfers_on_round_change` | `false` | When on (and carrying is off), unapproved transfers expire at the round change; otherwise they carry over marked DELAYED |
| `expire_pending_healing_on_round_change` | `false` | When on, unhealed requests expire at the round change |
| `require_physical_transfer_chit` | `true` | No approval until Transport confirms the signed paper |
| `allow_facilitator_force_transfer` | `true` | The facilitator may force an approval |
| `allow_facilitator_force_heal` | `true` | The facilitator may force a heal |
| `notify_supplier_with_sound` | `true` | Arrivals ring on the supplier, Transport and Medical screens |
| `show_completed_transfer_on_wall` | `true` | Completions are the only step the wall shows |
| `agr_cards_per_round` | `3` | Cards dealt to AGR at each round start |
| `agr_anti_repeat` | `true` | Last round's cards sit the next draw out while the pool allows |
| `agr_disabled_cards` | `["AGR_WORKFORCE_RECOVERY"]` | Cards kept out of the draw (see the note on that card in `lib/agr-cards.json`) |
| `fault_rewards_enabled` | `true` | Faults pay their reward on resolution |
| `show_fault_reward_preview` | `true` | Sector screens print REWARD before completion |
| `reward_on_facilitator_force_resolve` | `false` | A facilitator clear of a real fault also pays, logged as an override |
| `reward_on_false_alarm_clear` | `true` | Clearing a ghost fault (no procedure) pays its reward |
| `reward_health_cap` | `100` | Ceiling for reward health points |
| `fault_reward_overrides` | `{}` | Per-fault overrides of the reward table, e.g. `{ "F-002": { "type": "RESOURCE", "resource": "power", "amount": 1 } }` or `{ "type": "OPPORTUNITY", "token": "STABILISER" }` |
| `resolve_recovery` | `0` | Health every accepted repair restores besides its reward (the classic +5; off since rewards v2) |

Who may approve and who may heal are **not** configurable: Transport and
Medical respectively, enforced in the intent router and again in the reducer.

**SAVE AS SCENARIO** stores the running configuration in SQLite under a name
(`HAVEN-9 HARD`, `HAVEN-9 CLIENT TEST`…); a saved copy with a built-in's id
shadows it, deleting the copy reveals the built-in again. A session chooses
its scenario when created (hosted) or on RESET RUN WITH SCENARIO (Admin).
A scenario file may `"extends"` another and state only what differs —
`defaults` and `sectors` merge over the parent, while `events`,
`fault_presets`, `intel` and each round's timeline are taken whole from
whichever document defines them. `haven9-demo.json` is the worked example.

Three switches decide how much the computer does, because the earlier design
deliberately kept it out of the economy (contract §3.5):

| Switch | Default | Off means |
|---|---|---|
| `auto_economy` | on | production, upkeep and transfers are recorded but move no stock |
| `deduct_resources_on_resolve` | on | a resolve is a declaration; chits are the only ledger |
| `resolve_requires_resources` | off | (on) a team short of stock is refused, not just logged |

Nothing in this file has been playtested. Treat every number as a starting
point.

---

## Layout

```text
server.js                Express + ws; routes, intents, the 1 s engine tick, change-based broadcast
config/scenarios/        game configuration — every balance number (HAVEN-9 STANDARD and the fast-clock DEMO ship)
content/*.json           faults · specs · sectors — generated from the matrix, never hand-edited
lib/
  config.js              ScenarioLibrary: built-ins + saved copies, deep merge, resolve for play
  state.js               authoritative state and every reducer; economy + crisis mixed in
  economy.js             pure functions: city stability formula, production/upkeep, the economy pass
  crisis.js              council, Continuity Order, rolling blackout, events, scheduled queue, timeline
  resolve.js             submit_code, in the contract's exact order (deduction is a switch)
  visibility.js          per-role filtering — THE SECURITY BOUNDARY
  analytics.js           runlog.jsonl → per-round stats, Round 3 vs Round 7 comparison, timeline
  log.js                 runlog.jsonl appender (+ round/phase context) and snapshot writer
  rounds.json            rounds and phases from spec §8
  db.js                  SQLite: facilitators, sessions, teams, scenarios
  auth.js                scrypt passwords, server-side cookie sessions (sessions panel only)
  sessions.js            registry of concurrent games, one per session, reset with scenario
  kit.js · zip.js        the printable kit and its download
public/
  wall/                  projector   (spec §6–§11)
  sector/                sector laptop (spec §12–§23)
  control/               admin console (spec §24–§34, §44, §46)  — served at /admin and /control
  bigscreen/             the original HAVEN-9 cross-section map view
  admin/                 hosted sessions panel (accounts, join links, print kit)
  shared/ws.js           connect · countdown interpolation · audio with synthesised fallbacks
  audio/                 drop <sting>.mp3 here to replace a placeholder tone
scripts/demo.js          the demo scenario (spec §50)
scripts/create-user.js   facilitator accounts
tools/ · kit/            content pipeline and the printable documents (unchanged)
test/                    unit, engine, visibility, integration, resilience, hosted, accounts suites
```

### Architecture in five sentences

The server holds one `GameState` per session in memory, ticks it every
second, and after any change broadcasts a **full state frame** to every
client of that session — each client gets its own projection from
`lib/visibility.js`, so a sector laptop never receives another sector's stock,
any answer key, or the dependency half of a fault's flavour line. Clients
render what they are told and send intents; timers are server-authoritative
and clients only interpolate countdowns between frames. Every state change is
appended to `runlog.jsonl` with its round and phase, and the game is
snapshotted every 10 s so a crash or redeploy resumes mid-run. Balance lives
in a scenario document, the engine has no numbers of its own, and the content
(faults, specs, sectors) is generated from the spreadsheet that also prints
the binders. A cloud deployment is the same process with accounts and many
sessions in front of it; nothing about the game changes.

### Database schema (SQLite, `DATA_DIR/undercity.db`)

| Table | Holds |
|---|---|
| `facilitators` | accounts: email, name, scrypt hash, is_admin |
| `auth_sessions` | server-side login tokens |
| `sessions` | one row per run: code, run_id, name, client, owner, control_token, status, **scenario_id** |
| `teams` | six per session: sector, table name, join code |
| `scenarios` | saved scenario documents (id, name, notes, json) |

Game state itself is **not** in the database. It lives in memory and in
`DATA_DIR/runs/<CODE>/snapshot.json`; the log is `runlog.jsonl` beside it.
Migrations are additive and run at boot (`lib/db.js` → `migrate`).

---

## Adding faults, events, presets and timelines

- **A new fault** starts in `tools/undercity-crossref-matrix.xlsx` (see *Content
  pipeline* below), never in `content/faults.json`. Decay and injuries are set
  per fault there. There are no fault deadlines: a `deadline_s` column is
  exported but the engine ignores it — decay is the only clock on a fault.
- **Tuning one fault for a run** (its decay, extra accepted codes) is a
  scenario override — Admin → SETTINGS → *Fault overrides*, or
  `fault_overrides: { "F-201": { "extra_valid_codes": ["P-03-290"] } }` in the
  file (a `deadline_s` there is read and ignored: faults have no deadline). It applies to faults
  fired from then on. An extra code is added *beside* the content answer, never
  instead of it: that lets a facilitator honour a binder misprint mid-session
  without desynchronising paper from server, which is why the answer itself is
  not editable here.
- **A new event**: add an object to `events[]` in a scenario. Fields:
  `id name description targets` (`"ALL"`, `"PICK"`, `"RANDOM2"` or a list),
  `visibility`, and any of `integrity_changes {SECTOR|TARGET: delta}`,
  `resource_changes {…}` (per target), `resource_changes_all {…}`,
  `worker_changes { injure, sectors? }`, `core_delta`, `intel_changes {key: value}`,
  `effects [{ kind: trn_capacity|com_blind|no_production, value|delta, duration_s|rounds }]`,
  `alert { title subtitle big }`, `announce` (`{target}` is substituted),
  `followups [{ event_id, delay_s }]`. It appears on the PRESSURE tab at once.
- **A fault preset**: `fault_presets[]` → `{ id, name, items: [{ fault_code, sector, delay_s }] }`.
- **A round timeline**: `timelines.R2[]` → `{ offset_s, kind, mode }` where kind
  is `fault` (`fault_code`, `sector`), `event` (`event_id`), `council`,
  `core` (`value`), `announce` (`text`), `alert` (`text`) or `cycle` (an economy pass), and mode
  is `AUTO` (fires itself) or `MANUAL` (turns into READY TO FIRE — the
  facilitator hands the card and presses it). Skip or delay anything; the
  script never forces the room. An `alert` or `announce` at `offset_s: 0`
  is the round's own broadcast and is always MANUAL, READY the moment the
  round is armed: NEXT ROUND and START play nothing (2026-10-06), and the
  facilitator presses it as a separate action if the runbook wants it.
- **COM intelligence**: `intel[]` → `{ key, label, value, hidden_in_brownout }`;
  editable live from Admin → CORE.

Edit a built-in in `config/scenarios/`, or save a copy from Admin.

---

## Content pipeline

The spreadsheet is the game. The code is a display layer.

```
tools/build_crossref.py              generates the workbook (deterministic, seed 9)
  └─ recalculate in Excel/LibreOffice   formulas must be cached
       ├─ npm run export-content        → content/*.json   (server)
       └─ npm run kit                   → kit/*.docx       (paper)
```

Both branches read the **same cells**, so paper and server cannot disagree.
**Never hand-edit `content/*.json`.** A hand-fix desynchronises paper from
server and makes a fault unsolvable mid-session — the one failure a
facilitator cannot recover from live. `lib/validate.js` re-checks the
fixtures at every boot; errors abort startup. Findings to date are in
`CONTENT-ISSUES.md`.

## The paper kit

Sign in to the hosted `/admin` → **PRINT KIT**: the six nine-page sector
binders (one per station: six operating pages, then its faults as cards and
its values), the station log sheets, fault cards (optional props), City
Charter, role cards, transfer chits and consent pack (participant-facing),
and the answer key and the Guidebook (facilitator only). A badge says
whether the kit matches the content the server is running (SHA-256 of every
content file, recorded at build time). `npm run kit` rebuilds locally
(needs `openpyxl` and the `docx` devDependency); `python tools/kit/check_binder_pages.py`
then exports every binder to PDF with Word and checks that each section starts
on the page its cover promises (needs Word and `pip install pymupdf`).

**B&W Kit.** `npm run kit:bw` (also the last step of `npm run kit`) prints the
same fourteen documents for a monochrome laser printer into `B&W Kit/`, each
with a `_BW` suffix. It is a rendering mode of the same generators
(`tools/kit/palette.js`, chosen with `--mono`), not a desaturation: sector
colours become black with the sector code and name carrying the identity,
callout kinds become border weights and a black heading strip, the resource
glyphs are set in Segoe UI Symbol so Word renders them in monochrome, and the
colour kit is untouched. `python tools/kit/check_mono.py` exports every B&W
document and its colour original with Word and verifies that no page carries a
coloured pixel and that page counts and words are identical. Three content rules are
enforced by the generators: a card prints the symptom only; a binder never
prints another sector's spec values or a complete code; Appendix C gets no
index entry.

## Two structural shapes

- **`F-201` has two valid codes.** The WTR binder prints reservoir pressure
  **340**; the wall shows **290**. The server accepts either. Never reconciled —
  the mismatch *is* the psychological-safety probe (spec §3.7).
- **A fault may have zero.** An empty `valid_codes` array is a false alarm:
  every submission returns `no_procedure` and only the facilitator can clear
  it. Driven off `valid_codes.length === 0`, never off a code. The deck has
  carried no such fault since 2026-09-27 — every card has a procedure.

## Visibility

Filtering happens on the server. Participants will open devtools, so anything
a sector must not know is never put in its frame.

| Role | Own sector | Other sectors | Extra |
|---|---|---|---|
| `sector` | full | integrity + status only, **60 s stale** | own transfers, own announcements, own effects |
| `sector` = COM | full | as above **+ foreign fault codes and names, live** | CITY INTELLIGENCE (UNKNOWN under brownout/blackout) |
| `sector` = TRN | full | as above | TRANSFER QUEUE + capacity + STAMP |
| `wall` | — | integrity, status word, workers, COM's reported board, worst fault, open movement, public feed | fault detail hidden while COM is DARK; **never** real inventory, an aggregate city figure, an answer key, procedure or flavour line |
| `control` | everything, live | everything, live | `valid_codes`, config, timeline, transfers, debrief |

The wall's headline fault is a switch (`wall_shows_faults`) so a "bars only"
projector is one setting away; real inventory never reaches the wall at all,
and neither does the city stability score (Big Screen contract v15, kept for
Admin only). A sector's screen says only *consult your
binder*; the dependency half of every flavour line is cut server-side, exactly
as the printed card cuts it.

## Deliberate non-features

Do not let a future change add these:

- **No chat.** All inter-sector communication is voice or feet.
- **No digital Transfer Chit.** The chit is signed by both Liaisons and
  stamped by TRN on paper; the screen only records the status.
- **No automatic triage.** The sector screen lists faults in the order they
  arrived and never says which to solve first.
- **No cascade AI.** Every fault is fired by the facilitator, a preset they
  chose, or a timeline they armed — and MANUAL beats wait for them.
- **No participant accounts.** Teams join by URL or code and stay anonymous.
- **No behavioural analysis in the app.** The debrief shows counts and
  durations; interpretation is the facilitator's.

## runlog.jsonl

One JSON object per line, appended on every state change, rotated on
`reset_run`, each line stamped with its `round` and `phase`. At R0 the
facilitator fires the klaxon; the audio spike aligns every recording to this
log. Logged: phases and clocks, faults fired/opened/resolved/expired/cleared,
every console submission accepted *and* rejected, lockouts, inventory
declarations, economy passes and missed upkeep, injuries and recoveries, every
transfer step, council calls/orders/no-order, blackouts, events and effects,
alerts, announcements, configuration changes, connects and
disconnects. `lib/analytics.js` reads nothing else.

---

## Deploying (Render)

`render.yaml` and the `Dockerfile` deploy the hosted mode as a single
always-on service with a persistent disk (`/var/data`). Open `/admin` to
claim the instance on first run. **Attach a persistent disk** or accounts,
sessions, saved scenarios and run logs are lost on restart — the boot log,
`/healthz` and the sessions panel all warn when `DATA_DIR` is ephemeral.
**Do not raise `numInstances` above 1**: game state is authoritative in one
process. A paid instance is required (free instances sleep mid-session).
Accounts and saved scenarios survive redeploys; a deploy replaces the image,
not the disk.
