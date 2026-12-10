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
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { t3Home } = require("../t3/server");
const { parseClaudeLine } = require("./claude");
const { parseCodexLine, initialState } = require("./codex");
const { parseAntigravityLine, sessionIdFromPath } = require("./antigravity");
const { parseKiroLine, initialKiroState } = require("./kiro");

const CHUNK = 4 * 1024 * 1024;
const DEDUPE_RETENTION_MS = 14 * 24 * 3600 * 1000;
const DAY_RETENTION = 45;

function defaultRoots(home, claudeConfigDir, t3Dir, codexConfigDir) {
  const claudeHome = claudeConfigDir?.trim() || path.join(home, ".claude");
  return [
    { provider: "claude", dir: path.join(claudeHome, "projects") },
    { provider: "codex", dir: path.join(codexConfigDir?.trim() || path.join(home, ".codex"), "sessions") },
    { provider: "antigravity", dir: path.join(home, ".gemini", "antigravity", "brain") },
    { provider: "antigravity", dir: path.join(home, ".gemini", "antigravity-cli", "brain") },
    { provider: "antigravity", dir: path.join(t3Dir, "userdata", "providers", "antigravity"), layout: "t3-acp" },
    { provider: "kiro", dir: path.join(home, ".kiro", "sessions") },
  ];
}

async function t3CodexRoots(providerDir) {
  if (!providerDir) return [];
  const entries = await fsp.readdir(providerDir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => ({
    provider: "codex",
    dir: path.join(providerDir, entry.name, "shadow", "sessions"),
    rolloutOnly: true,
  }));
}

/** T3 Code's total: fresh input + cache reads + cache writes + output (reasoning is inside output). */
const recordTokens = (t) => t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens;

