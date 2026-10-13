'use strict';
/**
 * runlog.jsonl — one JSON object per line, append-only.
 *
 * This file is the join key for the entire analytics pipeline: it is aligned to
 * the table audio by the R0 klaxon spike and read alongside transcripts in
 * debrief. Logging is a P0 feature, not instrumentation (contract §0.6).
 *
 * Writes are appended synchronously. At human-speed event rates the cost is
 * irrelevant, and a log that survives an abrupt process death is worth more
 * than one that batches.
 */

const fs = require('fs');
const path = require('path');

class RunLog {
  constructor(logPath, snapshotPath) {
    this.logPath = logPath;
    this.snapshotPath = snapshotPath;
    this.listeners = new Set();
    // Stamped onto every line so the analytics can segment by round and phase
    // without replaying the log: Round 3 and Aftershock must be comparable.
    this.context = {};
  }

  setContext(ctx = {}) {
    this.context = { ...this.context, ...ctx };
  }

  /** Append one event. `ev` names the event type; the rest is merged in. */
  write(ev, fields = {}) {
    const entry = { t: new Date().toISOString(), ev, ...this.context, ...fields };
    // An event that stamps a period of its own (COM's board, AGR's hand, all
    // stamped with the operating cycle since 2026-09-21) would otherwise bury
    // the backend round it happened in. Analytics folds by that, so keep it.
    if (fields.round !== undefined && this.context.round !== undefined && fields.round !== this.context.round) {
      entry.context_round = this.context.round;
    }
    try {
      fs.appendFileSync(this.logPath, JSON.stringify(entry) + '\n');
    } catch (err) {
      // A failed log write must never take the run down mid-session.
      console.error('[runlog] write failed:', err.message);
    }
    for (const fn of this.listeners) fn(entry);
    return entry;
  }

  onWrite(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  writeSnapshot(state) {
    try {
      const tmp = this.snapshotPath + '.tmp';
      // Written in full and flushed to the disk before it replaces the last
      // good copy, and that copy is kept as .bak: a power cut mid-write can no
      // longer leave the only snapshot empty (audit 2026-10-13, PER-03/PER-04).
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeSync(fd, JSON.stringify(state, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (fs.existsSync(this.snapshotPath)) {
        try { fs.copyFileSync(this.snapshotPath, this.snapshotPath + '.bak'); } catch { /* the new copy still lands */ }
      }
      fs.renameSync(tmp, this.snapshotPath);
      return true;
    } catch (err) {
      console.error('[snapshot] write failed:', err.message);
      return false;
    }
  }

  /**
   * The last good snapshot. An unreadable file is never silently treated as
   * "no run yet" — that started a fresh run over the live one and the next
   * save destroyed the evidence (PER-03). It falls back to the .bak copy,
   * sets the bad file aside under a dated name, and writes a log line.
   */
  readSnapshot() {
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!fs.existsSync(this.snapshotPath)) {
      return fs.existsSync(this.snapshotPath + '.bak') ? this.readBackup('missing') : null;
    }
    try {
      return read(this.snapshotPath);
    } catch (err) {
      console.error('[snapshot] read failed:', err.message);
      const aside = `${this.snapshotPath}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try { fs.renameSync(this.snapshotPath, aside); } catch { /* leave it where it is */ }
      this.write('snapshot_unreadable', { error: err.message, set_aside: path.basename(aside) });
      return this.readBackup('unreadable');
    }
  }

  readBackup(why) {
    const bak = this.snapshotPath + '.bak';
    try {
      if (!fs.existsSync(bak)) return null;
      const snap = JSON.parse(fs.readFileSync(bak, 'utf8'));
      console.error(`[snapshot] restored from the backup copy (${why})`);
      this.write('snapshot_restored_from_backup', { reason: why });
      return snap;
    } catch (err) {
      console.error('[snapshot] backup unreadable too:', err.message);
      return null;
    }
  }

  /** Full log text, for the facilitator's export_log button. */
  readAll() {
    try {
      return fs.existsSync(this.logPath) ? fs.readFileSync(this.logPath, 'utf8') : '';
    } catch {
      return '';
    }
  }

  /** Start a fresh run: the previous log is preserved under a dated name. */
  rotate(runId) {
    try {
      if (fs.existsSync(this.logPath)) {
        const dir = path.dirname(this.logPath);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.renameSync(this.logPath, path.join(dir, `runlog-${runId}-${stamp}.jsonl`));
      }
    } catch (err) {
      console.error('[runlog] rotate failed:', err.message);
    }
  }
}

module.exports = { RunLog };
