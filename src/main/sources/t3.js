"use strict";
// Reads live T3 Code threads from T3's own state database, read-only.
// This covers every agent T3 runs (Claude, Codex, Kiro, …) without hooks, and gives the
// exact thread for click-to-open: t3code://threads/<environmentId>/<threadId>.

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { failureDetail } = require("./usage-limit");

const T3_HOME = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
const DB = path.join(T3_HOME, "userdata", "statev2.sqlite");
const ENV_FILE = path.join(T3_HOME, "userdata", "environment-id");

const ACTIVE = ["queued", "preparing", "starting", "running", "waiting"];

function buildQuery(recentMinutes, { hasTurnItems = true } = {}) {
  const minutes = Math.max(1, Math.floor(Number(recentMinutes) || 60));
  const failureSelect = hasTurnItems
    ? `,
  (select json_object(
      'class', json_extract(i.payload_json, '$.failure.class'),
      'code', json_extract(i.payload_json, '$.failure.code'),
      'message', substr(json_extract(i.payload_json, '$.failure.message'), 1, 280),
      'retryable', json_extract(i.payload_json, '$.failure.retryable'),
      'resetAt', json_extract(i.payload_json, '$.failure.resetAt')
    ) from orchestration_v2_projection_turn_items i
     where i.thread_id = l.thread_id and i.run_id = l.run_id and i.type = 'error' and i.status = 'failed'
     order by i.updated_at desc, i.ordinal desc, i.turn_item_id desc limit 1) as failureJson`
    : "";
  return `
with latest as (
  select r.thread_id, r.run_id,
    r.provider as run_provider,
    coalesce(
      case when r.status in (${ACTIVE.map((s) => `'${s}'`).join(",")}) then nullif(r.provider, '') end,
      nullif(json_extract(t.payload_json, '$.modelSelection.instanceId'), ''),
      nullif(json_extract(t.payload_json, '$.providerInstanceId'), ''),
      r.provider
    ) as provider,
    r.provider_thread_id, r.status,
    r.requested_at, r.completed_at, t.title, t.project_id,
    json_extract(t.payload_json, '$.lineage.relationshipToParent') as relationship,
    json_extract(t.payload_json, '$.lineage.parentThreadId') as parentThreadId,
    (select count(*) from orchestration_v2_projection_runtime_requests q
       where q.thread_id = r.thread_id and q.status != 'resolved') as pendingRequests
  from orchestration_v2_projection_runs r
  join orchestration_v2_projection_threads t on t.thread_id = r.thread_id
  where r.ordinal = (select max(r2.ordinal) from orchestration_v2_projection_runs r2 where r2.thread_id = r.thread_id)
    and t.archived_at is null and t.deleted_at is null
), classified as (
  -- Match mapStatus: a failed run stays failed even if it still has a request.
  select latest.*,
    (status in (${ACTIVE.map((s) => `'${s}'`).join(",")})
      or (status is not 'failed' and pendingRequests > 0)) as isActive
  from latest
), recent as (
  select * from classified
  where isActive is not true
    and completed_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${minutes} minutes')
  order by completed_at desc
  limit 60
), visible as (
  select * from classified where isActive
  union all
  select * from recent
  union all
  -- A parent waiting on running subagents stays listed however long ago its own turn ended.
  select * from classified
  where isActive is not true and thread_id not in (select thread_id from recent)
    and thread_id in (select parentThreadId from classified where isActive and relationship = 'subagent')
)
select l.thread_id as threadId, l.run_id as runId, l.provider, l.run_provider as runProvider, l.status,
  l.requested_at as requestedAt, l.completed_at as completedAt,
  l.title, p.title as project, p.workspace_root as cwd,
  l.relationship, l.parentThreadId,
  l.provider_thread_id as providerThreadId,
  (select json_extract(e.payload_json, '$.lastVisitedAt') from orchestration_events e
     where e.aggregate_kind = 'thread' and e.stream_id = l.thread_id
       and e.event_type in ('thread.visited', 'thread.marked-unread')
     order by e.sequence desc limit 1) as lastVisitedAt,
  (select e.occurred_at from orchestration_events e
     where e.aggregate_kind = 'thread' and e.stream_id = l.thread_id
       and e.event_type in ('thread.visited', 'thread.marked-unread')
     order by e.sequence desc limit 1) as visitedAt,
  (select e.stream_id from orchestration_events e
     where e.aggregate_kind = 'thread' and e.event_type = 'thread.visited'
     order by e.sequence desc limit 1) as openThreadId,
  l.pendingRequests,
  (select substr(json_extract(m.payload_json, '$.text'), 1, 280) from orchestration_v2_projection_messages m
     where m.thread_id = l.thread_id and m.role = 'assistant' order by m.updated_at desc limit 1) as lastMessage${failureSelect}
from visible l
left join projection_projects p on p.project_id = l.project_id
order by coalesce(l.completed_at, l.requested_at) desc`;
}

const KNOWN_AGENTS = ["claude", "codex", "antigravity", "kiro", "cursor", "opencode", "grok", "gemini", "pi"];

function matchAgent(value) {
  const p = String(value ?? "").trim().toLowerCase();
  if (!p) return null;
  for (const name of KNOWN_AGENTS) {
    if (p.startsWith(name)) return name;
  }
  const tokens = p.split(/[^a-z0-9]+/).filter(Boolean);
  for (const name of KNOWN_AGENTS) {
    if (tokens.some((tok) => tok === name || (name.length > 2 && tok.startsWith(name)))) return name;
  }
  return null;
}

