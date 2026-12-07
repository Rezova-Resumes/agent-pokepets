"use strict";
// Reads live T3 Code threads from T3's own state database, read-only.
// This covers every agent T3 runs (Claude, Codex, Kiro, …) without hooks, and gives the
// exact thread for click-to-open: t3code://threads/<environmentId>/<threadId>.

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");

const T3_HOME = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
const DB = path.join(T3_HOME, "userdata", "statev2.sqlite");
const ENV_FILE = path.join(T3_HOME, "userdata", "environment-id");

const ACTIVE = ["queued", "preparing", "starting", "running", "waiting"];

function buildQuery(recentMinutes) {
  const minutes = Math.max(1, Math.floor(Number(recentMinutes) || 60));
  return `
with latest as (
  select r.* from orchestration_v2_projection_runs r
  where r.ordinal = (select max(r2.ordinal) from orchestration_v2_projection_runs r2 where r2.thread_id = r.thread_id)
    and (r.status in (${ACTIVE.map((s) => `'${s}'`).join(",")})
         or r.completed_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${minutes} minutes'))
)
select l.thread_id as threadId, l.run_id as runId, l.provider, l.status,
  l.requested_at as requestedAt, l.completed_at as completedAt,
  t.title, p.title as project, p.workspace_root as cwd,
  json_extract(t.payload_json, '$.lineage.relationshipToParent') as relationship,
  json_extract(t.payload_json, '$.lineage.parentThreadId') as parentThreadId,
  l.provider_thread_id as providerThreadId,
  (select json_extract(e.payload_json, '$.lastVisitedAt') from orchestration_events e
     where e.aggregate_kind = 'thread' and e.stream_id = l.thread_id
       and e.event_type in ('thread.visited', 'thread.marked-unread')
     order by e.sequence desc limit 1) as lastVisitedAt,
  (select count(*) from orchestration_v2_projection_runtime_requests q
     where q.thread_id = l.thread_id and q.status != 'resolved') as pendingRequests,
  (select substr(json_extract(m.payload_json, '$.text'), 1, 280) from orchestration_v2_projection_messages m
     where m.thread_id = l.thread_id and m.role = 'assistant' order by m.updated_at desc limit 1) as lastMessage
from latest l
join orchestration_v2_projection_threads t on t.thread_id = l.thread_id
left join projection_projects p on p.project_id = t.project_id
where t.archived_at is null and t.deleted_at is null
order by coalesce(l.completed_at, l.requested_at) desc
limit 60`;
}

/** Collapses provider instance ids like "codex_518d…" to the agent name. */
function agentName(provider) {
  // ACP-hosted agents arrive as "acpRegistry_<agent>…", e.g. "acpRegistry_kiro_cli".
  const p = String(provider ?? "").toLowerCase().replace(/^acpregistry_/, "");
  for (const name of ["claude", "codex", "antigravity", "kiro", "cursor", "opencode", "grok", "gemini", "muse", "fx", "pi"]) {
    if (p.startsWith(name)) return name;
  }
  return p || "agent";
}

function mapStatus(row) {
  if (row.pendingRequests > 0 || row.status === "waiting") return "waiting";
  if (ACTIVE.includes(row.status)) return "working";
  if (row.status === "completed") return "ready";
  if (row.status === "failed") return "error";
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

function toSession(row, environmentId) {
  const status = mapStatus(row);
  const finishedAt = row.completedAt ? Date.parse(row.completedAt) : null;
  return {
    id: `t3:${row.threadId}`,
    source: "t3",
    agent: agentName(row.provider),
    title: row.title || "Untitled thread",
    project: row.project && row.project !== "No project" ? row.project : path.basename(row.cwd || "") || "",
    cwd: row.cwd || null,
    status,
    detail: plainText(row.lastMessage),
    startedAt: Date.parse(row.requestedAt) || Date.now(),
    updatedAt: Date.parse(row.completedAt || row.requestedAt) || Date.now(),
    finishedAt,
    seen: status === "ready" && Number.isFinite(finishedAt) && Date.parse(row.lastVisitedAt) >= finishedAt,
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
      ["-readonly", "-json", "-cmd", ".timeout 1500", uri, buildQuery(this.recentMinutes)],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        this.inFlight = false;
        if (err) {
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
