'use strict';
/**
 * HAVEN-9 server.
 *
 * Runs in two modes from one codebase:
 *
 *   hosted  many concurrent sessions, facilitator accounts, a sessions panel.
 *           Sessions and teams live in SQLite; each run keeps its own
 *           in-memory game, runlog.jsonl and snapshot.
 *
 *   lan     the single-run behaviour for the offline travel router.
 *           One implicit session, no accounts, bare URLs. The spec calls
 *           venue WiFi the #1 failure mode for this class of product (§5.1),
 *           so this path stays first-class.
 *
 * The three screens (LAN mode):
 *   /wall           projector — the city
 *   /sector/POW …   one laptop per sector
 *   /admin          the facilitator's game master console (also /control)
 *
 * Set MODE=lan (or omit DATA_DIR) for the router. Everything else is shared.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { WebSocketServer } = require('ws');

const { validateContent } = require('./lib/validate');
const { loadContent } = require('./lib/content');
const REWARDS = require('./lib/fault-rewards.json');   // the facilitator's library preview names each fault's reward
const { RunLog } = require('./lib/log');
const { submitCode } = require('./lib/resolve');
const { filterState } = require('./lib/visibility');
const { Store, dbFile } = require('./lib/db');
const { makeAuth, hashPassword, verifyPassword } = require('./lib/auth');
const { SessionRegistry } = require('./lib/sessions');
const { ScenarioLibrary } = require('./lib/config');
const { analyse } = require('./lib/analytics');
const override = require('./lib/override');
const { Kit } = require('./lib/kit');
const { inspectStorage, reportStorage } = require('./lib/storage');
const { zip } = require('./lib/zip');
const mapRegions = require('./lib/map-regions');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MODE = (process.env.MODE || (process.env.DATA_DIR ? 'hosted' : 'lan')).toLowerCase();
const LAN_TOKEN = process.env.FACILITATOR_TOKEN || 'haven9';
const LAN_CODE = 'LOCAL';
// LAN mode keeps the original overridable log paths: a facilitator can point
// these at a USB stick and carry the debrief data out of the room on it.
const RUNLOG_PATH = process.env.RUNLOG_PATH || null;
const SNAPSHOT_PATH = process.env.SNAPSHOT_PATH || null;
const HEARTBEAT_MS = 20000;
const SECURE_COOKIES = process.env.SECURE_COOKIES === '1' || process.env.NODE_ENV === 'production';

// -- content ------------------------------------------------------------------

const CONTENT_DIR = path.join(__dirname, 'content');
const loadJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// The workbook's faults plus the generated reference-chain twelve. See
// lib/content.js for why the merge lives there and not in either generator.
const content = loadContent(CONTENT_DIR);
const rounds = loadJson(path.join(__dirname, 'lib', 'rounds.json'));
const SECTOR_CODES = Object.keys(content.sectors.sectors);

const { errors, warnings } = validateContent(content);
if (warnings.length) {
  console.warn('\n⚠  CONTENT WARNINGS — see CONTENT-ISSUES.md');
  for (const w of warnings) console.warn('   ⚠', w);
  console.warn('');
}
if (errors.length) {
  console.error('\n✗ CONTENT VALIDATION FAILED — refusing to boot:\n');
  for (const e of errors) console.error('   ✗', e);
  console.error('\nFix the crossref matrix and re-run tools/export_faults.py.\n');
  process.exit(1);
}
console.log(
  `✓ content OK — ${content.faults.faults.length} faults, ` +
  `${content.specs.specs.length} specs, ${SECTOR_CODES.length} sectors`
);

// -- storage ------------------------------------------------------------------

fs.mkdirSync(DATA_DIR, { recursive: true });

// Before anything is written: will any of it still be here after a restart?
const storage = inspectStorage(DATA_DIR);

const store = new Store(dbFile(DATA_DIR));
const auth = makeAuth(store, { secure: SECURE_COOKIES });
const scenarios = new ScenarioLibrary({ store, rounds, content });
const registry = new SessionRegistry({ store, content, rounds, dataDir: DATA_DIR, scenarios });
console.log(`✓ scenarios — ${scenarios.list().map((s) => s.id).join(', ')}`);

// The printable kit is generated at image-build time from the same commit that
// produced content/*.json, so it is read-only here and always matches.
const kit = new Kit({
  kitDir: process.env.KIT_DIR || path.join(__dirname, 'kit'),
  contentDir: CONTENT_DIR,
});

/**
 * Seed the master admin from the environment.
 *
 * Accounts live in SQLite on the persistent disk and survive redeploys — a
 * deploy replaces the image, not the disk. This exists so the FIRST deploy
 * needs no shell access: if ADMIN_EMAIL names an account that does not exist
 * yet, it is created. An existing account is never touched.
 */
function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim();
  if (!email) {
    if (store.countFacilitators() === 0) {
      console.log('  ADMIN_EMAIL is not set — no account will be seeded.');
    }
    return;
  }

  const existing = store.facilitatorByEmail(email);
  if (existing) {
    if (!existing.is_admin) {
      store.setAdmin(existing.id, true);
      console.log(`✓ ${existing.email} promoted to admin`);
    }
    return;
  }

  const name = (process.env.ADMIN_NAME || '').trim() || email.split('@')[0];
  const supplied = process.env.ADMIN_PASSWORD;
  const password = supplied || require('crypto').randomBytes(12).toString('base64url');

  const user = store.createFacilitator({
    email, name, passwordHash: hashPassword(password), isAdmin: true,
  });
  console.log(`\n✓ created master admin ${user.email} (${user.name})`);
  if (!supplied) {
    console.log(`  temporary password: ${password}`);
    console.log('  Shown once. Sign in and change it, or set ADMIN_PASSWORD.\n');
  }
}

if (MODE === 'hosted') seedAdmin();

/**
 * LAN mode keeps working without an admin ever logging in: a system
 * facilitator and one standing session are created on first boot.
 */
let lanEntry = null;
if (MODE === 'lan') {
  let sys = store.facilitatorByEmail('local@haven-9');
  // Before the rename to HAVEN-9 (2026-12-09) this account was local@undercity,
  // and the sessions dashboard showed that address. Rename it in place: the
  // same account, so every session it owns stays its own.
  const legacy = sys ? null : store.facilitatorByEmail('local@undercity');
  if (legacy) {
    store.db.prepare('UPDATE facilitators SET email = ? WHERE id = ?').run('local@haven-9', legacy.id);
    sys = store.facilitatorById(legacy.id);
  }
  if (!sys) {
    sys = store.createFacilitator({
      email: 'local@haven-9', name: 'Local facilitator',
      passwordHash: hashPassword(require('crypto').randomBytes(32).toString('hex')),
      isAdmin: true,
    });
  }
  let row = store.sessionByCode(LAN_CODE);
  if (!row) {
    row = store.createSession({
      name: 'Local run', clientName: null, facilitatorId: sys.id,
      sectors: Object.fromEntries(SECTOR_CODES.map((s) => [s, content.sectors.sectors[s].name])),
    });
    store.db.prepare('UPDATE sessions SET code = ?, control_token = ? WHERE id = ?')
      .run(LAN_CODE, LAN_TOKEN, row.id);
    store.setSessionStatus(row.id, 'LIVE');
  } else if (row.control_token !== LAN_TOKEN) {
    store.db.prepare('UPDATE sessions SET control_token = ? WHERE id = ?').run(LAN_TOKEN, row.id);
  }
  if (RUNLOG_PATH && SNAPSHOT_PATH) {
    registry.overridePaths(LAN_CODE, { runlog: RUNLOG_PATH, snapshot: SNAPSHOT_PATH });
  }
  lanEntry = registry.get(LAN_CODE);
}

// -- http ---------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: false }));

const staticOpts = { redirect: false };
app.use('/shared', express.static(path.join(__dirname, 'public', 'shared'), staticOpts));
// Optional replaceable audio: drop fault_alert.mp3 etc. into public/audio.
app.use('/audio', express.static(path.join(__dirname, 'public', 'audio'), staticOpts));
for (const view of ['sector', 'bigscreen', 'wall', 'control', 'admin', 'calibrate']) {
  app.use(`/assets/${view}`, express.static(path.join(__dirname, 'public', view), staticOpts));
}
// The Big Screen's map media settings. ONE file by name, never the config
// directory: the scenarios in there carry balance and fault overrides that a
// participant screen has no business reading.
app.get('/config/big-screen-map.json', (_req, res) => {
  res.sendFile(path.join(__dirname, 'config', 'big-screen-map.json'));
});

// The calibrated sector regions (2026-09-21). Readable by any screen that
// draws the map — they are coordinates, not answers — and writable only
// through the control-token gate below.
app.get('/config/haven9-map-regions.json', (_req, res) => {
  res.set('Cache-Control', 'no-cache').json(mapRegions.load());
});

const view = (name) => path.join(__dirname, 'public', name, 'index.html');

// -- session-scoped views -----------------------------------------------------

function requireSession(req, res, next) {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).send('Unknown session code');
  if (row.status === 'ENDED') return res.status(410).send('This session has ended');
  req.sessionRow = row;
  next();
}

