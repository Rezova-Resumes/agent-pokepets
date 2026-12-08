"use strict";
// Watches Claude Code and Codex transcripts and credits new token usage.
//
// "Start fresh": only usage with a timestamp at or after `installedAt` counts. Files last
// modified before install are marked dormant and skipped; if one grows later (a resumed
// session), it is parsed from the start so Codex's per-file state is correct, and only
// post-install records are credited.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { parseClaudeLine } = require("./claude");
const { parseCodexLine, initialState } = require("./codex");

const CHUNK = 4 * 1024 * 1024;
const DEDUPE_RETENTION_MS = 14 * 24 * 3600 * 1000;
const DAY_RETENTION = 45;

function defaultRoots() {
  const home = os.homedir();
  const claudeHome = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
  return [
    { provider: "claude", dir: path.join(claudeHome, "projects") },
    { provider: "codex", dir: path.join(codexHome, "sessions") },
  ];
}

/** T3 Code's total: fresh input + cache reads + cache writes + output (reasoning is inside output). */
const recordTokens = (t) => t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens;

function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function walkJsonl(dir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(p, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

class UsageTracker extends EventEmitter {
  /** @param {import('../store').JsonStore} store */
  constructor(store, { roots = defaultRoots(), now = Date.now } = {}) {
    super();
    this.store = store;
    this.roots = roots;
    this.now = now;
    const d = store.data;
    d.installedAt ??= now();
    d.files ??= {};
    d.seenKeys ??= {};
    d.totals ??= { lifetime: 0, byProvider: {}, byDay: {} };
    this.scanning = null;
    this.rescanQueued = false;
    this.watchers = [];
    this.interval = null;
  }

  get totals() {
    return this.store.data.totals;
  }

  start({ pollMs = 20_000 } = {}) {
    for (const root of this.roots) {
      try {
        const w = fs.watch(root.dir, { recursive: true }, () => this.scanSoon());
        w.on("error", () => {});
        this.watchers.push(w);
      } catch {}
    }
    this.interval = setInterval(() => this.scan(), pollMs);
    return this.scan();
  }

  stop() {
    this.watchers.forEach((w) => w.close());
    this.watchers = [];
    clearInterval(this.interval);
    clearTimeout(this.soonTimer);
    this.store.flush();
  }

  scanSoon() {
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => this.scan(), 750);
  }

  async scan() {
    if (this.scanning) {
      this.rescanQueued = true;
      return this.scanning;
    }
    this.scanning = this.#scanAll().finally(() => {
      this.scanning = null;
      if (this.rescanQueued) {
        this.rescanQueued = false;
        this.scan();
      }
    });
    return this.scanning;
  }

  async #scanAll() {
    const credited = [];
    for (const root of this.roots) {
      const files = await walkJsonl(root.dir);
      for (const file of files) {
        try {
          await this.#scanFile(file, root.provider, credited);
        } catch (err) {
          this.emit("error", err);
        }
      }
    }
    if (credited.length > 0) {
      this.#pruneDedupe();
      this.store.saveSoon();
      this.emit("usage", credited);
    }
    return credited;
  }

  async #scanFile(file, provider, credited) {
    const st = await fsp.stat(file);
    const files = this.store.data.files;
    const installedAt = this.store.data.installedAt;
    let entry = files[file];

    if (!entry) {
      if (st.mtimeMs < installedAt) {
        files[file] = { provider, offset: st.size, dormant: true };
        this.store.saveSoon();
        return;
      }
      entry = files[file] = { provider, offset: 0, dormant: false, lastTs: 0 };
    }
    if (st.size === entry.offset) return;
    let rereadCutoff = 0;
    if (st.size < entry.offset || entry.dormant) {
      // Rewritten or reopened: re-read from the start, crediting only records not seen before.
      rereadCutoff = entry.lastTs ?? 0;
      entry.offset = 0;
      entry.dormant = false;
      entry.state = undefined;
    }
    if (provider === "codex") entry.state ??= initialState();

    const fh = await fsp.open(file, "r");
    try {
      let pos = entry.offset;
      let carry = "";
      while (pos < st.size) {
        const len = Math.min(CHUNK, st.size - pos);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const text = carry + buf.toString("utf8", 0, bytesRead);
        const lastNl = text.lastIndexOf("\n");
        if (lastNl === -1) {
          carry = text;
          continue;
        }
        carry = text.slice(lastNl + 1);
        for (const rawLine of text.slice(0, lastNl).split("\n")) {
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line.length === 0) continue;
          const records = provider === "claude" ? parseClaudeLine(line) : parseCodexLine(line, entry.state);
          for (const r of records) this.#credit(entry, r, credited, rereadCutoff);
        }
      }
      // Only advance past complete lines; a partial last line is re-read next time.
      entry.offset = pos - Buffer.byteLength(carry, "utf8");
    } finally {
      await fh.close();
    }
    this.store.saveSoon();
  }

  #credit(entry, record, credited, rereadCutoff) {
    const d = this.store.data;
    if (record.timestampMs < d.installedAt) return;
    if (record.timestampMs <= rereadCutoff) return; // credited before this file was re-read
    if (record.dedupeKey) {
      if (d.seenKeys[record.dedupeKey]) return;
      d.seenKeys[record.dedupeKey] = record.timestampMs;
    }
    entry.lastTs = Math.max(entry.lastTs ?? 0, record.timestampMs);
    const tokens = recordTokens(record.totals);
    if (tokens <= 0) return;
    const t = d.totals;
    t.lifetime += tokens;
    t.byProvider[record.provider] = (t.byProvider[record.provider] ?? 0) + tokens;
    const day = localDay(record.timestampMs);
    const bucket = (t.byDay[day] ??= {});
    bucket[record.provider] = (bucket[record.provider] ?? 0) + tokens;
    credited.push({
      provider: record.provider,
      sessionId: record.sessionId,
      model: record.model,
      tokens,
      timestampMs: record.timestampMs,
    });
  }

  #pruneDedupe() {
    const cutoff = this.now() - DEDUPE_RETENTION_MS;
    const keys = this.store.data.seenKeys;
    for (const k in keys) if (keys[k] < cutoff) delete keys[k];
    const days = Object.keys(this.store.data.totals.byDay).sort();
    for (const day of days.slice(0, Math.max(0, days.length - DAY_RETENTION))) {
      delete this.store.data.totals.byDay[day];
    }
  }

  today() {
    return this.store.data.totals.byDay[localDay(this.now())] ?? {};
  }
}

module.exports = { UsageTracker, recordTokens, localDay };
