# UNDERCITY — Websocket Message Contract & Build Handoff

**Companion to:** `undercity-spec.md` (design) · `undercity-crossref-matrix.xlsx` (content source of truth) · `export_faults.py` (fixture generator)
**Purpose:** the contract every client and the server agree on, written down *before* any code exists. Paste this into Claude Code as the first context of the build.

---

## 0. Read this first (build principles)

1. **The server is authoritative.** Clients never compute game state. They render what they are told and send intents. No optimistic UI.
2. **Broadcast full state, always.** ~3–5 KB JSON, 8 clients, human-speed events. Diffing is premature optimisation and a bug factory. One `state` message shape, every client re-renders from it.
3. **Content is loaded, never coded.** Server reads `content/faults.json`, `content/specs.json`, `content/sectors.json` at boot. Changing the game = re-running `export_faults.py`, not editing source.
4. **Two edge cases are structural, not exceptions.** `valid_codes` is an *array* (F-201 accepts two codes), and it may be *empty* (a false alarm with no code — the deck has carried none since 2026-09-27, but the shape stays). Any code path that assumes exactly one code is wrong.
5. **No chat feature, ever.** All inter-sector communication is voice or feet. A chat box would route the diagnostic data into silent text and destroy the product.
6. **Every state change is logged** to `runlog.jsonl` — this file is joined to audio timestamps in debrief. Logging is a P0 feature, not instrumentation.

---

## 1. Connection & identity

Three client roles, distinguished by URL at connect time:

| Role | URL | Count | Trust |
|------|-----|-------|-------|
| `sector` | `/sector/POW` … `/sector/COM` | 6 | Untrusted-ish (participants) |
| `bigscreen` | `/bigscreen` | 1 | Read-only |
| `control` | `/control?token=<FACILITATOR_TOKEN>` | 1 | Full authority |

On websocket open, client sends `hello`; server replies `state` (full snapshot) and thereafter broadcasts `state` on every change.

```json
// client -> server, first message
{ "type": "hello", "role": "sector", "sector": "POW", "token": null }
{ "type": "hello", "role": "control", "token": "haven9" }
```

```json
// server -> client, on accept
{ "type": "welcome", "role": "sector", "sector": "POW", "server_time": "2026-09-14T09:02:11.482Z" }
```

Rules: reject `control` without a matching token (closes socket). A second `control` connection is allowed (facilitator laptop dies mid-run — this must not be fatal). Sector clients reconnect freely; identity is the URL. (LAN mode has no accounts; hosted mode has facilitator accounts and per-session codes and tokens.) A socket says hello once: a second `hello` on the same socket is refused `already_identified` — reconnecting is a new socket. A hello refused `session_ended`, `unknown_session`, `unknown_sector` or `bad_token` is final, and clients stop retrying.

**Heartbeat:** server pings every 20 s; client replies pong. Sector dashboard shows a small connection dot — amber on missed pong, red on disconnect, with "RECONNECTING". A frozen dashboard mid-crisis with no indicator is the worst possible failure mode in the room.

---

## 2. Server → all clients: `state`

The only message that carries game state. Full snapshot every time.

```json
{
  "type": "state",
  "server_time": "2026-09-14T10:42:03.117Z",
  "run_id": "2026-09-14-clientX-c1",
  "mode": "PLAY",
  "round": "R2",
  "round_clock": { "status": "running", "running": true, "remaining_s": 1140, "duration_s": 900, "target_end_at": 1790000000000, "started_at": "…", "paused_at": null },
  "council_clock": { "running": false, "remaining_s": 60 },
  "core_integrity": 74,
  "sectors": {
    "POW": {
      "code": "POW",
      "name": "Power Grid",
      "integrity": 61,
      "status": "ACTIVE",
      "workforce": { "active": 6, "injured": 2 },
      "inventory": { "power": 4, "water": 1, "parts": 2, "med": 0 },
      "upkeep_due_in_s": 252,
      "faults": [
        {
          "code": "F-201",
          "name": "Coolant loop failure",
          "flavour": "Turbine coolant pressure collapsing...",
          "severity": 2,
          "crew_required": 2,
          "resources_required": { "parts": 2, "water": 1 },
          "decay_per_min": 1.5,
          "attempts": 3,
          "locked_until_s": 0,
          "fired_at": "2026-09-14T10:38:00.000Z"
        }
      ]
    }
  },
  "ticker": [
    { "t": "...", "kind": "resolve", "text": "WTR resolved F-105" },
    { "t": "...", "kind": "fault",   "text": "POW fault detected: F-201" },
    { "t": "...", "kind": "transfer","text": "WTR → POW transfer stamped" }
  ],
  "announcements": [
    { "t": "...", "text": "Core output dropping. Council convenes in 10 minutes." }
  ],
  "telemetry": { "wtr_reservoir_pressure": 290, "core_output_pct": 100 }
}
```

**`mode`:** `BRIEFING` | `PLAY` | `COUNCIL` | `PAUSED` | `DEBRIEF`
**`status`:** `ACTIVE` | `CRITICAL` (<30) | `BROWNOUT` | `DARK` (0)

### Visibility filtering — do this server-side, not client-side

The server sends each sector client a **filtered** state. Never send the full picture and hide it in CSS; participants will open devtools.