app.get('/s/:code/wall', requireSession, (_req, res) => res.sendFile(view('wall')));
app.get('/s/:code/bigscreen', requireSession, (_req, res) => res.sendFile(view('bigscreen')));
app.get('/s/:code/control', requireSession, (_req, res) => res.sendFile(view('control')));
app.get('/s/:code/calibrate', requireSession, (_req, res) => res.sendFile(view('calibrate')));

/**
 * THE MAP CALIBRATION TOOL, on every deployment rather than LAN alone.
 *
 * The regions it writes are a property of the map MEDIA, not of a cohort:
 * one clip, one set of coordinates, shared by every session on the box. So
 * the page is served here, outside the LAN block, and a hosted facilitator
 * names their session in the query string (?session=CODE&token=...) exactly
 * as the console's own API calls do. The page is inert without that token and
 * every save is gated on it.
 */
app.get('/calibrate', (_req, res) => res.sendFile(view('calibrate')));
app.get('/s/:code/sector/:sector', requireSession, (req, res) => {
  if (!content.sectors.sectors[String(req.params.sector).toUpperCase()]) {
    return res.status(404).send('Unknown sector');
  }
  res.sendFile(view('sector'));
});

/** A team's join link: short, printable, resolves to their own dashboard. */
app.get('/j/:joinCode', (req, res) => {
  const team = store.teamByJoinCode(req.params.joinCode);
  if (!team) return res.status(404).send('Unknown join code');
  const row = store.sessionById(team.session_id);
  if (!row || row.status === 'ENDED') return res.status(410).send('This session has ended');
  res.redirect(`/s/${row.code}/sector/${team.sector}`);
});

// -- LAN-mode routes (the travel router path) ---------------------------------

if (MODE === 'lan') {
  app.get('/sector/:code', (req, res) => {
    if (!content.sectors.sectors[String(req.params.code).toUpperCase()]) {
      return res.status(404).send('Unknown sector');
    }
    res.sendFile(view('sector'));
  });
  app.get('/wall', (_req, res) => res.sendFile(view('wall')));
  app.get('/bigscreen', (_req, res) => res.sendFile(view('bigscreen')));
  app.get('/control', (_req, res) => res.sendFile(view('control')));
  // In LAN mode /admin IS the game master console. The page asks for the
  // facilitator token if the URL does not carry one.
  app.get('/admin', (_req, res) => res.sendFile(view('control')));
}

// -- admin (hosted sessions panel) -------------------------------------------

app.get('/admin/login', (_req, res) => res.sendFile(view('admin')));
app.get('/admin', auth.requireAuth, (_req, res) => res.sendFile(view('admin')));
app.get('/admin/*', auth.requireAuth, (_req, res) => res.sendFile(view('admin')));

const setupOpen = () => store.countFacilitators() === 0;

app.get('/api/auth/needs-setup', (_req, res) => {
  res.json({
    needs_setup: setupOpen(),
    suggested_email: setupOpen() ? (process.env.ADMIN_EMAIL || '').trim() || null : null,
    suggested_name: setupOpen() ? (process.env.ADMIN_NAME || '').trim() || null : null,
  });
});

app.post('/api/auth/setup', (req, res) => {
  if (!setupOpen()) {
    return res.status(409).json({
      error: 'This instance already has an account. Sign in, or ask an admin to add you.',
    });
  }
  const { email, name, password } = req.body || {};
  const clean = String(email || '').trim().toLowerCase();

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    return res.status(400).json({ error: 'That does not look like an email address.' });
  }
  if (!String(name || '').trim()) return res.status(400).json({ error: 'A name is required.' });
  if (String(password || '').length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const user = store.createFacilitator({
    email: clean,
    name: String(name).trim(),
    passwordHash: hashPassword(password),
    isAdmin: true,
  });
  console.log(`✓ first admin created via setup: ${user.email} (${user.name})`);
  auth.login(res, user.id);
  res.status(201).json({
    ok: true,
    user: { name: user.name, email: user.email, is_admin: true },
  });
});

// LOGIN THROTTLE (audit 2026-10-13, SEC-07). Each password check is a
// synchronous scrypt that holds the event loop — and every live game's tick —
// so failed attempts are limited per address, and an unknown email costs the
// same check as a known one, so the timing no longer says which emails exist.
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const loginFailures = new Map();   // ip -> { count, since }
const DUMMY_HASH = hashPassword(require('crypto').randomBytes(16).toString('hex'));
function loginBlocked(ip) {
  const f = loginFailures.get(ip);
  if (!f) return false;
  if (Date.now() - f.since > LOGIN_WINDOW_MS) { loginFailures.delete(ip); return false; }
  return f.count >= LOGIN_MAX_FAILURES;
}
function noteLoginFailure(ip) {
  const f = loginFailures.get(ip);
  if (!f || Date.now() - f.since > LOGIN_WINDOW_MS) loginFailures.set(ip, { count: 1, since: Date.now() });
  else f.count += 1;
  if (loginFailures.size > 10000) loginFailures.clear();
}

app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  if (loginBlocked(ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
  const { email, password } = req.body || {};
  const user = store.facilitatorByEmail(email);
  const good = verifyPassword(password, user ? user.password_hash : DUMMY_HASH) && !!user;
  if (!good) {
    noteLoginFailure(ip);
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  loginFailures.delete(ip);
  auth.login(res, user.id);
  res.json({ ok: true, user: { name: user.name, email: user.email, is_admin: !!user.is_admin } });
});

app.post('/api/auth/logout', (req, res) => { auth.logout(req, res); res.json({ ok: true }); });

app.get('/api/auth/me', (req, res) => {
  const user = auth.currentUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorised' });
  res.json({ user: { name: user.name, email: user.email, is_admin: !!user.is_admin } });
});

const api = express.Router();
api.use(auth.requireAuth);

api.get('/meta', (_req, res) => {
  res.json({
    storage: {
      verdict: storage.verdict,
      detail: storage.detail,
      dir: storage.dir,
      boots: storage.boots,
      first_boot_at: storage.first_boot_at,
    },
    sectors: SECTOR_CODES.map((code) => ({
      code, name: content.sectors.sectors[code].name, colour: content.sectors.sectors[code].colour,
    })),
    rounds: rounds.rounds.map((r) => ({ id: r.id, name: r.name })),
    scenarios: scenarios.list(),
    mode: MODE,
  });
});

function decorate(row) {
  const entry = registry.live.get(row.code);
  const teams = store.teamsForSession(row.id);
  return {
    ...row,
    control_token: undefined,
    teams: teams.map((t) => ({
      sector: t.sector, team_name: t.team_name, join_code: t.join_code,
    })),
    loaded: !!entry,
    connected: entry ? entry.clients.size : 0,
    live_state: entry ? {
      mode: entry.game.state.mode,
      phase: entry.game.state.phase,
      round: entry.game.state.round,
      core_integrity: Math.round(entry.game.state.core_integrity),
      city_stability: Math.round(entry.game.state.city_stability),
    } : null,
  };
}

api.get('/sessions', (req, res) => {
  const rows = store.listSessions({ includeEnded: req.query.all === '1' });
  res.json({ sessions: rows.map(decorate) });
});

api.post('/sessions', (req, res) => {
  const { name, client_name: clientName, teams, scenario_id: scenarioId } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'A session name is required.' });

  const sectors = {};
  for (const code of SECTOR_CODES) {
    const teamName = teams && teams[code];
    sectors[code] = (teamName && String(teamName).trim()) || content.sectors.sectors[code].name;
  }
  const row = store.createSession({
    name: String(name).trim(),
    clientName: clientName ? String(clientName).trim() : null,
    facilitatorId: req.user.id,
    sectors,
  });
  if (scenarioId && scenarios.raw(scenarioId)) store.setSessionScenario(row.id, scenarioId);
  res.status(201).json({ session: decorate(store.sessionById(row.id)) });
});

api.get('/sessions/:code', (req, res) => {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json({ session: decorate(row), control_token: row.control_token });
});

api.post('/sessions/:code/teams', (req, res) => {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const { sector, team_name: teamName } = req.body || {};
  const code = String(sector || '').toUpperCase();
  if (!content.sectors.sectors[code]) return res.status(400).json({ error: 'unknown_sector' });
  if (!teamName || !String(teamName).trim()) return res.status(400).json({ error: 'team_name required' });
  store.addTeam(row.id, code, String(teamName).trim());
  res.json({ session: decorate(store.sessionByCode(row.code)) });
});

api.post('/sessions/:code/teams/:sector/rotate', (req, res) => {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).json({ error: 'not_found' });
  store.rotateJoinCode(row.id, String(req.params.sector).toUpperCase());
  res.json({ session: decorate(store.sessionByCode(row.code)) });
});

api.post('/sessions/:code/status', (req, res) => {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const status = String((req.body || {}).status || '').toUpperCase();
  if (!['DRAFT', 'LIVE', 'ENDED'].includes(status)) return res.status(400).json({ error: 'bad_status' });

  if (status === 'ENDED') registry.end(row.code);
  else {
    store.setSessionStatus(row.id, status);
    if (status === 'LIVE') registry.get(row.code);   // warm it before the room fills
  }
  res.json({ session: decorate(store.sessionByCode(row.code)) });
});

