"use strict";
// Watches Claude Code, Codex, Antigravity, and Kiro transcripts and credits new token usage.
//
// "Start fresh": only usage with a timestamp at or after `installedAt` counts. Files last
// modified before install are marked dormant and skipped; if one grows later (a resumed
// session), it is parsed from the start so per-file state is correct, and only
// post-install records are credited.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { parseClaudeLine } = require("./claude");
const { parseCodexLine, initialState } = require("./codex");
const { parseAntigravityLine, sessionIdFromPath } = require("./antigravity");
const { parseKiroLine, initialKiroState } = require("./kiro");

const CHUNK = 4 * 1024 * 1024;
const DEDUPE_RETENTION_MS = 14 * 24 * 3600 * 1000;
const DAY_RETENTION = 45;

function defaultRoots() {
  const home = os.homedir();
  const claudeHome = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const t3Home = process.env.T3CODE_HOME?.trim() || path.join(home, ".t3");
  return [
    { provider: "claude", dir: path.join(claudeHome, "projects") },
    { provider: "codex", dir: path.join(home, ".codex", "sessions") },
    { provider: "antigravity", dir: path.join(home, ".gemini", "antigravity", "brain") },
    { provider: "antigravity", dir: path.join(home, ".gemini", "antigravity-cli", "brain") },
    { provider: "antigravity", dir: path.join(t3Home, "userdata", "providers", "antigravity"), layout: "t3-acp" },
    { provider: "kiro", dir: path.join(home, ".kiro", "sessions") },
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

async function isFile(filePath) {
  try {
    return (await fsp.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Antigravity stores each session under `<brain>/<id>/.system_generated/logs/transcript.jsonl`
 * alongside a sibling `transcript_full.jsonl` and large `steps/`/`chunks/` folders. Target only
 * `transcript.jsonl` directly so we never double-count or traverse unrelated directories.
 */
async function findAntigravityBrainTranscripts(brainDir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(brainDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const convDir = path.join(brainDir, e.name);
    const primary = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
    if (await isFile(primary)) {
      out.push(primary);
      continue;
    }
    const fallback = path.join(convDir, "transcript.jsonl");
    if (await isFile(fallback)) out.push(fallback);
  }
  return out;
}

async function findT3AntigravityBrainDirs(rootDir) {
  let entries;
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const brainDirs = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    brainDirs.push(path.join(rootDir, e.name, "antigravity-acp", "brain"));
  }
  return brainDirs;
}

/** Kiro stores transcripts at `~/.kiro/sessions/<workspace-hash>/<session-id>/messages.jsonl`. */
async function findKiroSessionTranscripts(rootDir, out = []) {
  let workspaces;
  try {
    workspaces = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue;
    const wsDir = path.join(rootDir, ws.name);
    let sessions;
    try {
      sessions = await fsp.readdir(wsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const messages = path.join(wsDir, s.name, "messages.jsonl");
      if (await isFile(messages)) out.push(messages);
    }
  }
  return out;
}

async function findRootFiles(root) {
  if (root.provider === "kiro") return findKiroSessionTranscripts(root.dir);
  if (root.provider !== "antigravity") return walkJsonl(root.dir);
  if (root.layout === "t3-acp") {
    const out = [];
    for (const brainDir of await findT3AntigravityBrainDirs(root.dir)) {
      await findAntigravityBrainTranscripts(brainDir, out);
    }
    return out;
  }
  return findAntigravityBrainTranscripts(root.dir);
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
    this.watchedDirs = new Set();
    this.started = false;
    this.interval = null;
  }

  get totals() {
    return this.store.data.totals;
  }

  #watchDir(dir, recursive) {
    const key = `${recursive ? "r" : "n"}:${dir}`;
    if (this.watchedDirs.has(key)) return;
    try {
      const w = fs.watch(dir, { recursive }, () => this.scanSoon());
      w.on("error", () => {});
      this.watchers.push(w);
      this.watchedDirs.add(key);
    } catch {}
  }

  async #ensureWatchers() {
    if (!this.started) return;
    for (const root of this.roots) {
      if (root.provider === "antigravity" && root.layout === "t3-acp") {
        // Watch only the top-level provider dir (non-recursively) and each `<hash>/antigravity-acp/brain`
        // recursively, never `antigravity-acp/worktrees/`.
        this.#watchDir(root.dir, false);
        for (const brainDir of await findT3AntigravityBrainDirs(root.dir)) {
          this.#watchDir(brainDir, true);
        }
      } else {
        this.#watchDir(root.dir, true);
      }
    }
  }

  start({ pollMs = 20_000 } = {}) {
    this.started = true;
    this.interval = setInterval(() => this.scan(), pollMs);
    return this.scan();
  }

  stop() {
    this.started = false;
    this.watchers.forEach((w) => w.close());
    this.watchers = [];
    this.watchedDirs.clear();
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
    await this.#ensureWatchers();
    const credited = [];
    for (const root of this.roots) {
      const files = await findRootFiles(root);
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
    else if (provider === "kiro") entry.state ??= initialKiroState(file);
    const sessionId = provider === "antigravity" ? sessionIdFromPath(file) : "";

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
        for (const line of text.slice(0, lastNl).split("\n")) {
          if (line.length === 0) continue;
          const records =
            provider === "claude"
              ? parseClaudeLine(line)
              : provider === "codex"
                ? parseCodexLine(line, entry.state)
                : provider === "kiro"
                  ? parseKiroLine(line, entry.state)
                  : parseAntigravityLine(line, sessionId);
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