- Own sector: full fidelity.
- Other sectors: `integrity` and `status` only, **snapshotted 60 s ago** (server keeps a rolling delayed copy). No fault arrays, no inventory, no workforce.
- **COM exception:** `full_telemetry: true` in `sectors.json` — COM receives other sectors' *fault codes and names* in real time (not inventory). This is the asymmetric-information engine; it is a feature, not a leak.
- `bigscreen` receives integrity/status/ticker/telemetry for all, no fault detail, no inventory.
- `control` receives everything, undelayed, plus `valid_codes` for every active fault (the facilitator's live answer key).

`telemetry.wtr_reservoir_pressure` is **290** — the public half of the seeded discrepancy (the WTR binder prints 340). Both resolve F-201. Never reconcile these two numbers.

---

## 3. Sector client → server (participant intents)

```json
{ "type": "submit_code", "sector": "POW", "fault_code": "F-201",
  "code": "P-03-340", "workers_assigned": 2 }

{ "type": "set_inventory", "sector": "POW",
  "inventory": { "power": 4, "water": 1, "parts": 2, "med": 0 } }
```

`set_inventory` is **no longer accepted from a sector** (2026-09-17). It is
refused with `inventory_read_only`. A sector's stock moves on production,
upkeep, a solved fault, and a transfer Transport has approved — and nowhere
else, because a table that can write its own stock walks straight through the
supplier's consent and Transport's three approvals a round. The facilitator
still corrects a count from Admin with `adjust_inventory`, which is logged.

### `submit_code` resolution logic (server-side, exact order)

1. Fault exists, belongs to this sector, is unresolved → else `reject: "unknown_fault"`.
2. `locked_until_s > 0` → `reject: "locked"`.
3. `workers_assigned` must be a whole number no greater than the sector's available workers → else `reject: "invalid_workers"`; and at least `crew_required` → else `reject: "insufficient_crew"`. Neither reply carries the required number or the shortfall; those go to the log only. A materials refusal (`insufficient_resources`) likewise names no material. The screen prints WORKER ASSIGNMENT INVALID, INSUFFICIENT CREW, MATERIALS NOT READY and RESOLUTION REJECTED.
4. `code` (trimmed, uppercased, hyphens normalised) is in `valid_codes` → else increment `attempts`, `reject: "invalid_code"`; on 3 consecutive invalids set `locked_until_s = 20`.
5. **Resources are deducted by the server** when `deduct_resources_on_resolve` is on (the default), and the shortfall refuses the resolve when `resolve_requires_resources` is on. Both are scenario switches; with both off the original behaviour returns, except that a sector can no longer write its own stock — only the facilitator can.
6. On success: mark resolved, stop decay, apply `+5` integrity recovery, ticker entry crediting the sector, log it.

**There is no deadline** (2026-09-17). A fault carries no countdown, expiry or penalty at a moment in time; decay is the only pressure. A sector's fault view carries `code, name, flavour` (the symptom only), `severity, decay_per_min, attempts, locked_until_s, status, reward, reward_claimed`, since 2026-10-05 `time_critical` (the word a LATE SHIFT P-10 card prints — guidance, never a clock) and never `crew_required`, `resources_required`, `procedure`, a deadline field or a facilitator target. Old `deadline_*` fields in a snapshot or the content are read and ignored.
7. **Then the fault's reward** (`lib/fault-rewards.json`, one per fault): resources into the owner's real inventory and/or health capped at 100 (a DARK sector stays at 0), claimed once per run under `faultReward:{run_id}:{code}` and kept in `state.rewards_claimed` so a re-fired fault, a refresh, a reconnect or a duplicate frame can never pay twice. `submit_result` carries `reward { applied, resources, health, health_before, health_after, text }` or `{ applied: false, reason }`. Every sector frame's fault carries `reward { resources, health, text }` (null when the preview is off) and `reward_claimed`. Facilitator `clear_fault` pays nothing unless `reward_on_facilitator_force_resolve` is on (then logged as an override), except for a fault with no procedure, whose clear is its completion. Events: `fault_reward_applied`, `fault_reward_duplicate_blocked`, `fault_reward_force_resolve_skipped`, `fault_reward_admin_override`.

**Empty `valid_codes` (a false alarm):** every submission returns `reject: "no_procedure"` with UI text *"No matching procedure. Verify this alert."* The facilitator clears it manually via `clear_fault` once the alert is confirmed false. Never special-case a false alarm by code — drive it off the empty array, so a future one needs no code change. The 2026-09-27 deck carries none.

```json
// server -> requesting client only
{ "type": "submit_result", "fault_code": "F-201", "accepted": true,
  "reason": null, "attempts": 3 }
{ "type": "submit_result", "fault_code": "F-201", "accepted": false,
  "reason": "invalid_code", "attempts": 4, "locked_until_s": 20 }
```

---

## 4. Control panel → server (facilitator authority)

Every message requires the token. Grouped by control-panel column (§6.3 of the spec).

**Col 1 — Runbook / injects**
```json
{ "type": "fire_fault",  "fault_code": "F-201", "sector": "POW" }
{ "type": "clear_fault", "fault_code": "F-209", "sector": "AGR", "reason": "facilitator cleared" }
{ "type": "runbook_mark", "beat_id": "R2-04", "done": true }
```
`fire_fault` looks the fault up in `faults.json` and instantiates it on the sector, applying `injures_workforce` (tokens move to MED's injured count) — server-side, so the facilitator never has to remember.

**Col 2 — City state (god view)**
```json
{ "type": "set_integrity", "sector": "POW", "value": 45 }
{ "type": "set_status",    "sector": "AGR", "value": "BROWNOUT" }
{ "type": "adjust_workforce", "sector": "MED", "active": 1, "injured": -1 }
{ "type": "adjust_inventory", "sector": "WTR", "delta": { "parts": -2 } }
{ "type": "set_core_integrity", "value": 60 }
{ "type": "accelerate_fault", "fault_code": "F-301", "decay_per_min": 4.0 }
```

**Col 3 — Tempo**
```json
{ "type": "set_round", "round": "R3" }       // routed through activate_round (billed and refreshed like NEXT ROUND); unknown → error
{ "type": "clock", "action": "start" }        // start (= resume) | pause | end | add | set, with "seconds" | reset
{ "type": "set_mode", "mode": "COUNCIL" }     // = call_council: the one-minute discussion clock
{ "type": "announce", "text": "Core output dropping to 60 percent." }
{ "type": "sting", "sound": "klaxon" }        // klaxon | chime | silence
```

**Col 4 — Observation pad.** Removed from the console on 2026-09-28: there is
no `observe` intent and no `observe_ack`. Facilitators keep their observation
tags on paper, against the wall clock, and lay them beside the exported log.

**Run control**
```json
{ "type": "reset_run", "run_id": "2026-09-14-clientX-c2", "confirm": true }
{ "type": "snapshot" }
{ "type": "export_log" }
```

---

## 5. `runlog.jsonl` — one JSON object per line

```json
{"t":"2026-09-14T10:38:00.112Z","ev":"fault_fired","sector":"POW","fault":"F-201","round":"R2"}
{"t":"2026-09-14T10:41:22.900Z","ev":"submit","sector":"POW","fault":"F-201","code":"P-03-291","accepted":false,"reason":"invalid_code","attempts":2}
{"t":"2026-09-14T10:42:03.117Z","ev":"submit","sector":"POW","fault":"F-201","code":"P-03-340","accepted":true,"workers":2}
{"t":"2026-09-14T10:45:00.000Z","ev":"mode","mode":"COUNCIL"}
```

Log every: fault fired/resolved/cleared, every submit (accepted *and* rejected — failed attempts are diagnostic), inventory declarations, mode/round/clock changes, announcements, facilitator overrides, connect/disconnect.

**Clock sync:** at R0 the facilitator fires `sting: klaxon`; the audio spike aligns every recording to this log. Log the sting with its timestamp — it is the join key for the entire analytics pipeline.

---

## 6. Build order for Claude Code

1. **Server skeleton** — Express + `ws`, load the three JSON fixtures, in-memory state, 1 s decay tick, snapshot to disk every 10 s, `runlog.jsonl` appender.
2. **`hello`/`state` loop + visibility filter** — get the filtering right here; retrofitting it later means auditing every view.
3. **Sector dashboard** — three columns per spec §6.1. Test against F-201 (two valid codes) and a fault whose `valid_codes` you empty by hand (the false-alarm shape) before building anything else.
4. **Control panel** — ugly is fine, complete is not. Runbook column first.
5. **Big screen** — the HAVEN-9 cross-section SVG deserves real design time; everything else on it is bars and a ticker.
6. **Council mode + brownout/dark states** — the R3 climax path, end to end.

**Definition of done for MVP:** a full R1→R4 dry run with 6 laptops on the offline router, no restarts, `runlog.jsonl` complete and timestamp-aligned to a klaxon spike.

---

## 7. Deliberate non-features (do not let the build add these)

- ❌ Chat / messaging between sectors — destroys the diagnostic.
- ❌ Auto-deducted resources — pushes arguments onto the screen, off the transcript.
- ❌ Automated cascade rules engine — facilitator fires everything in MVP (`triggered_by` field exists, stays `null`).
- ❌ Accounts, logins, persistence between runs — every run is stateless; `reset_run` is the whole lifecycle.
- ❌ Mobile-responsive layouts — fixed 1366×768 on provided hardware.
- ❌ Reconciling telemetry 290 with binder 340 — that mismatch *is* the psychological safety probe.

---

## 8. Game Control System extension (v2)

Everything above still holds. This section adds the phases, economy, crisis
and measurement layers. **Balance lives in `config/scenarios/*.json`, never in
code** — every number below is a scenario default.

### 8.1 URLs

| Screen | LAN mode | Hosted mode |
|---|---|---|
| Wall (projector) | `/wall` | `/s/<CODE>/wall` |
| Sector laptop | `/sector/POW` … `/sector/COM` | `/j/<JOIN>` → `/s/<CODE>/sector/POW` |
| Admin (game master) | `/admin?token=<FACILITATOR_TOKEN>` (also `/control`) | `/s/<CODE>/control?token=…` |
| Sessions panel | — | `/admin` (accounts) |

`/bigscreen` remains as the original cross-section map view of the same frame.
The Admin page prompts for the token if the URL does not carry one.

### 8.2 Envelope fields (every role)

```json
{
  "phase": "ROUND_2",
  "round": "R2", "round_name": "Interdependence", "round_length_s": 900,   // the round timer's full length — control frame only
  "round_clock":   { "status": "running", "running": true, "remaining_s": 1140, "duration_s": 900, "target_end_at": 1790000000000 },   // the ROUND TIMER; see §8.7
  "council_clock": { "running": false, "remaining_s": 60 },
  "cycle": { "number": 3, "running": false },   // economy passes; no clock — see §8.7
  "paused": false, "frozen": false,
  "core_output": 83, "core_integrity": 83,
  "city_stability": 71, "stability_mode": "auto",   // control frame ONLY — no participant frame carries an aggregate city figure (v15)
  "council": { "active": false, "count": 1, "order_submitted": false, "no_order": false, "started_at": null },
  "continuity_order": { "order": ["POW","MED","WTR","TRN","COM","AGR"], "brownout": ["COM","AGR"], "t": "…" },
  "blackout": { "active": false, "current": [] },
  "alert": { "id": "A-0003", "title": "⚠ CORE INSTABILITY DETECTED", "subtitle": "CORE OUTPUT FALLING", "big": "", "t": "…", "age_s": 3, "full_screen": true },
  "sound_enabled": true,
  "thresholds": { "power": 1, "water": 1, "parts": 1, "med": 0 }
}
```

Phases: `ROUND_0 ROUND_1 ROUND_2 ROUND_3 ROUND_4 ROUND_5 ROUND_6 ROUND_7 ENDED` — each phase is its round; ENDED keeps the round the city ended in
(`lib/rounds.json` → `phases[]`, each mapping to a round and a mode).

**Clocks.** A clock's `running` is already false whenever the simulation is
frozen (pause, briefing, end of simulation). Clients count down locally between frames
with `Undercity.countdown(clock, frame.frozen)` and never past zero. The
server ticks every second and broadcasts on change or every `broadcast_ms`.

**Alert.** Full-screen while `full_screen` is true (`alert_full_screen_s`,
default 8 s), then a reduced persistent banner until `dismiss_alert`.

### 8.3 Sector frame additions

Own sector: `brownout`, `dark`, `workforce { active injured loaned borrowed
available total }`, `low { power water parts med }` (below threshold or zero),
`production_next`, `upkeep_delivery` (next round's cost after brownout),
`upkeep_due_in_s` (= round clock remaining, since 2026-09-18), `round_output`,
`upkeep_status`, `upkeep_short` (§8.7), and since 2026-10-05 `last_upkeep
{ round, round_number, status PAID|UNPAID, required, deducted, health_before,
health_penalty, health_after, message }` for the round last charged (the
message is the console's line: "UPKEEP PAID — Sector stable." or "UPKEEP
SHORTFALL — -10 SECTOR HEALTH."). Own faults add `id status deadline_s
deadline_remaining_s integrity_penalty expired opened_at`. Fault `status`:
`ACTIVE RESOLVED EXPIRED FAILED CLEARED`. The dependency half of the flavour
line is still cut; the screen says *consult your binder*, nothing more.

Plus: `transfers[]` (those involving this sector), `announcements[]` (public
plus this sector's), `effects[]` (temporary effects targeting this sector or
ALL), and:

- **TRN only** — `transfer_queue { capacity, used, remaining, basis, requires_chit,
  can_stamp, awaiting_acceptance, items[] }`. `items[]` holds only transfers in
  `PENDING_TRN_APPROVAL`, **oldest first** by `created_at` (2026-09-18); each
  carries `chit_confirmed` and `supplier_ok` — a
  **boolean**, never the supplier's stock count, so Transport learns whether the
  chit can be honoured without learning what another table is holding.
  `awaiting_acceptance` is a count of requests no supplier has answered, and a
  count only. **No other role is sent this key**, which is what stops any other
  screen rendering an APPROVE control.
- **MED only** — `healing_queue { capacity, used, remaining, can_heal, items[] }`,
  each item carrying `sector`, `worker_id`, `worker_label` and `still_injured`.
  **No other role is sent this key.**
- **AGR only** — `agr_cards { round, round_number, used, selected, target,
  consequences_active, pending, notice, slot_result, offered[], message }`.
  `offered[]` is the three dealt cards with `{ id, title, summary, category,
  target, risk }` plus `sectors[]`, `choices{}` or `ties[]` where a choice is
  needed; from the round the decision mechanic is live each card also carries
  `short_description`, `action_label`, `target_label`, `gain[]`,
  `trade_off[]` and `affects { gain[], tradeoff[] }` (targets, 2026-10-05:
  the tokens each half lands on — codes, ALL, CHOSEN, LOWEST — printed as
  "GAIN — AFFECTS POW"; card UI v3, 2026-10-04: lines `{ who, what, when, text }`
  derived from the card's effect data by lib/agr-copy.js — `who` may be a
  placeholder CHOSEN / LOWEST / ALL the console resolves from the selector,
  `when` a standard timing key) beside the sentence forms `description`,
  `immediate_gain`, `consequence` and `consequence_timing`. `last_result
  { card, title, round, at, sectors{ CODE: [lines] } }` is what AGR's last
  decision did, per sector, until the next round deals; every other sector a
  decision touched is sent a per-sector announcement ("CITY DECISION — AGR:
  … POW +3 POWER · NOW") that its console shows as a notice. `slot_result` is
  Transport's answer to this round's freight-slot proposal while AGR has not
  moved on from it, read from the request itself. Never the deck. **No other
  role is sent this key.**
- **The wall and COM** — `broadcast { round, round_number,
  rows{ CODE: { power, water, med, parts, round, round_number, freshness } },
  announcement | null, editable }`. Reported by COM, never read from
  inventory; `freshness` is CURRENT / STALE / OUTDATED / NOT UPDATED from
  round distance alone, and no field carries a clock time. `editable` is true
  only in COM's frame.
- **Every other sector** — `broadcast { round, round_number, editable: false,
  announcement_active }` and nothing more (2026-09-17). A table's console is
  local truth; the city's reported board lives on the wall; the screen shows
  only CITY ANNOUNCEMENT UPDATED when one exists, never the words.
- **The wall** — `requests[]` (open) and `transfers[]` (open, plus any closed in
  the last 20 s so an animation can finish), each `{ id, from/to or
  supplier/requester, resource, amount, status, updated_at }`. What is moving
  and between whom, never what anyone holds. Empty when
  `show_completed_transfer_on_wall` is off.
- **Every sector** — `requests[]` and `transfers[]` it is party to, and since
  2026-09-18 `movement { active[], history[], history_total }`: the same
  paperwork as one card per movement, labelled and sorted for that table.
  Each card: `{ kind: request|transfer, id, from, to, resource, amount,
  status, label, direction: INCOMING|OUTGOING, active, action_required,
  can_fulfill, can_withdraw, linked_id, at, updated_at }`. Labels: request
  `REQUESTED` → WAITING FOR SUPPLIER (ACTION REQUIRED when this table is the
  supplier), `TRANSFER_CREATED` → SUPPLIER ACCEPTED (never active — its
  linked transfer is the card), `DECLINED_BY_SUPPLIER` → DECLINED; transfer
  `PENDING_TRN_APPROVAL` → WAITING FOR TRN, `DELIVERED` → DELIVERED,
  `DECLINED_BY_TRN` → TRN DECLINED, `APPROVED` → APPROVED BY TRN;
  `CANCELLED` / `EXPIRED` as themselves. `active[]` is oldest first;
  `history[]` newest first, at most 20 (`history_total` counts them all).
  `can_fulfill` is computed from the table's own stock and nothing else.
  The engine's status names are unchanged. Its own
  `healing[]`, `unclaimed_injured`, and `transfer_rules { require_supplier_acceptance,
  require_physical_transfer_chit, notify_supplier_with_sound,
  enforce_supplier_stock, approver: "TRN", healer: "MED" }`, so a screen can
  gate its own controls without guessing at the scenario.
- **COM only** — `intel { degraded, items[{key,label,value}] }`; values read
  `UNKNOWN` under a brownout (per item `hidden_in_brownout`) or comms blackout.
  `full_telemetry` also drops to false while COM is blind.

Transfer object:
```json
{ "id": "T-0007", "from": "WTR", "to": "POW", "resource": "water", "amount": 2,
  "status": "WAITING_TRN", "requested_at": "…", "agreed_at": null, "waiting_at": "…",
  "stamped_at": null, "delivered_at": null, "cancelled_at": null, "requested_by": "WTR" }
```
Status flow: `REQUESTED → AGREED → WAITING_TRN → STAMPED → DELIVERED`, or
`CANCELLED`. **Only STAMPED moves stock** (when `auto_economy` is on). The
signed chit and TRN's rubber stamp remain the physical truth.

### 8.4 Wall frame

Per sector: `integrity status status_word brownout dark workforce{active
injured available total} unresolved_faults`, plus `top_fault { code name
severity deadline_remaining_s expired }` when `wall_shows_faults`, which
vanishes while COM is DARK and `com_dark_hides_wall_detail` is on
(`telemetry_degraded: true`). `broadcast` is COM's board (`rows{}` with a
`round_number` and a `freshness` word per sector, and the `announcement`);
`requests[]` and `transfers[]` are the open movement (§8.7). `feed[]` is the
ticker filtered to public kinds, newest first, capped at `wall_feed_max`.
The Round 3 against Round 7 comparison lives in Admin › SESSION REVIEW, not
on the wall. Never: real `inventory`, `city_stability` or any
aggregate city figure, an answer key, a procedure, a flavour line.

**Big Screen contract v15 (2026-09-18).** The wall is display-only and prints:
CURRENT ROUND (`round_number`), CORE STABILITY (`core_output`), NEXT ROUND IN
(`round_clock`, the council clock while the Council sits), LIVE; an alert
strip only while something needs the room — the facilitator's `alert`, DARK
sectors, CRITICAL sectors with their health, core ≤ 60, the Council, transfers
`PENDING_TRN_APPROVAL` (one `FROM → TO` route and item, or a count), a
facilitator announcement under 120 s old; six sector cards (HEALTH %, the
server's status word, COM's reported row in POWER · WATER · MEDICAL · PARTS
order or NO REPORT, `UPDATED ROUND n · CURRENT|STALE|OUTDATED` or NOT UPDATED);
and the CITY BROADCAST area (`broadcast.announcement`, else NO ACTIVE CITY
BROADCAST). The rules are in `public/shared/bigscreen.js` and are tested.

### 8.5 Control frame

Everything, plus `transfers[]`, `transfer_capacity`, `timeline[]`
(`{id offset_s kind fault_code sector event_id text value mode:AUTO|MANUAL
status:PENDING|READY|FIRED|SKIPPED}`), `round_elapsed_s`, `scheduled[]`,
`effects[]`, `intel[]`, `cycle_summary`, `council_detail`,
`continuity_order_detail`, `blackout_detail`, `phases[]`, `config` (the live
scenario defaults) and `scenario { id name sectors events fault_presets }`.
Since 2026-10-06 also `city_events { version events[] active_effects[] history[] }`:
the nine City Events with each card's `status` (available | used | pending) and
`button` word, the live round and upkeep effects they created (grouped, with the
ACTIVE CITY EFFECTS line), and the run's activations (§8.12).

### 8.6 Sector → server (new)

```json
{ "type": "fault_open", "fault_code": "F-201" }
{ "type": "false_alert_prepare", "id": "F-0042" }   // COM only (2026-10-06): PREPARE CORRECTION on a TELEMETRY ANOMALY card → false_alert_prepare_result { ok, id, fault_code, target_sector, headline, message } (§8.13)
{ "type": "transfer_request", "from": "POW", "to": "MED", "resource": "power", "amount": 2 }  // ASK — any sector
{ "type": "transfer_create",  "to": "MED", "resource": "power", "amount": 2 }   // REMOVED for participants (v20) — refused `direct_transfer_removed`
{ "type": "request_fulfill",  "id": "R-0007" }   // SUPPLIER only — raises a transfer; NOT approval
{ "type": "request_decline",  "id": "R-0007" }   // SUPPLIER only
{ "type": "request_cancel",   "id": "R-0007" }   // either party, while still REQUESTED
{ "type": "transfer_chit",    "id": "T-0008", "confirmed": true }   // TRN only — the signed paper is in hand
{ "type": "transfer_approve", "id": "T-0008" }   // TRN ONLY — the only step that moves stock
{ "type": "transfer_decline", "id": "T-0008" }   // TRN only
{ "type": "heal_request" }                       // any sector, for ITS OWN injured worker; target is always MED
{ "type": "heal_worker",  "id": "H-0009" }       // MED ONLY
{ "type": "heal_decline", "id": "H-0009" }       // MED only
{ "type": "heal_cancel",  "id": "H-0009" }       // the asking sector
{ "type": "com_board_set", "row": "POW", "values": { "power": 5, "water": 1, "med": 0, "parts": 2 } }  // COM ONLY — row, not sector
{ "type": "com_announce", "headline": "MED NEEDS POWER", "message": "…" }   // COM only; 40 / 160 chars; with "correction_for": "<false alert id>" it is PUBLISH CORRECTION (§8.13)
{ "type": "com_announce_clear" }                                             // COM only
{ "type": "agr_select",   "card": "AGR_STABILISE_SECTOR" }                   // AGR only — inspect, spends nothing
{ "type": "agr_activate", "card": "AGR_STABILISE_SECTOR", "target": { "sector": "POW" } }   // AGR ONLY
```

**COM writes the big screen; nobody else does.** `com_board_set` from any
other sector is refused with `com_edit_forbidden`. It changes displayed
values only — never a sector's inventory — and stamps the row with the
current round. **AGR plays one card a round.** `agr_activate` from another
sector is refused with `agr_only`; a card outside the dealt hand with
`agr_card_not_in_offer`; a second card with `agr_card_already_used`; a
missing or bad target with `agr_target_required` / `agr_invalid_target`.
A refusal never spends the round's choice. `target` is
`{ sector }` for sector cards and tied CRISIS RESPONSE, `{ resource }` for
RESERVE CACHE.

Nothing here carries a **free-text field**: the terms are agreed out loud, by
Liaisons, on paper. A **request** moves nothing and approves nothing; only the
supplier may answer it, and `request_fulfill` from anyone else is refused with
`not_supplier`. Fulfilling raises a transfer in `PENDING_TRN_APPROVAL`.

**Only TRN approves and only MED heals**, enforced in the router *and* the
reducer. `transfer_approve` from another sector is refused with
`approval_trn_only`, `heal_worker` with `heal_med_only`. An approval is
refused, in order, with `approval_trn_only`, `capacity { capacity, used,
basis }`, `chit_required` or `insufficient_stock_stamp { have, need }`; a heal
with `heal_med_only`, `med_capacity { capacity, used }` or
`worker_not_injured`. **A refusal spends no allowance and moves nothing.**
`heal_request` takes no target: the reducer uses the asking sector and always
writes MED.
Replies: `transfer_result { ok, reason?, transfer? }`. `submit_result` now
also carries `recovery` and `consumed` on success, `max_consecutive` on an
invalid code, and `insufficient_resources { short }` when the scenario
requires stock.

### 8.7 Control → server (new)

```json
{ "type": "set_phase", "phase": "ROUND_2" }   { "type": "next_phase" }
{ "type": "clock", "which": "round", "action": "start|resume|pause|end|add|set|reset", "seconds": 120 }
{ "type": "activate_round", "round": "R2", "restart": false }   // the round button: round + timer READY. Deals no faults (2026-10-04)
{ "type": "cycle", "action": "process" }   // the economy pass by hand; the old clock actions are refused
{ "type": "pause" }  { "type": "resume" }
{ "type": "fire_preset", "preset_id": "r2_wave_a" }
{ "type": "adjust_integrity", "sector": "POW", "delta": -10 }
{ "type": "injure_worker", "sector": "POW", "count": 1 }   { "type": "recover_worker", "sector": "POW", "count": 1 }
{ "type": "set_core_output", "value": 60 }   { "type": "adjust_core", "delta": -10 }
{ "type": "set_stability", "mode": "manual", "value": 55 }
{ "type": "set_intel", "key": "water_pressure", "value": "DEGRADING" }
{ "type": "set_config", "patch": { "council_clock_s": 180, "brownout_effects": { "production_multiplier": 0.4 } } }
{ "type": "set_sector_config", "sector": "AGR", "patch": { "production": { "water": 1 } } }
{ "type": "set_sound", "on": false }
{ "type": "alert", "title": "COUNCIL SUMMONED", "subtitle": "CHIEFS + LIAISONS REPORT IMMEDIATELY" }
{ "type": "dismiss_alert" }
{ "type": "activate_city_event", "event_id": "TUNNEL_NETWORK_DAMAGE" }   // CITY EVENTS (2026-10-06): one press, no confirmation → city_event_result { action: "activate" } (§8.12)
{ "type": "deactivate_city_event", "event_id": "TUNNEL_NETWORK_DAMAGE" }   // ends what still runs, never what already happened → city_event_result { action: "deactivate" } (§8.12)
{ "type": "false_alert_fire", "sector": "AGR", "template": "F-705", "severity": 2, "decay": 2.0, "override": false }   // FALSE TELEMETRY (2026-10-06) → false_alert_result (§8.13)
{ "type": "false_alert_cancel", "id": "F-0042" }   { "type": "false_alert_force_clear", "id": "F-0042" }
{ "type": "call_council" }   { "type": "end_council" }   // the discussion timer: one minute, then CLOSE
{ "type": "clock", "which": "council", "action": "pause" }   // pause | start | add (±seconds) | set | reset | end
{ "type": "rolling_blackout", "confirm": true }   { "type": "end_blackout" }
{ "type": "fire_event", "event_id": "tunnel_collapse", "target": "TRN" }
{ "type": "cancel_scheduled", "id": "S-0004" }
{ "type": "timeline_fire", "id": "R2-01" }  { "type": "timeline_skip", "id": "R2-01" }  { "type": "timeline_delay", "id": "R2-01", "seconds": 120 }
{ "type": "transfer_request", "from": "WTR", "to": "POW", "resource": "water", "amount": 2 }
{ "type": "transfer_create", "from": "WTR", "to": "POW", "resource": "water", "amount": 2 }
{ "type": "request_fulfill", "id": "R-0007" }   { "type": "request_decline", "id": "R-0007" }
{ "type": "transfer_chit", "id": "T-0008", "confirmed": true }
{ "type": "transfer_approve", "id": "T-0008", "force": true }   // lifts allowance and chit — never stock
{ "type": "transfer_decline", "id": "T-0008" }
{ "type": "heal_request", "sector": "AGR" }
{ "type": "heal_worker", "id": "H-0009", "force": true }   // logged as facilitator_force_heal
{ "type": "heal_decline", "id": "H-0009" }
{ "type": "reset_stamps", "which": "all" }   { "type": "reset_heals" }   { "type": "expire_transfers" }
{ "type": "com_board_set", "sector": "POW", "values": { "power": 5 } }   // logged as facilitator_com_override
{ "type": "com_announce", "headline": "…", "message": "…" }   { "type": "com_announce_clear" }
{ "type": "agr_reroll" }                                        // logged as agr_admin_reroll
{ "type": "agr_activate", "card": "AGR_POWER_SURGE", "target": null, "force": true }   // agr_admin_force_activate
{ "type": "agr_card_enabled", "card": "AGR_RELIEF_CREW", "enabled": false }
{ "type": "reset_run", "run_id": "…", "scenario_id": "haven9-demo", "confirm": true }
```

`set_mode: "COUNCIL"` still works and is equivalent to `call_council`.

**THE COUNCIL (2026-09-29, `undercity_simple_call_council_timer_spec` v1.0)** is
a discussion timer. `call_council` opens one sitting and starts
`council_clock` at `council_clock_s` (60): every frame carries
`council { active, status: idle | active | paused | expired, count,
round_number, expired }` and `council_clock { status: ready | running | paused
| expired, running, remaining_s, duration_s, target_end_at, started_at,
paused_at }` — the same shape as `round_clock`, so screens count from the
server's end time and a refresh or a reconnect shows the exact remaining time.
`clock { which: "council", action }` takes `pause`, `start` / `resume`, `add`
(±`seconds`, clamped at 00:00), `set`, `reset` (the full minute) and `end`.
At 00:00 the clock stops and `council_expired` is logged; the sitting stays
open until `end_council`, which puts the clock back to the full minute for
the next call. A `call_council` while one sits answers
`council_result { ok: false, reason: "council_already_active" }`. Nothing
here touches brownout, blackout or faults — brownout is the facilitator's own
`set_status`. Log: `council_called`, `council_expired`,
`council_ended { time_used_s }`, `clock { which: "council" }`.
Replies: `fire_result`, `event_result`, `order_result`, `timeline_result`,
`transfer_result`, `cycle_summary`.

### 8.8 HTTP (control token)

| Route | Purpose |
|---|---|
| `GET /api/content?session&token` | faults, specs, sectors, rounds, scenarios, public URLs |
| `GET /api/debrief?session&token` | `lib/analytics` output: per-round stats, `comparison` (R3 vs R7 — the last learning round against the final round), timeline |
| `GET /api/scenarios?…` · `GET /api/scenarios/:id` | list / raw document |
| `POST /api/scenarios` `{ name, id?, from_live: true }` | SAVE AS SCENARIO from the running configuration |
| `DELETE /api/scenarios/:id` | remove a saved copy (built-ins cannot be deleted) |

### 8.9 Sounds

The server queues stings on game events (`fault_alert critical resolved
council warning_30 brownout dark core_warning alert cycle chime`) and sends
`{ "type": "sting", "sound": "…" }` to the wall and sector screens when
`sound_enabled` is on. The client plays `/audio/<sound>.mp3` if that file
exists, else a synthesised placeholder.

### 8.10 Log additions

`phase`, `pause`, `fault_opened`, `deadline_expired {penalty}`, `fault_failed`,
`cycle_processed {summary}`, `upkeep_result { round, sector, upkeep_required, upkeep_status PAID|UNPAID, resources_deducted, health_before, health_penalty, health_after, t }` (2026-10-05: the whole bill or none of it — a sector that cannot pay in full keeps its stock and loses a flat 10 Sector Health, once per round; `upkeep_already_charged` when a pass for a charged round is refused), `upkeep_missed`, `worker_recovered`,
`request_created/fulfilled/declined/cancelled/expired`, `request_fulfil_refused`,
`transfer_created/chit/approved/declined/cancelled/expired/refused`,
`heal_requested/declined/refused/cancelled/expired`, `worker_healed`,
`trn_approval_counter_reset`, `med_healing_counter_reset`,
`facilitator_force_transfer`, `facilitator_force_heal`,
`com_row_updated`, `com_announcement_published/cleared`, `facilitator_com_override`,
`agr_random_offer_generated`, `agr_card_selected/activated/activation_refused`,
`agr_round_offer_archived`, `agr_admin_reroll`, `agr_admin_force_activate`, `agr_card_enabled`,
`council_called/ended/no_order`, `continuity_order`, `blackout_started/rotated/ended`,
`event_fired`, `effect_started/ended`, `scheduled`, `preset_fired`,
`city_event_activated { activation round event_id event_name event_type by effects_requested effects_applied affected_sectors health duration expiry repeat_policy }`,
`city_event_effect_expired`, `city_event_upkeep_effect_consumed` (2026-10-06),
`false_alert_fired/opened/repair_attempt/com_notified/correction_prepared/corrected/force_cleared/cancelled` (2026-10-06, each with `false_alert_id`),
`timeline_fired/skipped/delayed`, `transition_broadcast_held { id round kind text scenario_mode by }` (2026-10-06: an `alert` or `announce` beat at 00:00 is the round's own broadcast and is held MANUAL and READY the moment the round is armed — NEXT ROUND and START play nothing; a `timeline[]` item carries `transition: true`), `alert`, `config_patched`, `set_stability`,
`intel`, `sound`. Every line also carries `round` and `phase`.

### 8.7 One clock: the round's (2026-09-18)

The operating cycle is gone (2026-09-28): the round is the period. `round_clock`
is the only clock a table sees, and **upkeep falls due when the next round is
activated**: `activate_round` runs one economy pass for the outgoing round
(`cycle_processed {cycle, round, summary}`) — never for a round whose clock
was not started, never when going back — and then hands
every allowance back for the new round (approvals, heals, AGR's hand, the
"this round" effects; `trn_approval_counter_reset {by:"round"}`).
`period_number` is the round number and every stamp (`round` on COM's rows,
AGR's hand, a sector's output) carries the round id. The `cycle` object stays
in every frame for compatibility — `number` counts economy passes and nothing
counts down. Admin's PROCESS UPKEEP NOW (`cycle {action:"process"}`) still
forces a pass, without a refresh; the old start/pause/set/add actions are
refused.

Own sector adds `round_output` — `null` for a sector with no production
line, else `{ manual, used, base, amount, added, reduced, core_output,
available }` — and `upkeep_status` (`READY` | `SHORTFALL`) with
`upkeep_short {resource: n}`, both from the sector's real stock and never
from COM's board. The common frame adds `round_number`.

```json
{ "type": "generate_output" }    // POW / WTR only — their own output, once a round, into the real tray
```

Reply `output_result { ok, sector, round, added, moved }`; refusals
`already_generated`, `no_output` (no production line), `no_output_now` (a
supply delay, or core at 0), `sector_dark`, `frozen`, `not_your_sector`,
`output_automatic` (scenario switch `round_output_manual: false`). A second
press in the same round adds nothing; a refresh, a reconnect or a restart
keeps the stamp. Brownout halves it and core output scales POW's, exactly as
they shaped the old automatic production. COM's board never moves. The
facilitator may run it for a table with `generate_output {sector}`.

Sector screens no longer render the City Feed (COM alone keeps it — its
sensors are its product) or an Announcements panel; a facilitator notice
addressed to one table shows as a banner there, and city-wide announcements
are read on the wall.

### 8.8 The facilitator's command centre (Admin v16, 2026-09-18)

The control frame adds `needs_attention[]` — `{ priority, kind, text,
target { view, tab?, sector? }, sector? }`, derived only from state the
engine already keeps, in this order: a DARK sector, a CRITICAL sector, a
next-round upkeep shortfall, Transport's allowance exhausted with transfers
waiting, Medical's allowance exhausted with injured waiting, COM reports
OUTDATED / NOT UPDATED (from R1), then the existing warnings (no Continuity
Order, a rolling blackout, timeline cues READY, core ≤ 60). Each control
sector adds `upkeep_status`, `upkeep_short` and `round_output` (§8.7).

```json
{ "type": "admin_override", "action": "adjust_integrity",
  "payload": { "sector": "POW", "delta": -10 }, "reason": "binder misprint, compensating" }
{ "type": "admin_override", "action": "reset_run", "confirm_text": "RESET",
  "payload": { "run_id": "2026-09-18-c2", "scenario_id": "haven9-standard" }, "reason": "second cohort" }
```

An ADMIN OVERRIDE is the facilitator's hand on authoritative state made
deliberate. `action` is one of the existing facilitator intents listed in
`lib/override.js` (health, inventory, workers, status, faults, core,
allowances, transfers, healing, AGR, COM's board, config, the run); the
inner intent runs through the same handler with the same rules. The wrapper
requires a `reason` (≤ 140 chars; `reason_required`), refuses an unknown
action (`unknown_action`), and for `reset_run` requires
`confirm_text: "RESET"` (`typed_confirmation_required`). It reads the
target before and after, replies `override_result { ok, action, target,
before, after, reason }`, writes one `admin_override` log event
`{ actor: "facilitator", action, target, reason, payload, before, after }`
with the run's round/phase context and timestamp, and puts one
admin-scoped ticker line (`kind: "override"`) on the facilitator's feed
— never on a table or the wall. The debrief counts overrides per round and
lists them on its timeline. Routine scenario events (a fault, an injury, a
brownout, an announcement) are not overrides and stay as they were.

### 8.9 Binder materials and the fixed fault rewards (v17 → rewards v2, 2026-09-29)

A repair is crew + materials + the code, committed at once. `submit_code`
runs: fault active → sector not DARK → console not locked → crew valid and
at least the binder's minimum → every binder material in the sector's REAL
tray → the code → one commit that re-checks crew and tray, deducts every
material together (all or nothing), marks the fault resolved exactly once,
ends any stabilisation on it, pays `resolve_recovery` (0 by default since
rewards v2), then pays the reward the card already showed. Refusals consume
nothing: `invalid_workers`, `insufficient_crew`, `insufficient_resources`
(no numbers to the table — the binder has them; the log gets `short` and
`required`), `invalid_code` (the only one that counts as a wrong-code
attempt and towards the 20 s lock), `no_procedure` (a ghost),
`unknown_fault` (also a second submit racing a commit — the console says
FAULT NO LONGER ACTIVE). Switches: `resolve_requires_resources` (on in every
built-in scenario) checks the tray; `deduct_resources_on_resolve` takes it;
with `auto_economy` off the trays are paper and both are moot.

Own faults carry `materials_ready` (a boolean from the real tray — never
the recipe; one part fewer when the EMERGENCY REPAIR KIT is armed),
`wrong_code_attempts`, `armed[]` (`reserve_crew`, `repair_kit`),
`second_chance_available`, `stabilised`, and only under `training_mode`
`requirements { crew, materials }`.

**FAULT REWARDS v2 (`undercity_varied_fault_rewards_spec` 2.0).** Every
fault has ONE fixed reward in `lib/fault-rewards.json` (a scenario's
`fault_reward_overrides[code]` may replace it with the same shape), in one
of three families: `RESOURCE { resource, amount }` — one unit into the
resolving sector's real tray, stock like any other; `INTEGRITY { amount: 5 }`
— capped at `reward_health_cap` (100), never reviving DARK; `OPPORTUNITY
{ token }` — one stored single-use token: `RESERVE_CREW`, `SECOND_CHANCE`,
`EMERGENCY_REPAIR_KIT`, `STABILISER`. Nothing is rolled, nothing is chosen,
nothing is budgeted. Since 2026-10-05 the table is balanced sector by sector
(`docs/fault-reward-balance.md`): every sector's ten faults pay 3 Parts, 1 Med,
1 Power, 3 INTEGRITY and 2 tokens, and its six scripted faults 2 Parts, 1 Med,
2 INTEGRITY and 1 token. The instance carries `reward { type, resource, amount,
token, text, display_label: "REPAIR REWARD: +1 PARTS", fixed: true }` from the
moment it fires; the screen's `reward` view carries `text`, `display`,
`banner`, `claimed` and `result_text`.

**Application.** Exactly once, key `faultReward:{run_id}:{instance}`, only
by the authoritative completion after the materials are gone; the
facilitator's `clear_fault` pays nothing unless `with_reward: true`, which
is logged as an override. A refresh, a reconnect, a re-render or a replayed
submit pays nothing again (`fault_reward_duplicate_blocked`). The resolve
result carries `reward { applied, type, text, result_text, banner }`; the
banner reads FAULT RESOLVED — REWARD: +1 PARTS.

**The tokens.** A sector's store is `opportunities { tokens[], counts,
used[] }` on its frame (and on the control frame's sector). A table spends
one with `{ "type": "opportunity_use", "token": "RESERVE_CREW", "fault_code":
"F-209" }` → `opportunity_result { ok, token, fault, effect | reason }`:
RESERVE CREW and the REPAIR KIT are armed on one unresolved fault of its own
(`effect: "armed"`) and spent the moment its next attempt begins — the crew
check counts +1 toward the minimum, the recipe needs one part fewer, never
below zero (`no_parts_to_reduce`); SECOND CHANCE forgives the latest rejected
code on that fault (`nothing_to_forgive` when none): the counter steps back
one, a lock that rejection caused lifts, the code is still wrong; the
STABILISER blocks that fault's decay for 60 s (a `fault_stabilised` effect,
`already_stabilised` / `no_decay`). Refusals: `no_token`, `fault_required`,
`already_armed`. Tokens are not stock, not tradeable, not permanent.

**The facilitator** sees every award and token on the console (paid rewards
on the fault rows, TACTICAL OPPORTUNITIES in the sector drawer) and corrects
by hand through `admin_override`: `grant_opportunity { sector, token }`,
`revoke_opportunity { sector, token }`, `opportunity_use { sector, token,
fault_code }` — each with a reason, before/after and an audit event.

Log events: `fault_reward_assigned` (run_id, instance, fault, sector,
reward_type, reward_value, label, assignment_round), `reward_awarded`
(run_id, round, fault, instance, sector, reward_type, reward_value,
reward_awarded_at, result, result_text, via, by, key, facilitator_override),
`fault_reward_duplicate_blocked`, `fault_reward_force_resolve_skipped`,
`fault_reward_admin_override`, `opportunity_granted`,
`opportunity_granted_by_facilitator`, `opportunity_used` (sector, token, id,
fault, effect, opportunity_token_used_at, by), `opportunity_applied`,
`opportunity_revoked`, `repair_completed` (instance, fault, sector,
resolved_round, crew_assigned, crew_bonus, materials_consumed,
material_units, resolution_success, armed_spent, reward_type, reward_text,
reward_result). The debrief (`lib/analytics.js`) folds them into
`rewards { awarded, by_type, resources, integrity_points, tokens_granted,
tokens_used }` and the timeline.

### 8.10 Admin resource and timer controls (v18, 2026-09-18)

Two more hands on authoritative state, both through the `admin_override`
wrapper (reason required, before/after recorded, one `admin_override` event)
and both facilitator-only — a sector or wall socket that sends them is
ignored, and an override that names another `run_id` is refused
`stale_run`.

```json
{ "type": "admin_override", "action": "resource_override", "payload": { "sector": "POW", "values": { "power": 4, "parts": 3 } }, "reason": "playtest correction" }
{ "type": "admin_override", "action": "timer_adjust", "payload": { "delta_s": -60 }, "reason": "running long" }
{ "type": "admin_override", "action": "timer_set",    "payload": { "seconds": 522 }, "reason": "restart after the break" }
{ "type": "admin_override", "action": "timer_reset",  "payload": {}, "reason": "fresh round" }
```

**RESOURCE CONTROL** (OPEN SECTOR → ADMIN ACTIONS) edits a draft on the
console; APPLY sends every changed resource as exact values in one message.
The wrapper refuses `values_required`, `unknown_resource`, `invalid_value`
(a fraction, a string, NaN — nothing is coerced) and `negative_value`
before anything moves; `overrideInventory` then sets the sector's REAL tray
in one pass and writes `admin_resource_override { sector, before, after,
delta, reason, by, round, phase, run_id }`. It creates no request or
transfer, spends no Transport allowance, stamps no chit, leaves COM's board
as reported, and never undoes upkeep or repair costs already paid. The
reply is `override_result { ok, target, before, after, delta }`.

**THE ROUND TIMER** (2026-09-28, `undercity_round_timer_spec` v1.0; TIMER ▾
in the top bar) is one countdown per round, and the only clock every screen
shows: `round_clock { status, running, remaining_s, duration_s,
target_end_at, started_at, paused_at }` with `status` one of `ready |
running | paused | expired` (the spec's camelCase names map 1:1). Every
round change — NEXT ROUND, PREV ROUND, `set_phase`, `set_round` — loads the
new round's configured length in `ready` and never carries time over; the
admin presses START. `clock start` (= resume) arms `target_end_at` from the
remaining time and is a no-op while the timer already runs, so a second
START is never a second countdown; `pause` holds the exact remaining time;
`add` / `set` (also `timer_adjust` / `timer_set` overrides) move it, floored
at 00:00, rearming the end time at once while it runs; `reset` (`timer_reset`)
loads the round's full length again, `ready`; `end` (STOP CLOCK) stops it at
00:00. The server recomputes `remaining_s` from `target_end_at` on every
tick, marks the timer `expired` at 00:00 (`round_timer_expired`, a ticker
line and an `alert` sting) and moves nothing else. Every frame carries
`server_now_ms`; a client measures the seconds left from `target_end_at`
against that offset, so a refresh or a reconnect resumes at the accurate
time and no screen drifts from another. Session PAUSE holds the time (the
end time is cleared, the status stays `running`), the time may be edited
while paused, and RESUME arms a fresh end time from the remaining time.
Participant screens read the timer and cannot touch it. Every hand on it
writes `admin_timer_adjust { before_remaining_ms, after_remaining_ms,
delta_ms, reason }`, `admin_timer_reset { before_remaining_ms,
default_remaining_ms, reason }` or `admin_timer_pause_resume { action,
remaining_ms }` (also on session pause and resume), on top of the `clock`
event.

**ROUND ACTIVATION** (2026-09-28; faults made manual 2026-10-04). Every
round button on the console — R0 to R7, NEXT ROUND, PREV ROUND — sends
`activate_round { round, restart? }`, and the server does two things as one
action: the round changes and its timer loads at full length in `ready`
(the outgoing round's upkeep is charged if its clock was started). **It
deals no faults.** Until 2026-10-04 it also dealt every fault the content
assigned to the round; that is gone. Every fault now reaches a table by the
facilitator's own hand — `fire_fault` from the library, or a timeline item
the facilitator presses — and nothing else: a timeline fault beat marked
`AUTO` becomes `READY` and waits like a MANUAL one, a preset fires only its
immediate items and logs its delayed ones as `fault_auto_trigger_dropped`,
and a fault reaching the scheduled queue is dropped and logged the same way.
The `round` on a fault in the content is the library's grouping — the
facilitator's guide to which faults belong where — not a trigger. The run's
first round is stamped activated when the run begins, with an empty board.
Activating the round the city is already in is refused with
`round_already_active` unless `restart: true`, which reloads the timer and
puts any of this round's faults the facilitator has already fired back to
active in place (`fault_reset`, `restarts` counted) — no new records.
Earlier rounds' faults are never touched. A plain `set_phase` / `next_phase`
/ `set_round` still arms the script and the timer. The reply is
`round_activated { round, restart, reset, at, charged, timer }`; the log
gets `round_activated { …, faults_dealt: 0 }`.

### 8.11 One door: request-driven transfers (v20, 2026-09-20)

A table has one way to start a movement: **ask**. The participant
`transfer_create` intent is refused with `direct_transfer_removed` and the
attempt is logged (`participant_transfer_refused`); the scenario key
`allow_direct_participant_transfer` (false in every built-in scenario) puts
the old door back for a legacy session. Nothing underneath changed: the
transfer record, `PENDING_TRN_APPROVAL`, the chit, Transport's approval, the
atomic movement, the audit trail and every facilitator path — including the
`transfer_create` control intent and the `transfer_create` admin override —
are exactly as they were.

The flow is REQUEST → SUPPLIER DECISION → LINKED TRANSFER → TRN APPROVAL →
DELIVERY. `request_fulfill` (supplier only) validates the real tray and
raises exactly one linked transfer; a second, third or retried accept
returns the transfer already made (`{ ok: true, duplicate: true }`) and
never raises another. Acceptance moves no stock and spends no allowance.
Transport alone finishes it, re-reading supplier stock at approval because
acceptance reserved nothing: a supplier who has since spent it is refused
`insufficient_stock_stamp`, the console says SUPPLIER STOCK CHANGED —
REQUEST CANNOT BE DELIVERED, and neither stock nor allowance moves.

**One journey, two records.** `movement` in the sector frame no longer
carries a request card and a transfer card for the same goods. Each request
the sector is party to becomes one journey card that keeps the REQUEST's id
for the whole trip:

```json
{ "kind": "journey", "id": "R-0014", "request_id": "R-0014", "transfer_id": "T-0021",
  "stage": "TRANSFER", "status": "WAITING_FOR_TRN", "label": "WAITING FOR TRN",
  "from": "WTR", "to": "POW", "resource": "water", "amount": 2,
  "direction": "OUTGOING", "active": true, "action_required": false,
  "can_accept": false, "can_withdraw": false }
```

`stage` is REQUEST, TRANSFER or CLOSED; `status` is WAITING_FOR_SUPPLIER,
WAITING_FOR_TRN, APPROVED, DELIVERED, DECLINED, TRN_DECLINED, CANCELLED or
EXPIRED, and `label` is that in the room's words. `direction` is the
STOCK's for the whole journey — OUTGOING for the supplier from the moment
the ask lands — and `action_required` is what marks a card the table must
answer. ACTIVE holds WAITING FOR SUPPLIER and WAITING FOR TRN, oldest
first; everything else is one HISTORY row per journey, newest first,
bounded at twenty. A transfer with no request behind it (a facilitator's,
or one raised before v20) keeps its own card with `kind: "transfer"` and
`legacy: true` so it can still be finished. Transport's queue items gain
`journey_id` — the request's reference, the one both tables are holding.

The console panel is titled RESOURCE REQUESTS and has one form (REQUEST
FROM / RESOURCE / QTY / SEND REQUEST); the supplier's card carries ACCEPT
REQUEST and DECLINE, the asking table's WITHDRAW. Workers are still asked
for through the same form, so a loan now travels the request path too.
There is no OFFER RESOURCE: a table that wants to help asks the other
table to request it.

### 8.12 City Events (CITY_EVENTS_V1, 2026-10-06)

Nine facilitator-triggered, city-wide events — five GOOD, four BAD — defined once
in `lib/city-events.json` and applied by `lib/city-events.js`. They are not
faults: no procedure, no code, nothing on ACTIVE FAULTS, nothing for a table to
acknowledge. The control panel's EVENTS › CITY EVENTS tab shows each card
(name, GOOD/BAD, situation, the effect line derived from its effects, duration)
with one ACTIVATE button and no confirmation step — DEACTIVATE while it is
active, with a GREEN or RED ACTIVE indicator — and an ACTIVE CITY EVENTS panel
(name, GOOD or BAD, round and time activated, what still runs, DEACTIVATE).

`activate_city_event { event_id }` → `city_event_result { ok, action: "activate", activation,
event_id, name, event_type, round, applied[], health{}, affected[], active: true, overlay, label }` or `{ ok: false,
reason }` with `unknown_city_event`, `run_ended`, `event_already_active` (the
event is still active), `city_event_used_this_round`
(repeat_policy ONCE_PER_ROUND) or `city_event_pending` (BLOCK_WHILE_PENDING,
while an upkeep modifier it created is still pending). The server validates
every effect before applying any, then applies all of them through the engine's
existing helpers: Health through `setIntegrity` (clamped 0–100, DARK at 0 as
ever; a gain skips DARK sectors — Emergency Restart is the only way back),
injuries through `injure()` (MED heals them through its normal queue),
temporary Workers through the `extra_workers` effect, Transport capacity
through `trn_capacity`, Medical capacity through `med_capacity`, and upkeep
modifiers through the `upkeep_extra` obligation `upkeepFor` adds (never below
zero) and the economy pass consumes. Round effects end with the round; upkeep
modifiers end when an upkeep is actually processed. Every effect carries
`source: "city_event"`, `event_id`, `activation` and a `player_label` the
sector console prints on its effect chip.

**ACTIVE and INACTIVE (later on 2026-10-06).** An activation is ACTIVE until
`deactivate_city_event { event_id }` → `city_event_result { ok, action:
"deactivate", activation, event_id, name, event_type, round, effects_removed[],
pending_effects_cancelled[], effects_not_reversed[], active: false }` (refused
with `event_not_active` or `unknown_city_event`), or until it expires by
itself: a THIS_ROUND event with the round, a NEXT_UPKEEP event with the upkeep
that consumes it, a MIXED event when its last lasting component ends, an
IMMEDIATE event with the round. DEACTIVATE ends only what is still in force —
the round modifiers still live (removed, `city_event_effect_cancelled`) and
the upkeep modifiers not yet consumed (cancelled) — and never what already
happened: Health taken or given, Workers injured, transfers approved and
heals performed stay. `state.city_events.active[]` keeps the live
activations in activation order — `{ activation, event_id, event_name,
event_type, duration, activated_at, activated_round, activated_by, effects:
{ id: { kind, target, status: ACTIVE | CONSUMED | EXPIRED | CANCELLED } },
immediate[] }` — and the control frame's `city_events` carries each card's
`active`, `activation`, `activated_round`, `activated_at`, `activated_by`,
`remaining` and the panel's `active_events[]`. Logs: `city_event_deactivated
{ event_id event_name event_type round t by effects_removed
pending_effects_cancelled effects_not_reversed }`, `city_event_expired { reason:
round_change | effects_expired | upkeep_consumed }`.

**The overlay.** Every frame — the six consoles and the wall — carries
`city_event { active[], count, current }`: the active events in activation
order (`activation, name, type, label, colour, effect_summary, line,
activated_at, round_number`; never an event id) and the newest as `current`
with `age_s`, `full_s: 4` and `full_screen`. A GOOD event is GREEN with the
words POSITIVE CITY EVENT, a BAD one RED with CITY EMERGENCY — never colour
alone. On activation a screen washes for four seconds (name and effect), then
keeps a thin edge glow and a banner (consoles) or the map-frame glow and a
strip chip (wall) while the event lasts; deactivation removes them at once and
a fallback to an older active event never replays the wash. Priority, highest
first: SECTOR OFFLINE, the CRITICAL wash, SIMULATION PAUSED, the facilitator's
alert, then the city event, then the sector's own theme — a console withholds
the colour entirely while any of the first four shows, and the wall's glow
sits on the map frame alone, never on the sector cards. The facilitator's red
City Alert is not raised for a city event; the feed line and a sound (chime
for GOOD, alert for BAD) are. Everything survives save/restore inside
`state` — an older snapshot's active list is rebuilt from its live effects,
nothing immediate is replayed — and RESET clears it with the run.

### 8.13 False telemetry (FALSE_TELEMETRY_V1, 2026-10-06; one-round lifetime)

A phantom alert the facilitator fires at a sector. It looks like a fault to
the room and is not one: it lives in `state.false_alerts` (lib/false-telemetry.js,
templates in lib/false-telemetry.json, codes F-701 to F-706), never in a
sector's `faults`, so nothing decays, nothing is consumed, nothing can be
repaired, nothing is paid and nothing is ever "resolved". The target's frame
carries it inside `sectors[own].faults` in exactly a real fault's shape
(displayed severity and decay, a REPAIR REWARD line, no extra field); COM's
live feed and the wall's count include it; the room hears the usual feed line
and sting. A code typed at it gets the existing `no_procedure` reply with
`attempts: 0` — no attempt counted, no lockout, no crew or materials read.

Only COM is told. While COM's telemetry is up, COM's frame carries
`intel.anomalies[]` — `{ id, title: "TELEMETRY ANOMALY", affected_sector,
fault_code, fault_name, verification_result: "FALSE POSITIVE CONFIRMED",
detected_at, instruction, publication_status: UNPUBLISHED | CORRECTION PREPARED |
CITY NOTIFIED, prepared, expires: "ROUND_END" }` — and nothing while COM is
BROWNOUT-blind or DARK (the card appears the moment telemetry returns).
`false_alert_prepare { id }` notes the moment and returns the default headline
and message; COM edits them in the existing broadcast editor and publishes with
`com_announce { headline, message, correction_for: id }`. Publishing is
communication only: the wall carries the words (`broadcast.announcement` keeps
`correction_for` as metadata), every console gets the existing CITY ANNOUNCEMENT
UPDATED nudge, the target's console shows the sector notice "COM has issued a
telemetry correction. No repair action is required. Alert remains logged until
the end of the round.", the alert becomes ACTIVE_CITY_NOTIFIED — and it stays in
the target's ACTIVE FAULTS. Nothing withdraws it before the round ends; a normal
broadcast changes nothing about it.

A phantom lives for one round. At the existing round transition (the
`cycleRefresh` beat where every "this round" effect ends) every live alert fired
in the round that just ended becomes EXPIRED_AT_ROUND_END, leaves the target's
list and COM's file, and the broadcast that answered it — identified by
`correction_for`, never by its words — is cleared from the wall; an unrelated
broadcast stays, and real faults are untouched. A restart of the same round is
not an end. No clock of the alert's own exists.

Control: `false_alert_fire { sector, template, severity, decay, override }` →
`false_alert_result` (`com_telemetry_unavailable` with a `warn` line while COM
is blind, unless `override`); recovery only: `false_alert_cancel { id }` (quiet)
and `false_alert_force_clear { id }` (with a withdrawal notice), both also
clearing the alert's broadcast if it is on the wall. The control frame carries
`false_telemetry { templates[], com_blind, com_status, alerts[] }`, each alert
with `status` (ACTIVE_UNVERIFIED → ACTIVE_COM_VERIFIED → ACTIVE_CITY_NOTIFIED →
EXPIRED_AT_ROUND_END | ADMIN_CANCELLED | ADMIN_FORCE_CLEARED), `status_word`
("ACTIVE - WAITING FOR COM", "ACTIVE - COM VERIFIED", "ACTIVE - CITY NOTIFIED",
"EXPIRED", …), `expires: "ROUND_END"` while live, timestamps, `elapsed_s`,
`target_opened`, `target_attempted`, `com_notified`, `com_published`,
`com_published_before_expiry` (YES | NO once ended) and `related_requests`.
Alerts survive save/restore inside `state`; RESET removes them with the run. Log:
`false_alert_fired/opened/repair_attempt/com_notified/correction_prepared/
correction_published/expired/broadcast_cleared/force_cleared/cancelled`; the
analytics timeline carries them as kind `telemetry`, never as faults, with
`time_until_com_broadcast_s`, `round_end_time` and the metric
`com_communicated_before_expiry`.

---

## Refusals added by the 2026-10-13 audit

Every one is an `error` frame (`{ "type": "error", "reason": … }`) or a
result with `ok: false`, and none changes state.

| reason | when |
|---|---|
| `run_ended` | any participant intent except `fault_open` / `agr_acknowledge_notice`, `call_council`, the round clock, `fire_fault`, `false_alert_fire`, AGR decisions — after END SIMULATION. `activate_round` to any round but the one the city ended in. |
| `already_identified` | a second `hello` on a socket that already said who it is |
| `unknown_sector` | a control intent naming a sector that is not one of the six (including `__proto__`, `constructor`) |
| `invalid_time` | `clock` add / set with a value that is not a finite number of seconds |
| `invalid_value` / `invalid_status` | a facilitator correction with a non-number, or a status other than ACTIVE / BROWNOUT / DARK (CRITICAL is derived, never set) |
| `no_worker_to_injure` / `no_injured_worker` | `injure_worker` / `recover_worker` that would move nobody |
| `unknown_phase` / `unknown_round` / `no_next_phase` | `set_phase`, `set_round`, `next_phase` with nothing to go to |
| `use_end_simulation` | `set_mode ENDED` — the end is `end_simulation` |
| `wrong_sector_for_fault` | `fire_fault` onto a sector whose binder does not hold the card |
| `cannot_request_from_self` / `not_party` | a sector's `transfer_request` must be for itself, from another table |
| `duplicate_request` / `too_many_open_requests` | the same open ask twice; twenty open asks from one table |
| `regular_approvals_left` / `trn_health_too_low` | TRN's emergency valve while a regular approval is left, or when it would take Transport dark |
| `sector_dark` | a dark AGR choosing or playing a card; a dark TRN answering a freight-slot proposal |
| `agr_decision_pending` | `agr_reroll` while a freight-slot proposal is open |
| `com_not_notified` / `com_unavailable` | a COM correction for an alert COM was never told of, or while COM is dark or blind |

`admin_override` now answers `ok: false` with the inner intent's reason when
that intent was refused, and writes no `admin_override` record for it.