api.delete('/sessions/:code', (req, res) => {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).json({ error: 'not_found' });
  registry.evict(row.code);
  store.deleteSession(row.id);
  res.json({ ok: true });
});

api.get('/sessions/:code/log', (req, res) => {
  const row = store.sessionByCode(req.params.code);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const { runlog } = registry.paths(row.code);
  const body = fs.existsSync(runlog) ? fs.readFileSync(runlog, 'utf8') : '';
  res.type('application/x-ndjson')
     .set('Content-Disposition', `attachment; filename="runlog-${row.run_id}.jsonl"`)
     .send(body);
});

// -- facilitators (admin only) ------------------------------------------------

function requireAdmin(req, res, next) {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Admins only.' });
  next();
}

const publicUser = (u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  is_admin: !!u.is_admin,
  created_at: u.created_at,
  last_login_at: u.last_login_at,
  sessions_owned: store.countSessionsOwned(u.id),
});

api.get('/facilitators', requireAdmin, (_req, res) => {
  res.json({ facilitators: store.listFacilitators().map(publicUser) });
});

api.post('/facilitators', requireAdmin, (req, res) => {
  const { email, name, password, is_admin: isAdmin } = req.body || {};
  const clean = String(email || '').trim().toLowerCase();

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    return res.status(400).json({ error: 'That does not look like an email address.' });
  }
  if (!String(name || '').trim()) return res.status(400).json({ error: 'A name is required.' });
  if (store.facilitatorByEmail(clean)) {
    return res.status(409).json({ error: 'That email already has an account.' });
  }
  if (password && String(password).length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const generated = password ? null : require('crypto').randomBytes(9).toString('base64url');
  const user = store.createFacilitator({
    email: clean,
    name: String(name).trim(),
    passwordHash: hashPassword(password || generated),
    isAdmin: !!isAdmin,
  });
  res.status(201).json({ facilitator: publicUser(user), generated_password: generated });
});

api.post('/facilitators/:id/password', requireAdmin, (req, res) => {
  const user = store.facilitatorById(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'not_found' });

  const supplied = (req.body || {}).password;
  if (supplied && String(supplied).length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  const generated = supplied ? null : require('crypto').randomBytes(9).toString('base64url');
  store.setPassword(user.id, hashPassword(supplied || generated));
  res.json({ ok: true, generated_password: generated });
});

api.post('/facilitators/:id/admin', requireAdmin, (req, res) => {
  const user = store.facilitatorById(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'not_found' });
  const makeAdmin = !!(req.body || {}).is_admin;

  if (!makeAdmin && user.is_admin && store.countAdmins() <= 1) {
    return res.status(409).json({ error: 'This is the last admin — promote someone else first.' });
  }
  store.setAdmin(user.id, makeAdmin);
  res.json({ facilitator: publicUser(store.facilitatorById(user.id)) });
});

api.delete('/facilitators/:id', requireAdmin, (req, res) => {
  const user = store.facilitatorById(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'not_found' });

  if (user.id === req.user.id) {
    return res.status(409).json({ error: 'You cannot remove your own account.' });
  }
  if (user.is_admin && store.countAdmins() <= 1) {
    return res.status(409).json({ error: 'This is the last admin — promote someone else first.' });
  }
  const owned = store.countSessionsOwned(user.id);
  if (owned > 0) {
    return res.status(409).json({
      error: `${user.name} owns ${owned} session${owned > 1 ? 's' : ''}. ` +
             'Delete or reassign them first so the run history keeps its author.',
    });
  }
  store.deleteFacilitator(user.id);
  res.json({ ok: true });
});

// -- printable kit ------------------------------------------------------------

api.get('/kit', (_req, res) => res.json(kit.summary()));

