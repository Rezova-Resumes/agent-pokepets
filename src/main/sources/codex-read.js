"use strict";
// The Desktop app's local read receipts. This schema is internal to Codex, so
// an absent or unreadable database leaves PokéPets' manual review behavior in place.
const { execFile } = require("node:child_process");
const { EventEmitter } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { readSqlite } = require("./sqlite");
const { CODEX_THREAD_ID } = require("./hooks");

const DB = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "state_5.sqlite");

class CodexReadSource extends EventEmitter {
  constructor({ sessions, db = DB }) {
    super();
    this.sessions = sessions;
    this.db = db;
    this.receipts = new Map();
    this.inFlight = null;
    this.timer = null;
    this.stopped = false;
  }

  start(intervalMs = 2000) {
    this.stopped = false;
    this.poll();
    this.timer = setInterval(() => this.poll(), intervalMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.inFlight?.kill();
  }

  hasRead(s) {
    return Boolean(s.codexThreadId && s.completedTurnId && this.receipts.get(s.codexThreadId) === s.completedTurnId);
  }

  poll() {
    if (this.stopped || this.inFlight) return;
    const ids = this.sessions()
      .filter((s) => s.status === "ready" && s.completedTurnId && CODEX_THREAD_ID.test(s.codexThreadId ?? ""))
      .map((s) => s.codexThreadId);
    if (!ids.length) {
      this.#update([]);
      return;
    }
    // Interpolate only UUID-shaped thread IDs. Reply and transcript contents stay in Codex.
    const filter = [...new Set(ids)].map((id) => `'${id}'`).join(", ");
    const sql = `select thread_id, last_published_turn from thread_read_receipts
      where thread_id in (${filter}) and first_unread_turn is null and last_published_turn is not null`;
    if (process.platform !== "darwin") {
      let rows;
      try {
        rows = readSqlite(this.db, sql);
      } catch {
        rows = [];
      }
      this.#update(rows);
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
        this.#update(rows);
      });
  }

  #update(rows) {
    const next = new Map(rows.map((r) => [r.thread_id, r.last_published_turn]));
    if (next.size === this.receipts.size && [...next].every(([id, turn]) => this.receipts.get(id) === turn)) return;
    this.receipts = next;
    this.emit("change");
  }
}

module.exports = { CodexReadSource };