function providerFromThreadId(providerThreadId) {
  const match = /^provider-thread:provider:([^:]+):/i.exec(String(providerThreadId ?? ""));
  return match ? match[1] : null;
}

/** Collapses provider instance ids like "codex_518d…" or "acpRegistry_kiro_cli" to the agent name. */
function agentName(provider, providerThreadId = null) {
  const fromProvider = matchAgent(provider);
  if (fromProvider) return fromProvider;
  const fromThread = matchAgent(providerFromThreadId(providerThreadId));
  if (fromThread) return fromThread;
  const p = String(provider ?? "").trim().toLowerCase();
  return p || "agent";
}

function mapStatus(row) {
  if (row.status === "failed") return "error";
  if (row.pendingRequests > 0 || row.status === "waiting") return "waiting";
  if (ACTIVE.includes(row.status)) return "working";
  if (row.status === "completed") return "ready";
  return "stopped"; // cancelled / interrupted
}

/** Turns the start of a markdown message into one plain line for previews. */
function plainText(md) {
  if (!md) return null;
  const text = String(md)
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~>#|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

function parseFailure(row) {
  if (row.failure && typeof row.failure === "object") return row.failure;
  if (typeof row.failureJson !== "string" || !row.failureJson) return null;
  try {
    const parsed = JSON.parse(row.failureJson);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function toSession(row, environmentId) {
  const status = mapStatus(row);
  const finishedAt = row.completedAt ? Date.parse(row.completedAt) : null;
  const failure = status === "error" ? parseFailure(row) : null;
  const detail = status === "error"
    ? (failure ? failureDetail("t3", failure) : null)
    : plainText(row.lastMessage);
  const fallbackThreadId = !row.runProvider || row.provider === row.runProvider ? row.providerThreadId : null;
  return {
    id: `t3:${row.threadId}`,
    source: "t3",
    agent: agentName(row.provider, fallbackThreadId),
    title: row.title || "Untitled thread",
    project: row.project && row.project !== "No project" ? row.project : path.basename(row.cwd || "") || "",
    cwd: row.cwd || null,
    status,
    detail,
    startedAt: Date.parse(row.requestedAt) || Date.now(),
    updatedAt: Date.parse(row.completedAt || row.requestedAt) || Date.now(),
    finishedAt,
    // T3's own read state. It also marks a thread read when it finishes while open, even with
    // T3 in the background; T3ReadGuard (t3-read.js) checks that before a card is cleared.
    seen: status === "ready" && Number.isFinite(finishedAt) && Date.parse(row.lastVisitedAt) >= finishedAt,
    // When that visit happened, and whether this is the thread T3 has open now.
    visitedAt: Date.parse(row.visitedAt) || null,
    openInT3: row.openThreadId === row.threadId,
    subagent: row.relationship === "subagent",
    parentId: row.parentThreadId ? `t3:${row.parentThreadId}` : null,
    providerThreadId: row.providerThreadId || null,
    // A new run on the same thread is a new thing to review.
    reviewKey: `${row.runId}`,
    open: environmentId
      ? { kind: "url", url: `t3code://threads/${environmentId}/${row.threadId}` }
      : { kind: "app", bundleId: "com.t3tools.t3code" },
  };
}

class T3Source extends EventEmitter {
  constructor({ db = DB, envFile = ENV_FILE, recentMinutes = 60 } = {}) {
    super();
    this.db = db;
    this.envFile = envFile;
    this.recentMinutes = recentMinutes;
    this.sessions = [];
    this.available = false;
    this.timer = null;
    this.inFlight = false;
    this.hasTurnItems = true;
  }

  environmentId() {
    try {
      return fs.readFileSync(this.envFile, "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  start(intervalMs = 2000) {
    this.poll();
    this.timer = setInterval(() => this.poll(), intervalMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  poll() {
    if (this.inFlight) return;
    if (!fs.existsSync(this.db)) {
      this.#update([], false);
      return;
    }
    this.inFlight = true;
    const uri = `file:${this.db}?mode=ro`;
    execFile(
      "/usr/bin/sqlite3",
      ["-readonly", "-json", "-cmd", ".timeout 1500", uri, buildQuery(this.recentMinutes, { hasTurnItems: this.hasTurnItems })],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        this.inFlight = false;
        if (err) {
          if (this.hasTurnItems && /no such table:\s*orchestration_v2_projection_turn_items/i.test(`${err.message}\n${stderr ?? ""}`)) {
            this.hasTurnItems = false;
            this.poll();
            return;
          }
          this.emit("error", err);
          return; // keep the last good list on a transient error (e.g. database busy)
        }
        let rows = [];
        try {
          rows = stdout.trim() ? JSON.parse(stdout) : [];
        } catch (e) {
          this.emit("error", e);
          return;
        }
        const env = this.environmentId();
        this.#update(rows.map((r) => toSession(r, env)), true);
      },
    );
  }

  #update(sessions, available) {
    const changed = available !== this.available || JSON.stringify(sessions) !== JSON.stringify(this.sessions);
    this.sessions = sessions;
    this.available = available;
    if (changed) this.emit("change", sessions);
  }
}

module.exports = { T3Source, toSession, mapStatus, agentName, buildQuery, plainText };