api.get('/kit/download/:file', (req, res) => {
  const found = kit.resolve(req.params.file);
  if (!found) return res.status(404).json({ error: 'not_found' });
  res.set('Content-Disposition', `attachment; filename="${found.entry.file}"`);
  res.type('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.send(fs.readFileSync(found.full));
});

api.get('/kit/download-all', (req, res) => {
  const audience = req.query.audience === 'participant' ? 'participant'
    : req.query.audience === 'facilitator' ? 'facilitator' : null;
  const entries = kit.entries({ audience });
  if (!entries.length) return res.status(404).json({ error: 'no_kit' });

  const stamp = new Date().toISOString().slice(0, 10);
  const label = audience ? `-${audience}` : '';
  res.set('Content-Disposition', `attachment; filename="haven-9-kit${label}-${stamp}.zip"`);
  res.type('application/zip');
  res.send(zip(entries));
});

app.use('/api/admin', api);

// -- control-token gated API (the game master console) -----------------------

/** The session named by ?session (LAN: LOCAL), only with its control token. */
function controlSession(req, res) {
  const code = String(req.query.session || (MODE === 'lan' ? LAN_CODE : '')).toUpperCase();
  const row = store.sessionByCode(code);
  const token = req.query.token || (req.body || {}).token;
  if (!row || !tokenMatches(token, row.control_token)) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return row;
}

// The facilitator panel needs the answer key; it is gated on the session's own
// control token, exactly as the control socket is.
app.get('/api/content', (req, res) => {
  const row = controlSession(req, res);
  if (!row) return;
  res.json({
    faults: content.faults, specs: content.specs, sectors: content.sectors, rounds,
    rewards: REWARDS,
    scenarios: scenarios.list(),
    urls: publicUrls(row),
  });
});

app.get('/api/log', (req, res) => {
  const row = controlSession(req, res);
  if (!row) return;
  const { runlog } = registry.paths(row.code);
  res.type('application/x-ndjson')
     .set('Content-Disposition', `attachment; filename="runlog-${row.run_id}.jsonl"`)
     .send(fs.existsSync(runlog) ? fs.readFileSync(runlog, 'utf8') : '');
});

/** Debrief numbers, folded from the run log on request. */
app.get('/api/debrief', (req, res) => {
  const row = controlSession(req, res);
  if (!row) return;
  const { runlog } = registry.paths(row.code);
  const text = fs.existsSync(runlog) ? fs.readFileSync(runlog, 'utf8') : '';
  const entry = registry.live.get(row.code);
  res.json(analyse(text, { runId: entry ? entry.game.state.run_id : null }));
});

/**
 * SAVE THE CALIBRATED MAP REGIONS. The whole document, or none of it: a
 * half-written map would put an overlay on the wrong platform, which is the
 * exact failure this system exists to end. Validated before anything is
 * written — three points minimum, every coordinate inside 0..1, known sectors.
 */
app.post('/api/map-regions', (req, res) => {
  const row = controlSession(req, res);
  if (!row) return;
  const body = (req.body && req.body.document) || req.body || {};
  const result = mapRegions.save({ ...mapRegions.load(), ...body, sectors: body.sectors || {} });
  if (!result.ok) return res.status(400).json({ error: result.reason, detail: result.detail || null });
  res.json({ ok: true, document: result.document, missing: mapRegions.missing(result.document) });
});

app.get('/api/scenarios', (req, res) => {
  if (!controlSession(req, res)) return;
  res.json({ scenarios: scenarios.list() });
});

app.get('/api/scenarios/:id', (req, res) => {
  if (!controlSession(req, res)) return;
  const doc = scenarios.raw(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not_found' });
  res.json({ scenario: doc });
});

/** SAVE AS SCENARIO: the running game's configuration, under a new name. */
app.post('/api/scenarios', (req, res) => {
  const row = controlSession(req, res);
  if (!row) return;
  const { id, name, doc, from_live: fromLive } = req.body || {};
  let document = doc;
  if (fromLive || !document) {
    const entry = registry.get(row.code);
    const sc = entry.game.scenario;
    document = {
      notes: (req.body || {}).notes ?? sc.notes,
      defaults: sc.defaults, sectors: sc.sectors, intel: sc.intel,
      events: sc.events, fault_presets: sc.fault_presets, timelines: sc.timelines,
    };
  }
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'A scenario name is required.' });
  try {
    const key = scenarios.save({ id, name, doc: document });
    res.status(201).json({ ok: true, id: key, scenarios: scenarios.list() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/scenarios/:id', (req, res) => {
  if (!controlSession(req, res)) return;
  res.json({ ok: scenarios.remove(req.params.id), scenarios: scenarios.list() });
});

/** The LAN addresses to put on the projector and read out to the room. */
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

function publicUrls(row) {
  const base = MODE === 'lan' ? '' : `/s/${row.code}`;
  const hosts = MODE === 'lan' ? lanAddresses().map((ip) => `http://${ip}:${PORT}`) : [];
  return {
    hosts,
    wall: `${base}/wall`,
    sectors: Object.fromEntries(SECTOR_CODES.map((c) => [c, `${base}/sector/${c}`])),
    admin: MODE === 'lan' ? '/admin' : `${base}/control`,
  };
}

app.get('/healthz', (_req, res) => res.json({
  ok: true,
  mode: MODE,
  live_sessions: registry.liveCodes().length,
  storage: {
    verdict: storage.verdict,
    boots: storage.boots,
    first_boot_at: storage.first_boot_at,
  },
}));

app.get('/', (_req, res) => res.redirect(MODE === 'lan' ? '/wall' : '/admin'));

// -- websockets ---------------------------------------------------------------

const server = http.createServer(app);
// No frame a console or the admin sends comes near 64 KB; the library's 100 MB
// default let one anonymous socket push tens of megabytes (audit SRV-04).
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

/** Full state to every client of ONE session, each through its own filter. */
function broadcast(entry) {
  entry.lastBroadcast = Date.now();
  entry.lastChanged = entry.game.changed;
  for (const client of entry.clients) {
    if (!client.ready) continue;
    send(client.ws, filterState(entry.game, client));
  }
  flushStings(entry);
}

/** Sounds queued by the engine go to the room (wall + sectors), never control. */
function flushStings(entry) {
  const stings = entry.game.drainStings();
  if (!stings.length) return;
  for (const name of new Set(stings)) {
    entry.log.write('sting', { sound: name, auto: true });
    for (const c of entry.clients) {
      if (c.ready && (c.role === 'bigscreen' || c.role === 'sector')) {
        send(c.ws, { type: 'sting', sound: name });
      }
    }
  }
}

wss.on('connection', (ws) => {
  const client = { ws, role: null, sector: null, session: null, ready: false, alive: true };

  ws.on('pong', () => { client.alive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', reason: 'bad_json' });
    }
    try {
      handleMessage(client, msg);
    } catch (err) {
      // A bad frame must never take the run down mid-session.
      console.error('[ws] handler failed:', err);
      send(ws, { type: 'error', reason: 'server_error', got: msg && msg.type });
    }
  });

  ws.on('close', () => {
    if (client.session) {
      const entry = registry.live.get(client.session);
      if (entry && client.ready) {
        entry.log.write('disconnect', { role: client.role, sector: client.sector });
      }
      registry.detach(client.session, client);
    }
  });

  ws.on('error', () => { /* close handler cleans up */ });
});

setInterval(() => {
  for (const client of wss.clients) {
    if (client.readyState !== client.OPEN) continue;
    try { client.ping(); } catch { /* dropped on the next sweep */ }
  }
}, HEARTBEAT_MS);

function handleMessage(client, msg) {
  if (msg.type === 'hello') return handleHello(client, msg);
  if (!client.ready) return send(client.ws, { type: 'error', reason: 'not_ready' });

  const entry = registry.live.get(client.session);
  if (!entry) return send(client.ws, { type: 'error', reason: 'session_gone' });
  entry.lastTouch = Date.now();
  // The round timer is measured from real time: bring the engine's clock up to
  // this instant before the intent runs, so a PAUSE or SET lands on the exact second.
  if (typeof entry.game.syncNow === 'function') entry.game.syncNow(entry.lastTouch);

  if (client.role === 'sector') return handleSector(client, entry, msg);
  if (client.role !== 'control') return send(client.ws, { type: 'error', reason: 'forbidden' });
  return handleControl(client, entry, msg);
}

/** Token comparison that takes the same time however much of the token matches (audit SEC-08). */
function tokenMatches(given, expected) {
  const crypto = require('crypto');
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  if (!b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function handleHello(client, msg) {
  // A socket says who it is once. A second hello used to move it into another
  // session (or role) without leaving the first, so a socket joined to one
  // session kept receiving its frames — answer key included — after naming a
  // second one (audit 2026-10-13, SEC-02). Reconnecting is a new socket.
  if (client.ready || client.session) {
    return send(client.ws, { type: 'error', reason: 'already_identified' });
  }
  const code = String(msg.session || (MODE === 'lan' ? LAN_CODE : '')).toUpperCase();
  const row = store.sessionByCode(code);
  if (!row) {
    send(client.ws, { type: 'error', reason: 'unknown_session' });
    return client.ws.close();
  }
  if (row.status === 'ENDED') {
    send(client.ws, { type: 'error', reason: 'session_ended' });
    return client.ws.close();
  }

  if (msg.role === 'control') {
    if (!tokenMatches(msg.token, row.control_token)) {
      send(client.ws, { type: 'error', reason: 'bad_token' });
      const known = registry.live.get(code);
      if (known) known.log.write('auth_rejected', { role: 'control' });
      return client.ws.close();
    }
    client.role = 'control';
  } else if (msg.role === 'bigscreen' || msg.role === 'wall') {
    client.role = 'bigscreen';
  } else if (msg.role === 'sector') {
    const sector = String(msg.sector || '').toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(content.sectors.sectors, sector)) {
      send(client.ws, { type: 'error', reason: 'unknown_sector' });
      return client.ws.close();
    }
    client.role = 'sector';
    client.sector = sector;
  } else {
    send(client.ws, { type: 'error', reason: 'unknown_role' });
    return client.ws.close();
  }

  client.session = code;
  const entry = registry.attach(code, client);
  client.ready = true;

  const team = client.sector ? store.teamBySector(row.id, client.sector) : null;
  send(client.ws, {
    type: 'welcome',
    role: client.role,
    sector: client.sector,
    session: code,
    session_name: row.name,
    team_name: team ? team.team_name : null,
    teams: Object.fromEntries(
      store.teamsForSession(row.id).map((t) => [t.sector, t.team_name])
    ),
    urls: publicUrls(row),
    server_time: new Date().toISOString(),
  });
  send(client.ws, filterState(entry.game, client));
  entry.log.write('connect', { role: client.role, sector: client.sector });
}

// -- participant intents ------------------------------------------------------

function handleSector(client, entry, msg) {
  const game = entry.game;
  const mine = client.sector;
  if (msg.sector && String(msg.sector).toUpperCase() !== mine) {
    return send(client.ws, { type: 'error', reason: 'wrong_sector' });
  }
  // END OF SIMULATION: the final city state stands. A table can still open a
  // card or dismiss a notice, but nothing it sends changes the city any more
  // — no repair, decision, transfer or heal lands after the end (audit 2026-10-13, RND-03).
  if (game.ended && !['fault_open', 'agr_acknowledge_notice'].includes(msg.type)) {
    return send(client.ws, { type: 'error', reason: 'run_ended', got: msg.type });
  }
  // AI ATTACKS (2026-12-08): a sector hiding from the AI is cut off. Its
  // console is locked — no repair, trade, request, broadcast or role action —
  // until it pays its way out (UNHIDE) or another sector releases it. It can
  // still open a card to read it and dismiss a notice.
  if (game.aiHidden(mine) && !['ai_unhide', 'fault_open', 'agr_acknowledge_notice'].includes(msg.type)) {
    return send(client.ws, { type: 'error', reason: 'sector_hidden', got: msg.type });
  }

  switch (msg.type) {
    case 'submit_code':
      send(client.ws, submitCode(game, { ...msg, sector: mine }));
      return broadcast(entry);

    /**
     * A sector cannot write its own stock. It moves on production, upkeep, a
     * solved fault, and a transfer Transport approved — and nowhere else, or
     * the supplier's consent and Transport's three approvals a round mean
     * nothing. The facilitator corrects a count from Admin (`adjust_inventory`).
     */
    case 'set_inventory':
      return send(client.ws, { type: 'error', reason: 'inventory_read_only' });

    case 'fault_open':
      game.openFault(mine, msg.fault_code);
      return broadcast(entry);
    // FALSE TELEMETRY (2026-10-06): COM prepares a correction from its private card; the broadcast
    // editor is handed the words to edit. COM only — the card exists on no other console.
    case 'false_alert_prepare': {
      if (mine !== 'COM') return send(client.ws, { type: 'error', reason: 'com_only' });
      send(client.ws, { type: 'false_alert_prepare_result', ...game.falseAlertPrepare(msg.id, { by: 'COM' }) });
      return broadcast(entry);
    }

    /**
     * A REQUEST: we ask another sector for stock. Every sector may raise one.
     * It moves nothing and approves nothing.
     */
    case 'transfer_request': {
      const from = String(msg.from || '').toUpperCase();
      const to = String(msg.to || mine).toUpperCase();
      // v20 ONE DOOR: a table asks for something for itself. A "request" from
      // itself to someone else was an offer it could then fulfil itself — the
      // removed OFFER RESOURCE by another name (audit 2026-10-13, SRV-01).
      if (to !== mine) return send(client.ws, { type: 'error', reason: 'not_party' });
      if (from === mine) return send(client.ws, { type: 'error', reason: 'cannot_request_from_self' });
      const result = game.requestTransfer({
        from, to, resource: msg.resource, amount: msg.amount, by: mine,
      });
      send(client.ws, { type: 'transfer_result', action: 'request', ...result });
      return broadcast(entry);
    }

    /**
     * A TRANSFER used to be a table's to raise. Since v20 it is not: a
     * participant transfer exists only as the answer to an accepted request,
     * so this door is shut and the attempt is logged. The reducer, the
     * facilitator's own path and every legacy transfer are untouched, and one
     * scenario key puts the old door back.
     */
    case 'transfer_create': {
      if (game.cfg.allow_direct_participant_transfer !== true) {
        entry.log.write('participant_transfer_refused', {
          sector: mine, to: String(msg.to || '').toUpperCase(), resource: msg.resource || null,
          amount: msg.amount ?? null, reason: 'direct_transfer_removed',
        });
        return send(client.ws, { type: 'transfer_result', action: 'create', ok: false, reason: 'direct_transfer_removed' });
      }
      const to = String(msg.to || '').toUpperCase();
      const result = game.createTransfer({
        from: mine, to, resource: msg.resource, amount: msg.amount, by: mine,
      });
      send(client.ws, { type: 'transfer_result', action: 'create', ...result });
      return broadcast(entry);
    }

    /**
     * Supplier consent. FULFIL raises the transfer; DECLINE ends the request.
     * Neither is approval — that word belongs to Transport alone.
     */
    case 'request_fulfill':
    case 'transfer_accept': {
      const r = game.findRequest(msg.id);
      if (!r || (r.supplier !== mine && r.requester !== mine)) {
        return send(client.ws, { type: 'error', reason: 'not_party' });
      }
      send(client.ws, { type: 'transfer_result', action: 'fulfill', ...game.fulfillRequest(msg.id, { by: mine }) });
      return broadcast(entry);
    }

    case 'request_decline':
    case 'transfer_decline_request': {
      const r = game.findRequest(msg.id);
      if (!r || (r.supplier !== mine && r.requester !== mine)) {
        return send(client.ws, { type: 'error', reason: 'not_party' });
      }
      send(client.ws, { type: 'transfer_result', action: 'decline_request', ...game.declineRequest(msg.id, { by: mine }) });
      return broadcast(entry);
    }

    case 'request_cancel': {
      const r = game.findRequest(msg.id);
      if (!r || (r.supplier !== mine && r.requester !== mine)) {
        return send(client.ws, { type: 'error', reason: 'not_party' });
      }
      send(client.ws, { type: 'transfer_result', action: 'cancel_request', ...game.cancelRequest(msg.id, { by: mine }) });
      return broadcast(entry);
    }

    case 'transfer_update': {
      const t = game.findTransfer(msg.id) || game.findRequest(msg.id);
      const party = t && [t.from, t.to, t.supplier, t.requester].includes(mine);
      if (!party) return send(client.ws, { type: 'error', reason: 'not_party' });
      const status = String(msg.status || '').toUpperCase();
      if (!['AGREED', 'ACCEPTED', 'FULFILLED', 'DECLINED', 'WAITING_TRN', 'CANCELLED'].includes(status)) {
        return send(client.ws, { type: 'error', reason: 'bad_status' });
      }
      send(client.ws, { type: 'transfer_result', ...game.updateTransfer(msg.id, status, { by: mine }) });
      return broadcast(entry);
    }

    /** TRN records that the signed paper chit is physically in its hand. */
    case 'transfer_chit': {
      if (mine !== 'TRN') return send(client.ws, { type: 'error', reason: 'forbidden' });
      send(client.ws, { type: 'transfer_result', action: 'chit', ...game.confirmChit(msg.id, msg.confirmed !== false, { by: 'TRN' }) });
      return broadcast(entry);
    }

    /**
     * TRN APPROVES. This is the only sector intent that moves stock, and the
     * router refuses it outright from anyone but Transport — the reducer
     * refuses it again, so neither layer alone is load-bearing.
     */
    case 'transfer_approve':
    case 'transfer_stamp': {
      if (mine !== 'TRN') return send(client.ws, { type: 'error', reason: 'approval_trn_only' });
      if (game.state.sectors.TRN.status === 'DARK') {
        return send(client.ws, { type: 'transfer_result', ok: false, reason: 'sector_dark' });
      }
      send(client.ws, { type: 'transfer_result', action: 'approve', ...game.approveTransfer(msg.id, { by: 'TRN' }) });
      return broadcast(entry);
    }

    /** TRN refuses to carry it. Costs no allowance. */
    case 'transfer_decline': {
      if (mine !== 'TRN') return send(client.ws, { type: 'error', reason: 'approval_trn_only' });
      send(client.ws, { type: 'transfer_result', action: 'decline', ...game.declineTransfer(msg.id, { by: 'TRN' }) });
      return broadcast(entry);
    }

    /** Any sector with an injured worker may ask. The target is always MED. */
    case 'heal_request': {
      send(client.ws, { type: 'heal_result', action: 'request', ...game.requestHealing(mine, { by: mine }) });
      return broadcast(entry);
    }

    case 'heal_cancel': {
      send(client.ws, { type: 'heal_result', action: 'cancel', ...game.cancelHealing(msg.id, { by: mine }) });
      return broadcast(entry);
    }

    /** MED HEALS. Medical only, at both layers. */
    case 'heal_worker': {
      if (mine !== 'MED') return send(client.ws, { type: 'error', reason: 'heal_med_only' });
      send(client.ws, { type: 'heal_result', action: 'heal', ...game.healWorker(msg.id, { by: 'MED' }) });
      return broadcast(entry);
    }

    case 'heal_decline': {
      if (mine !== 'MED') return send(client.ws, { type: 'error', reason: 'heal_med_only' });
      send(client.ws, { type: 'heal_result', action: 'decline', ...game.declineHealing(msg.id, { by: 'MED' }) });
      return broadcast(entry);
    }

    /**
     * COM writes the city's public board. Comms only, at both layers; the
     * reducer touches displayed values and never a sector's stock.
     */
    case 'com_board_set': {
      if (mine !== 'COM') return send(client.ws, { type: 'error', reason: 'com_edit_forbidden' });
      send(client.ws, { type: 'broadcast_result', action: 'row', ...game.setBroadcastRow(msg.row || msg.sector, msg.values || {}, { by: 'COM' }) });
      return broadcast(entry);
    }
    case 'com_announce': {
      if (mine !== 'COM') return send(client.ws, { type: 'error', reason: 'com_edit_forbidden' });
      send(client.ws, { type: 'broadcast_result', action: 'announce', ...game.setBroadcastAnnouncement(msg, { by: 'COM' }) });
      return broadcast(entry);
    }
    case 'com_announce_clear': {
      if (mine !== 'COM') return send(client.ws, { type: 'error', reason: 'com_edit_forbidden' });
      send(client.ws, { type: 'broadcast_result', action: 'clear', ...game.clearBroadcastAnnouncement({ by: 'COM' }) });
      return broadcast(entry);
    }

    /**
     * COMM points at one sector on the shared screen for eight seconds. It is
     * emphasis and nothing else — no health, no status, no fault, no stock.
     */
    case 'com_sector_focus': {
      if (mine !== 'COM') return send(client.ws, { type: 'error', reason: 'com_edit_forbidden' });
      // 'focus', not 'sector': a sector message naming another table is
      // refused upstream, and COMM points at every table but its own.
      send(client.ws, { type: 'broadcast_result', action: 'focus', ...game.setSectorFocus(msg.focus, { by: 'COM' }) });
      return broadcast(entry);
    }
    case 'com_sector_focus_clear': {
      if (mine !== 'COM') return send(client.ws, { type: 'error', reason: 'com_edit_forbidden' });
      send(client.ws, { type: 'broadcast_result', action: 'focus_clear', ...game.clearSectorFocus({ by: 'COM' }) });
      return broadcast(entry);
    }

    /** FAULT REWARDS v2: the table spends one of its stored tactical tokens, on its own fault. */
    case 'opportunity_use': {
      send(client.ws, { type: 'opportunity_result', ...game.useOpportunity(mine, msg.token, { fault: msg.fault_code || null, by: mine }) });
      return broadcast(entry);
    }

    /** ROUND OUTPUT: POW and WTR generate their own stock, once a round. Nobody else has a line. */
    case 'generate_output': {
      send(client.ws, { type: 'output_result', ...game.generateOutput(mine, { by: mine }) });
      return broadcast(entry);
    }

    /** One approval a round beyond the limit, paid for in TRN's own health. */
    case 'transfer_emergency_approve': {
      if (mine !== 'TRN') return send(client.ws, { type: 'error', reason: 'trn_only' });
      send(client.ws, { type: 'transfer_result', action: 'emergency', ...game.useEmergencyMovement(msg.id, { by: 'TRN' }) });
      return broadcast(entry);
    }

    /** COM names the city's biggest risk. A claim, not a fix. */
    case 'com_priority_set': {
      send(client.ws, { type: 'broadcast_result', action: 'priority', ...game.setCityPriority(msg.category, { by: mine }) });
      return broadcast(entry);
    }
    case 'com_priority_clear': {
      send(client.ws, { type: 'broadcast_result', action: 'priority_clear', ...game.clearCityPriority({ by: mine }) });
      return broadcast(entry);
    }

    /** Under a brownout, the one thing this sector keeps. */
    case 'brownout_preserve': {
      send(client.ws, { type: 'brownout_result', ...game.chooseBrownoutFunction(mine, String(msg.function || ''), { by: mine }) });
      return broadcast(entry);
    }

    /** A sector at zero health buying its way back on. */
    case 'emergency_restart': {
      send(client.ws, { type: 'restart_result', ...game.emergencyRestart(mine, { by: mine }) });
      return broadcast(entry);
    }

    /** The generator. POW/WTR only; every rule is checked in the reducer. */
    case 'generator_upgrade_start': {
      if (!game.generatorFor(mine)) return send(client.ws, { type: 'error', reason: 'no_generator' });
      send(client.ws, { type: 'generator_result', action: 'start', ...game.startGeneratorUpgrade(mine, { by: mine }) });
      return broadcast(entry);
    }
    case 'generator_upgrade_cancel': {
      if (!game.generatorFor(mine)) return send(client.ws, { type: 'error', reason: 'no_generator' });
      send(client.ws, { type: 'generator_result', action: 'cancel', ...game.cancelGeneratorUpgrade(mine, { by: mine }) });
      return broadcast(entry);
    }
    /** The other generator signs off on a Level 5 step. Only the named supporter may. */
    case 'generator_support_confirm': {
      const forCode = String(msg.for || '').toUpperCase();
      const g = game.generatorFor(forCode);
      if (!g) return send(client.ws, { type: 'error', reason: 'no_generator' });
      if (game.generatorSupportFrom(forCode, g.level + 1) !== mine) {
        return send(client.ws, { type: 'error', reason: 'not_the_supporter' });
      }
      send(client.ws, { type: 'generator_result', action: 'support', ...game.confirmGeneratorSupport(forCode, { by: mine }) });
      return broadcast(entry);
    }

    /** AGR's dealt hand. Agriculture only. Activation is checked against the live world. */
    case 'agr_select': {
      if (mine !== 'AGR') return send(client.ws, { type: 'error', reason: 'agr_only' });
      send(client.ws, { type: 'agr_result', action: 'select', ...game.agrSelect(msg.card, { by: 'AGR' }) });
      return broadcast(entry);
    }
    case 'agr_activate': {
      if (mine !== 'AGR') return send(client.ws, { type: 'error', reason: 'agr_only' });
      send(client.ws, { type: 'agr_result', action: 'activate', ...game.agrActivate(msg.card, { by: 'AGR', target: msg.target || null }) });
      return broadcast(entry);
    }
    // AGR DECISIONS (2026-10-04): the one-time Round 2 notice, and Transport's
    // answer to a freight-slot proposal. Only the party each belongs to.
    case 'agr_acknowledge_notice': {
      if (mine !== 'AGR') return send(client.ws, { type: 'error', reason: 'agr_only' });
      send(client.ws, { type: 'agr_result', action: 'notice', ...game.agrAcknowledgeNotice({ by: 'AGR' }) });
      return broadcast(entry);
    }
    case 'agr_slot_respond': {
      if (mine !== 'TRN') return send(client.ws, { type: 'error', reason: 'trn_only' });
      send(client.ws, { type: 'agr_result', action: 'slot', ...game.agrSlotRespond(msg.id, { accept: !!msg.accept, by: 'TRN' }) });
      return broadcast(entry);
    }

    /**
     * AI ATTACKS (2026-12-08). HIDE is the targeted sector's alone, inside its
     * warning; UNHIDE is the hidden sector paying its own way out; RELEASE is
     * another sector paying for it — the hidden one is named in `target`, not
     * `sector`, because a message naming another table is refused upstream.
     */
    case 'ai_hide': {
      send(client.ws, { type: 'ai_result', action: 'hide', ...game.aiHide(mine, { by: mine }) });
      return broadcast(entry);
    }
    case 'ai_unhide': {
      send(client.ws, { type: 'ai_result', action: 'unhide', ...game.aiUnhide(mine, { by: mine }) });
      return broadcast(entry);
    }
    case 'ai_release': {
      send(client.ws, { type: 'ai_result', action: 'release', ...game.aiRelease(msg.target, { by: mine, rescuer: mine }) });
      return broadcast(entry);
    }

    default:
      return send(client.ws, { type: 'error', reason: 'forbidden' });
  }
}

// -- facilitator authority ----------------------------------------------------

function handleControl(client, entry, msg) {
  const game = entry.game;
  const ok = () => broadcast(entry);
  const reply = (payload) => send(client.ws, payload);

  // A sector named by the facilitator must be one of the city's six, by its
  // own key: '__proto__' or 'constructor' would otherwise reach the reducers
  // as Object.prototype and pollute every session on the process (audit
  // 2026-10-13, SEC-03). Names are normalised to upper case once, here.
  if (msg.sector !== undefined && msg.sector !== null && msg.sector !== '') {
    const code = String(msg.sector).toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(game.state.sectors, code)) {
      return reply({ type: 'error', reason: 'unknown_sector', got: msg.type });
    }
    msg.sector = code;
  }

  switch (msg.type) {
    // -- faults
    case 'fire_fault':
      reply({ type: 'fire_result', ...game.fireFault(msg.fault_code, msg.sector) });
      return ok();
    case 'fire_preset':
      reply({ type: 'fire_result', ...game.firePreset(msg.preset_id) });
      return ok();
    case 'clear_fault':      game.clearFault(msg.sector, msg.fault_code, msg.reason, { withReward: !!msg.with_reward }); return ok();
    // FAULT REWARDS v2: the facilitator's emergency corrections to a sector's tokens (through admin_override).
    case 'opportunity_use':
      reply({ type: 'opportunity_result', ...game.useOpportunity(String(msg.sector || '').toUpperCase(), msg.token, { fault: msg.fault_code || null, by: 'facilitator' }) });
      return ok();
    case 'grant_opportunity':
      reply({ type: 'opportunity_result', action: 'grant', ...game.grantOpportunity(String(msg.sector || '').toUpperCase(), msg.token, { by: 'facilitator', reason: msg.reason || null }) });
      return ok();
    case 'revoke_opportunity':
      reply({ type: 'opportunity_result', action: 'revoke', ...game.revokeOpportunity(String(msg.sector || '').toUpperCase(), msg.token, { by: 'facilitator', reason: msg.reason || null }) });
      return ok();
    case 'accelerate_fault': return game.accelerateFault(msg.sector, msg.fault_code, msg.decay_per_min) ? ok() : reply({ type: 'error', reason: 'invalid_value', got: msg.type });
    case 'pause_fault':      game.pauseFault(msg.sector, msg.fault_code, msg.paused); return ok();
    case 'runbook_mark': {
      if (msg.done) game.runbookDone.add(msg.beat_id);
      else game.runbookDone.delete(msg.beat_id);
      entry.log.write('runbook_mark', { beat_id: msg.beat_id, done: !!msg.done });
      return ok();
    }

    // -- sectors
    // Each correction answers when it did nothing: an unknown sector, a value
    // that is not a number, nobody to injure (audit 2026-10-13, ECO-08 / SEC-09).
    case 'set_integrity':      return game.setIntegrity(msg.sector, msg.value) ? ok() : reply({ type: 'error', reason: 'invalid_value', got: msg.type });
    case 'adjust_integrity':   return game.adjustIntegrity(msg.sector, msg.delta) ? ok() : reply({ type: 'error', reason: 'invalid_value', got: msg.type });
    case 'set_status':         return game.setStatus(msg.sector, msg.value) ? ok() : reply({ type: 'error', reason: 'invalid_status', got: msg.type });
    case 'adjust_workforce':   return game.adjustWorkforce(msg.sector, msg.active, msg.injured) ? ok() : reply({ type: 'error', reason: 'invalid_value', got: msg.type });
    case 'injure_worker':      return game.injure(msg.sector, msg.count || 1) ? ok() : reply({ type: 'error', reason: 'no_worker_to_injure', got: msg.type });
    case 'recover_worker':     return game.recover(msg.sector, msg.count || 1) ? ok() : reply({ type: 'error', reason: 'no_injured_worker', got: msg.type });
    case 'adjust_inventory':   return game.adjustInventory(msg.sector, msg.delta) ? ok() : reply({ type: 'error', reason: 'invalid_value', got: msg.type });
    case 'set_sector_config':  return game.patchSectorConfig(msg.sector, msg.patch || {}) ? ok() : reply({ type: 'error', reason: 'invalid_value', got: msg.type });

    // -- city
    case 'set_core_integrity':
    case 'set_core_output':    return game.setCoreOutput(msg.value) === false ? reply({ type: 'error', reason: 'invalid_value', got: msg.type }) : ok();
    case 'adjust_core':        game.setCoreOutput(game.state.core_integrity + Number(msg.delta || 0)); return ok();
    case 'set_stability':      game.setStability({ mode: msg.mode, value: msg.value }); return ok();
    case 'set_telemetry':      game.setTelemetry(msg.telemetry || {}); return ok();
    case 'set_intel':          game.setIntel(msg.key, msg.value !== undefined ? msg.value : msg.patch); return ok();
    case 'set_config':         game.patchConfig(msg.patch || {}); return ok();
    case 'set_fault_override':
      reply({ type: 'override_result', ...game.setFaultOverride(msg.fault_code, msg.patch === undefined ? null : msg.patch) });
      return ok();
    case 'set_sound':          game.setSound(msg.on); return ok();

    // -- tempo
    case 'activate_round': {
      // ROUND ACTIVATION: the round and its timer READY, as one action. It deals no faults (2026-10-04):
      // the facilitator fires every fault by hand, through fire_fault above.
      const res = game.activateRound(String(msg.round || '').toUpperCase(), { restart: !!msg.restart, by: 'facilitator' });
      if (!res.ok) return reply({ type: 'error', reason: res.reason, round: res.round });
      reply({ type: 'round_activated', ...res });
      return ok();
    }
    // The older tempo intents go through the same door as NEXT ROUND, so a
    // round reached by set_phase / next_phase / set_round is billed, stamped
    // and refreshed exactly like one reached by the round buttons, and an
    // unknown id is an error, not silence (audit 2026-10-13, RND-11).
    case 'set_phase':
    case 'next_phase':
    case 'set_round': {
      const res = game.goToPhase(msg.type === 'next_phase' ? { next: true } : msg.type === 'set_round' ? { round: msg.round } : { phase: msg.phase });
      if (!res.ok) return reply({ type: 'error', reason: res.reason, phase: res.phase || null, round: res.round || null });
      return ok();
    }
    case 'set_mode': {
      // ENDED is reached by end_simulation, and left only by resuming its round.
      if (game.ended || msg.mode === 'ENDED') return reply({ type: 'error', reason: game.ended ? 'run_ended' : 'use_end_simulation' });
      game.setMode(msg.mode); return ok();
    }
    case 'clock': {
      const res = game.clock(msg.action, msg.seconds, msg.which);
      if (res && res.ok === false) return reply({ type: 'error', reason: res.reason });
      return ok();
    }
    case 'cycle': {
      const summary = game.cycleControl(msg.action);
      if (summary) reply({ type: 'cycle_summary', summary });
      return ok();
    }
    // The emergency pause and its resume. There is no breather and no rest:
    // continuous gameflow (2026-09-21) left the facilitator one full stop.
    case 'pause':       game.pause(); return ok();
    case 'resume':      game.resume(); return ok();
    case 'end_simulation': {
      reply({ type: 'end_result', ...game.endSimulation({ by: 'facilitator' }) });
      return ok();
    }

    // -- the room
    case 'announce': {
      const text = String(msg.text ?? '').trim();
      if (!text) return reply({ type: 'error', reason: 'empty_announcement' });
      game.announce(text.slice(0, 280), { sector: msg.sector || null }); return ok();
    }
    case 'alert':       game.setAlert({ title: msg.title, subtitle: msg.subtitle, big: msg.big }); return ok();
    case 'dismiss_alert': game.dismissAlert(); return ok();
    case 'sting': {
      entry.log.write('sting', { sound: msg.sound });
      for (const c of entry.clients) {
        if (c.ready && (c.role === 'bigscreen' || c.role === 'sector')) {
          send(c.ws, { type: 'sting', sound: msg.sound });
        }
      }
      return ok();
    }

    // -- crisis
    // THE COUNCIL (2026-09-29): a discussion timer the facilitator opens and closes;
    // its clock is driven by `clock { which: 'council' }`.
    case 'call_council':   reply({ type: 'council_result', action: 'call', ...game.callCouncil({ by: 'facilitator' }) }); return ok();
    case 'end_council':    game.endCouncil(msg.reason || 'facilitator'); return ok();
    case 'rolling_blackout': {
      if (!msg.confirm) return reply({ type: 'error', reason: 'confirm_required' });
      game.startRollingBlackout();
      return ok();
    }
    case 'end_blackout':   game.endRollingBlackout(); return ok();
    case 'fire_event':
      reply({ type: 'event_result', ...game.fireEvent(msg.event_id, { target: msg.target }) });
      return ok();
    // CITY EVENTS (2026-10-06): one press, no confirmation. The engine validates, applies every
    // effect at once, logs it and raises the City Alert; the broadcast carries the result to the room.
    case 'activate_city_event':
      reply({ type: 'city_event_result', ...game.activateCityEvent(msg.event_id, { by: 'facilitator' }) });
      return ok();
    // DEACTIVATE (2026-10-06): ends what is still in force, never what already happened.
    case 'deactivate_city_event':
      reply({ type: 'city_event_result', ...game.deactivateCityEvent(msg.event_id, { by: 'facilitator' }) });
      return ok();
    // FALSE TELEMETRY (2026-10-06): a phantom alert fired at a sector; only COM is told it is false.
    // AI ATTACKS (2026-12-08): the facilitator sends the AI (a sector, or RANDOM), calls a warning off, or frees a hidden sector.
    case 'ai_attack':
      reply({ type: 'ai_result', action: 'attack', ...game.aiLaunch(msg.target || null, { by: 'facilitator' }) });
      return ok();
    case 'ai_attack_cancel':
      reply({ type: 'ai_result', action: 'cancel', ...game.aiCancel({ by: 'facilitator' }) });
      return ok();
    case 'ai_release_sector':
      reply({ type: 'ai_result', action: 'release', ...game.aiFacilitatorRelease(msg.sector, { by: 'facilitator' }) });
      return ok();
    case 'false_alert_fire':
      reply({ type: 'false_alert_result', action: 'fire', ...game.fireFalseAlert({ sector: msg.sector, template: msg.template, severity: msg.severity, decay: msg.decay, notes: msg.notes }, { by: 'facilitator', override: !!msg.override }) });
      return ok();
    case 'false_alert_cancel':
      reply({ type: 'false_alert_result', action: 'cancel', ...game.falseAlertCancel(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'false_alert_force_clear':
      reply({ type: 'false_alert_result', action: 'force_clear', ...game.falseAlertForceClear(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'cancel_scheduled': game.cancelScheduled(msg.id); return ok();
    case 'timeline_fire':  reply({ type: 'timeline_result', ...game.fireTimelineItem(msg.id) }); return ok();
    case 'timeline_skip':  game.skipTimelineItem(msg.id); return ok();
    case 'timeline_delay': game.delayTimelineItem(msg.id, msg.seconds); return ok();

    // -- transfers
    case 'transfer_request': {
      reply({ type: 'transfer_result', ...game.requestTransfer({ ...msg, by: 'facilitator' }) });
      return ok();
    }
    case 'transfer_update':
      reply({ type: 'transfer_result', ...game.updateTransfer(msg.id, String(msg.status || '').toUpperCase(), { by: 'facilitator' }) });
      return ok();
    case 'transfer_create':
      reply({ type: 'transfer_result', ...game.createTransfer({ ...msg, by: 'facilitator' }) });
      return ok();
    case 'request_fulfill':
    case 'transfer_accept':
      reply({ type: 'transfer_result', ...game.fulfillRequest(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'request_decline':
      reply({ type: 'transfer_result', ...game.declineRequest(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'request_cancel':
      reply({ type: 'transfer_result', ...game.cancelRequest(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'transfer_decline':
      reply({ type: 'transfer_result', ...game.declineTransfer(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'transfer_chit':
      reply({ type: 'transfer_result', ...game.confirmChit(msg.id, msg.confirmed !== false, { by: 'facilitator' }) });
      return ok();
    case 'transfer_approve':
    case 'transfer_stamp':
      reply({ type: 'transfer_result', ...game.approveTransfer(msg.id, { by: 'facilitator', force: msg.force !== false }) });
      return ok();
    case 'reset_stamps':
      reply({ type: 'stamps_reset', ...game.resetStamps(msg.which || 'all', { by: 'facilitator' }) });
      return ok();
    case 'expire_transfers':
      reply({ type: 'transfers_expired', count: game.expirePendingTransfers({ reason: 'facilitator', force: true }) });
      return ok();

    // -- healing
    case 'heal_request':
      reply({ type: 'heal_result', ...game.requestHealing(msg.sector, { by: 'facilitator' }) });
      return ok();
    case 'heal_worker':
      reply({ type: 'heal_result', ...game.healWorker(msg.id, { by: 'facilitator', force: msg.force !== false }) });
      return ok();
    case 'heal_decline':
      reply({ type: 'heal_result', ...game.declineHealing(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'heal_cancel':
      reply({ type: 'heal_result', ...game.cancelHealing(msg.id, { by: 'facilitator' }) });
      return ok();
    case 'reset_heals':
      reply({ type: 'heals_reset', ...game.resetHeals({ by: 'facilitator' }) });
      return ok();

    // -- the pressure regulator (P0). Facilitator-only, always logged.
    case 'pressure_relief':
      reply({ type: 'pressure_result', ...game.pressureRelief(msg.kind || (msg.payload || {}).kind, msg.payload || {}, { by: 'facilitator', reason: msg.reason || '' }) });
      return ok();

    // -- a table's round output, as an override
    case 'generate_output':
      reply({ type: 'output_result', ...game.generateOutput(String(msg.sector || '').toUpperCase(), { by: 'facilitator' }) });
      return ok();

    // -- COM's board and AGR's hand, as overrides
    case 'com_board_set':
      reply({ type: 'broadcast_result', ...game.setBroadcastRow(msg.row || msg.sector, msg.values || {}, { by: 'facilitator' }) });
      return ok();
    case 'com_priority_set':
      reply({ type: 'broadcast_result', ...game.setCityPriority(msg.category, { by: 'facilitator' }) });
      return ok();
    case 'com_priority_clear':
      reply({ type: 'broadcast_result', ...game.clearCityPriority({ by: 'facilitator' }) });
      return ok();
    case 'com_announce':
      reply({ type: 'broadcast_result', ...game.setBroadcastAnnouncement(msg, { by: 'facilitator' }) });
      return ok();
    case 'com_announce_clear':
      reply({ type: 'broadcast_result', ...game.clearBroadcastAnnouncement({ by: 'facilitator' }) });
      return ok();
    case 'agr_slot_respond':
      reply({ type: 'agr_result', action: 'slot', ...game.agrSlotRespond(msg.id, { accept: !!msg.accept, by: 'facilitator' }) });
      return ok();
    case 'agr_reroll':
      reply({ type: 'agr_result', ...game.agrReroll({ by: 'facilitator' }) });
      return ok();
    case 'agr_activate':
      reply({ type: 'agr_result', ...game.agrActivate(msg.card, { by: 'facilitator', target: msg.target || null, force: msg.force !== false }) });
      return ok();
    case 'agr_card_enabled':
      reply({ type: 'agr_result', ...game.agrSetCardEnabled(msg.card, msg.enabled !== false, { by: 'facilitator' }) });
      return ok();

    // The wall's debrief takeover is gone (2026-09-21): no screen in the room
    // ever turns into a debrief. The comparison lives in Admin's own review
    // view and in /api/debrief, which are the facilitator's, not the room's.

    /**
     * ADMIN OVERRIDE (v16): the facilitator's hand on authoritative state,
     * made deliberate. The inner intent goes through this same handler with
     * the same rules; the wrapper adds a required reason, a before/after
     * reading of the target, and one admin_override audit event.
     */
    case 'admin_override': {
      const check = override.validate(msg);
      if (!check.ok) return reply({ type: 'override_result', ok: false, reason: check.reason, action: msg.action });
      const inner = { ...(msg.payload || {}), type: check.action };
      // v18: an override aimed at a run that is no longer the one on the table is refused.
      if (msg.run_id !== undefined && msg.run_id !== null && String(msg.run_id) !== String(game.state.run_id)) {
        return reply({ type: 'override_result', ok: false, reason: 'stale_run', action: check.action, run_id: game.state.run_id });
      }
      const before = override.snapshot(game, check.action, inner);
      if (check.action === 'reset_run') {
        const after = { run_id: inner.run_id || entry.row.run_id, scenario_id: inner.scenario_id || game.state.scenario_id };
        override.record(entry.log, game, { action: check.action, payload: inner, reason: check.reason, before, after });
        registry.resetRun(entry.code, { runId: inner.run_id, scenarioId: inner.scenario_id || null });
        reply({ type: 'override_result', ok: true, action: check.action, target: 'RUN', before, after });
        return ok();
      }
      // v18: the tray and the round timer by hand — the reducer answers, so a
      // refusal reaches the console as one and nothing is recorded for it.
      if (check.action === 'resource_override') {
        const res = game.overrideInventory(String(inner.sector || '').toUpperCase(), inner.values, { reason: check.reason });
        if (!res.ok) return reply({ type: 'override_result', ok: false, reason: res.reason, resource: res.resource || null, action: check.action });
        const after = override.snapshot(game, check.action, inner);
        const rec = override.record(entry.log, game, { action: check.action, payload: inner, reason: check.reason, before, after });
        reply({ type: 'override_result', ok: true, action: check.action, target: rec.target, before, after, delta: res.delta, reason: rec.reason });
        return ok();
      }
      if (check.action === 'timer_adjust' || check.action === 'timer_set' || check.action === 'timer_reset') {
        const res = check.action === 'timer_adjust' ? game.clock('add', inner.delta_s, 'round', { reason: check.reason })
          : check.action === 'timer_set' ? game.clock('set', inner.seconds, 'round', { reason: check.reason })
            : game.clock('reset', null, 'round', { reason: check.reason });
        if (!res.ok) return reply({ type: 'override_result', ok: false, reason: res.reason, action: check.action });
        const after = override.snapshot(game, check.action, inner);
        const rec = override.record(entry.log, game, { action: check.action, payload: inner, reason: check.reason, before, after });
        reply({ type: 'override_result', ok: true, action: check.action, target: rec.target, before, after, reason: rec.reason });
        return ok();
      }
      // The inner intent's own answer decides the override's: a refusal (an
      // error frame, or a result with ok:false) reaches the console as a
      // refusal and is not recorded as a change that happened (audit
      // 2026-10-13, SEC-09 / UI-01). Its replies still reach the console.
      const answers = [];
      const listening = {
        ...client,
        ws: {
          get readyState() { return client.ws.readyState; },
          OPEN: client.ws.OPEN,
          send: (text) => { try { answers.push(JSON.parse(text)); } catch { /* not ours to read */ } client.ws.send(text); },
        },
      };
      handleControl(listening, entry, inner);
      const refusal = answers.find((a) => a && (a.type === 'error' || a.ok === false));
      if (refusal) {
        return reply({ type: 'override_result', ok: false, reason: refusal.reason || 'refused', action: check.action });
      }
      const after = override.snapshot(game, check.action, inner);
      const rec = override.record(entry.log, game, { action: check.action, payload: inner, reason: check.reason, before, after });
      reply({ type: 'override_result', ok: true, action: check.action, target: rec.target, before, after, reason: rec.reason });
      return ok();
    }

    // -- run control
    case 'reset_run': {
      if (!msg.confirm) return reply({ type: 'error', reason: 'confirm_required' });
      registry.resetRun(entry.code, { runId: msg.run_id, scenarioId: msg.scenario_id || null });
      return ok();
    }
    case 'snapshot':
      entry.log.writeSnapshot(game.serialise());
      reply({ type: 'snapshot_ack', t: new Date().toISOString() });
      return;
    case 'export_log': {
      const row = store.sessionByCode(client.session);
      reply({
        type: 'export_ready',
        url: `/api/log?session=${row.code}&token=${encodeURIComponent(row.control_token)}`,
      });
      return;
    }

    default:
      return reply({ type: 'error', reason: 'unknown_message', got: msg.type });
  }
}

// -- loops --------------------------------------------------------------------

/**
 * The engine ticks every second (decay, lockouts and the cycle need
 * that precision) but only broadcasts when something changed, or every
 * broadcast_ms as a heartbeat. Clients interpolate countdowns in between.
 */
const tickMs = Number(rounds.defaults.tick_ms || 1000);
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const elapsed = now - lastTick;
  lastTick = now;
  for (const entry of registry.entries()) {
    const game = entry.game;
    try { game.tick(elapsed, now); } catch (err) { console.error('[tick] failed:', err); }
    const heartbeat = Number(game.cfg.broadcast_ms || 10000);
    // One session's frame failing to build must not throw out of the timer and
    // take every other session on the process with it (audit SRV-06).
    try {
      if (game.changed !== entry.lastChanged || now - (entry.lastBroadcast || 0) >= heartbeat) {
        broadcast(entry);
      } else {
        flushStings(entry);
      }
    } catch (err) { console.error('[broadcast] failed:', err); }
  }
}, tickMs);

setInterval(() => {
  for (const entry of registry.entries()) {
    try { entry.log.writeSnapshot(entry.game.serialise()); } catch (err) { console.error('[snapshot] failed:', err); }
  }
}, rounds.defaults.snapshot_ms);

setInterval(() => {
  registry.sweepIdle();
  store.purgeExpiredAuthSessions();
}, 10 * 60 * 1000);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    // A redeploy must not cost a live run: snapshot everything on the way out.
    registry.closeAll();
    try { store.close(); } catch { /* already closed */ }
    process.exit(0);
  });
}

if (require.main === module) {
  server.listen(PORT, () => {
    reportStorage(storage);
    console.log(`\nHAVEN-9  [${MODE} mode]`);
    if (MODE === 'lan') {
      const ips = lanAddresses();
      const host = ips[0] ? `http://${ips[0]}:${PORT}` : `http://localhost:${PORT}`;
      console.log(`  WALL (projector)      ${host}/wall`);
      console.log(`  SECTOR laptops        ${host}/sector/POW  …/WTR  …/MED  …/TRN  …/AGR  …/COM`);
      console.log(`  ADMIN (facilitator)   ${host}/admin?token=${LAN_TOKEN}`);
      if (ips.length > 1) console.log(`  other addresses       ${ips.slice(1).join(', ')}`);
      console.log('');
    } else {
      console.log(`  admin       http://localhost:${PORT}/admin`);
      console.log(`  data dir    ${DATA_DIR}`);
      if (store.countFacilitators() === 0) {
        console.log('\n  ⚠ No facilitator accounts yet — this instance is unclaimed.');
        console.log('      Open /admin and create the first admin account now.');
        console.log('      That form is available ONLY while zero accounts exist.\n');
        console.log('    Alternatives: set ADMIN_EMAIL (+ ADMIN_PASSWORD) and redeploy,');
        console.log('    or run:  npm run create-user -- "you@example.com" "Your Name"\n');
      } else {
        console.log('');
      }
    }
  });
}

module.exports = { app, server, store, registry, scenarios, auth, MODE };
