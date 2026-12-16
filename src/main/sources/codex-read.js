"use strict";
// The Desktop app's local read receipts. This schema is internal to Codex, so
// an absent or unreadable database leaves PokéPets' manual review behavior in place.
const { execFile } = require("node:child_process");
const { EventEmitter } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { readSqlite } = require("./sqlite");
const { CODEX_THREAD_ID, CODEX_DESKTOP_BUNDLE_ID } = require("./hooks");

const DB = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "state_5.sqlite");

function canCheck(s) {
  return s.status === "ready" && s.completedTurnId && CODEX_THREAD_ID.test(s.codexThreadId ?? "");
}

class CodexReadSource extends EventEmitter {
  constructor({ sessions, db = DB, frontApp = null }) {
    super();
    this.sessions = sessions;
    this.db = db;
    this.frontApp = frontApp;
    this.receipts = new Map();
    this.pending = new Set(); // threads whose current receipt appeared in the background
    this.inFlight = null;
    this.timer = null;
    this.stopped = false;
  }

  start(intervalMs = 2000) {
    this.stopped = false;
    // Receipts already present at launch may have been read before sampling started.
    this.poll({ startup: true });
    this.timer = setInterval(() => this.poll(), intervalMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.inFlight?.kill();
  }

  hasRead(s) {
    return Boolean(s.completedTurnId && this.receipts.get(s.codexThreadId) === s.completedTurnId && !this.pending.has(s.codexThreadId));
  }

  needsFrontApp(visible) {
    return Boolean(this.frontApp && visible.some(canCheck));
  }

  // Codex exposes no active thread. Returning to the app releases all held receipts.
  releasePending() {
    if (!this.pending.size || this.frontApp.current() !== CODEX_DESKTOP_BUNDLE_ID) return false;
    this.pending.clear();
    return true;
  }

  poll({ startup = false } = {}) {
    if (this.stopped || this.inFlight) return;
    const turns = new Map(this.sessions().filter(canCheck).map((s) => [s.codexThreadId, s.completedTurnId]));
    if (!turns.size) {
      this.#update([]);
      return;
    }
    // A Stop hook can start sampling just before this poll. Retry next poll
    // instead of treating the first sample still in flight as unknown focus.
    if (!startup && this.frontApp?.inFlight && this.frontApp.current() === undefined) return;
    // Interpolate only UUID-shaped thread IDs. Reply and transcript contents stay in Codex.
    const filter = [...turns.keys()].map((id) => `'${id}'`).join(", ");
    const sql = `select thread_id, last_published_turn from thread_read_receipts
      where thread_id in (${filter}) and first_unread_turn is null and last_published_turn is not null`;
    if (process.platform !== "darwin") {
      let rows;
      try {
        rows = readSqlite(this.db, sql);
      } catch {
        rows = [];
      }
      this.#update(rows, turns, startup);
      return;
    }
    this.inFlight = execFile("/usr/bin/sqlite3", ["-readonly", "-json", "-cmd", ".timeout 1000", this.db, sql],
      { timeout: 2500, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        this.inFlight = null;
        if (this.stopped) return;
        if (err) {
          this.#update([]);
          return;
        }
        let rows;
        try {
          rows = stdout.trim() ? JSON.parse(stdout) : [];
        } catch {
          rows = [];
        }
        this.#update(rows, turns, startup);
      });
  }

  #update(rows, turns, startup) {
    const next = new Map();
    for (const { thread_id: id, last_published_turn: turn } of rows) {
      if (turns.get(id) === turn) next.set(id, turn);
    }
    if (next.size === this.receipts.size && [...next].every(([id, turn]) => this.receipts.get(id) === turn)) return;
    // Receipts have no timestamp. Judge each new matching turn once, at detection.
    // A missing sample trusts a new receipt, but cannot release a known background read.
    const front = this.frontApp?.current();
    for (const id of this.pending) if (next.get(id) !== this.receipts.get(id)) this.pending.delete(id);
    if (!startup && front && front !== CODEX_DESKTOP_BUNDLE_ID) {
      for (const [id, turn] of next) if (this.receipts.get(id) !== turn) this.pending.add(id);
    }
    this.receipts = next;
    this.emit("change");
  }
}

module.exports = { CodexReadSource };