function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function walkJsonl(dir, rolloutOnly, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(p, rolloutOnly, out);
    else if (e.isFile() && e.name.endsWith(".jsonl") && (!rolloutOnly || e.name.startsWith("rollout-"))) out.push(p);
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
  if (root.provider !== "antigravity") return walkJsonl(root.dir, root.rolloutOnly);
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
  /** applyCredit must synchronously save the game receipt or throw. */
  constructor(store, { roots, home = os.homedir(), env = process.env, now = Date.now, applyCredit } = {}) {
    super();
    this.store = store;
    const t3Dir = t3Home({ T3CODE_HOME: env.T3CODE_HOME?.trim() }, home);
    this.roots = roots ?? defaultRoots(home, env.CLAUDE_CONFIG_DIR, t3Dir, env.CODEX_HOME);
    this.t3CodexDir = roots ? null : path.join(t3Dir, "userdata", "providers", "codex");
    this.now = now;
    this.applyCredit = applyCredit;
    const d = store.data;
    this.needsBaselineSave = d.installedAt == null || d.legacyCodexCutoffs == null;
    d.installedAt ??= now();
    d.files ??= {};
    d.seenKeys ??= {};
    d.totals ??= { lifetime: 0, byProvider: {}, byDay: {} };
    if (d.legacyCodexCutoffs == null) {
      // Old files have offsets and a last credited timestamp but no record IDs.
      // Use those checkpoints only when a copy of an old session is newly discovered.
      const cutoffs = new Map();
      for (const entry of Object.values(d.files)) {
        const id = entry.state?.sessionId;
        if (entry.provider === "codex" && id && entry.lastTs > 0) {
          cutoffs.set(id, Math.max(cutoffs.get(id) ?? 0, entry.lastTs));
        }
      }
      d.legacyCodexCutoffs = Object.fromEntries(cutoffs);
    }
    this.scanning = null;
    this.rescanQueued = false;
    this.stopped = false;
    this.watchers = [];
    this.watchedDirs = new Set();
    this.started = false;
    this.interval = null;
  }

  get totals() {
    return this.store.data.totals;
  }

  #watchDir(dir, recursive) {
    if (!this.started) return;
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
    this.stopped = false;
    this.interval = setInterval(() => this.scan(), pollMs);
    return this.scan();
  }

  stop() {
    this.started = false;
    this.stopped = true;
    this.rescanQueued = false;
    this.watchers.forEach((w) => w.close());
    this.watchers = [];
    this.watchedDirs.clear();
    clearInterval(this.interval);
    clearTimeout(this.soonTimer);
  }

  scanSoon() {
    if (this.stopped) return;
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => this.scan(), 750);
  }

  async scan() {
    if (this.stopped) return [];
    if (this.scanning) {
      this.rescanQueued = true;
      return this.scanning;
    }
    this.scanning = this.#scanAll().catch((err) => {
      this.emit("error", err);
      return [];
    }).finally(() => {
      this.scanning = null;
      if (this.rescanQueued) {
        this.rescanQueued = false;
        this.scan();
      }
    });
    return this.scanning;
  }

  async #scanAll() {
    if (this.needsBaselineSave) {
      // Preserve the install cutoff even if the app quits during its very first scan.
      this.store.save();
      this.needsBaselineSave = false;
    }
    if (this.store.data.gameCredit) this.applyCredit?.(this.store.data.gameCredit);
    await this.#ensureWatchers();
    if (this.stopped) return [];

    const draft = structuredClone(this.store.data);
    const credited = [];
    let changed = false;
    // Discover new T3 Codex instances on each poll without watching the T3 home.
    const roots = [...this.roots, ...await t3CodexRoots(this.t3CodexDir)];
    const visited = new Set();
    for (const root of roots) {
      if (this.stopped) return [];
      // T3 can symlink sessions back to the native Codex directory. Native roots go
      // first so their per-file paths and existing offsets are retained.
      const realDir = await fsp.realpath(root.dir).catch(() => null);
      if (!realDir) continue;
      const rootKey = `${root.provider}:${realDir}`;
      if (visited.has(rootKey)) continue;
      visited.add(rootKey);
      const files = await findRootFiles(root.rolloutOnly ? { ...root, dir: realDir } : root);
      for (const file of files) {
        if (this.stopped) return [];
        try {
          if (await this.#scanFile(draft, file, root.provider, credited)) changed = true;
        } catch (err) {
          this.emit("error", err);
        }
      }
    }
    if (this.stopped || !changed) return [];
    if (credited.length > 0) {
      this.#pruneDedupe(draft);
      if (this.applyCredit) {
        draft.gameCredit = { id: randomUUID(), tokens: credited.reduce((sum, record) => sum + record.tokens, 0) };
      }
    }
    // There are no awaits between publishing a scan checkpoint and applying its
    // credit. The previous receipt is retained until a new batch can replace it.
    this.store.save(draft);
    if (credited.length > 0) {
      this.applyCredit?.(draft.gameCredit);
      this.emit("usage", credited);
    }
    return credited;
  }

  async #scanFile(draft, file, provider, credited) {
    const st = await fsp.stat(file);
    if (this.stopped) return false;
    const previous = draft.files[file];
    if (!previous && st.mtimeMs < draft.installedAt) {
      draft.files[file] = { provider, offset: st.size, dormant: true };
      return true;
    }
    if (st.size === previous?.offset) return false;
    const entry = previous ? structuredClone(previous) : { provider, offset: 0, dormant: false, lastTs: 0 };
    const knownSession = entry.state?.sessionId;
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

    // Keep this file separate until the read and close succeed. A retry must see
    // the previous offset, parser state and totals if any part of the read failed.
    const records = [];
    const fh = await fsp.open(file, "r");
    try {
      let pos = entry.offset;
      let carry = "";
      while (pos < st.size && !this.stopped) {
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
          const parsed =
            provider === "claude"
              ? parseClaudeLine(line)
              : provider === "codex"
                ? parseCodexLine(line, entry.state)
                : provider === "kiro"
                  ? parseKiroLine(line, entry.state)
                  : parseAntigravityLine(line, sessionId);
          for (const record of parsed) records.push(record);
        }
      }
      // Only advance past complete lines; a partial last line is re-read next time.
      entry.offset = pos - Buffer.byteLength(carry, "utf8");
    } finally {
      await fh.close();
    }
    if (this.stopped) return false;
    const id = entry.state?.sessionId;
    if (id && entry.legacyCutoff == null) {
      const cutoffs = draft.legacyCodexCutoffs;
      entry.legacyCutoff = !knownSession && Object.hasOwn(cutoffs, id) ? cutoffs[id] : 0;
    }
    const cutoff = Math.max(rereadCutoff, entry.legacyCutoff ?? 0);
    for (const record of records) this.#credit(draft, entry, record, credited, cutoff);
    draft.files[file] = entry;
    return true;
  }

  #credit(d, entry, record, credited, rereadCutoff) {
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
    // Tokens per local hour, for the Trainer card's busiest hours.
    const hours = ((t.byHour ??= {})[day] ??= new Array(24).fill(0));
    hours[new Date(record.timestampMs).getHours()] += tokens;
    credited.push({
      provider: record.provider,
      sessionId: record.sessionId,
      model: record.model,
      tokens,
      timestampMs: record.timestampMs,
    });
  }

  #pruneDedupe(draft) {
    const cutoff = this.now() - DEDUPE_RETENTION_MS;
    const keys = draft.seenKeys;
    // A Codex rollout can be copied into another home long after it was first scanned.
    for (const k in keys) if (!k.startsWith("codex:") && keys[k] < cutoff) delete keys[k];
    const days = Object.keys(draft.totals.byDay).sort();
    for (const day of days.slice(0, Math.max(0, days.length - DAY_RETENTION))) {
      delete draft.totals.byDay[day];
    }
    const hourDays = Object.keys(draft.totals.byHour ?? {}).sort();
    for (const day of hourDays.slice(0, Math.max(0, hourDays.length - DAY_RETENTION))) {
      delete draft.totals.byHour[day];
    }
  }

  today() {
    return this.store.data.totals.byDay[localDay(this.now())] ?? {};
  }
}

module.exports = { UsageTracker, recordTokens, localDay };
