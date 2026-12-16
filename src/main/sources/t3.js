"use strict";
// Reads live T3 Code threads from T3's own state database, read-only.
// This covers every agent T3 runs (Claude, Codex, Kiro, …) without hooks, and gives the
// exact thread for click-to-open: t3code://threads/<environmentId>/<threadId>.

const { execFile } = require("node:child_process");
const { readSqlite } = require("./sqlite");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { failureDetail } = require("./usage-limit");

const T3_HOME = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
const DB = path.join(T3_HOME, "userdata", "statev2.sqlite");
const ENV_FILE = path.join(T3_HOME, "userdata", "environment-id");

const ACTIVE = ["queued", "preparing", "starting", "running", "waiting"];
const baseName = (p) => String(p || "").split(/[/\\]/).filter(Boolean).pop() || "";
// Read marks, by T3 version: `thread.visited` (until late 2026), then `thread.visit-recorded`.
// `thread.marked-unread` moves the read mark back without being a visit.
const VISIT_EVENTS = ["thread.visited", "thread.visit-recorded"];
const READ_EVENTS = [...VISIT_EVENTS, "thread.marked-unread"];
const sqlList = (values) => values.map((v) => `'${v}'`).join(",");

// The thread's settled state is T3's `settledOverride`: 'settled' (the user settled it, or T3
// auto-settled it), 'active' (un-settled or pinned) or null (never set, or reset by a new turn).
// Older T3 builds stored `true` for settled. T3 clears it whenever a new turn starts, and a run
// requested after `settledAt` is new work even if the projection hasn't caught up yet.
const SETTLED_SQL = `(coalesce(settledOverride in ('settled', 1), 0)
      and not coalesce(julianday(requested_at) > julianday(settledAt), 0))`;

function buildQuery(recentMinutes, { hasTurnItems = true } = {}) {
  const minutes = Math.max(1, Math.floor(Number(recentMinutes) || 60));
  // Parent turn items survive the child being read, auto-settled or aged out of recent.
  // Only read identifiers and status for this exact run, never the worker prompt/result.
  const turnSelect = hasTurnItems
    ? `,
  (select json_object(
      'class', json_extract(i.payload_json, '$.failure.class'),
      'code', json_extract(i.payload_json, '$.failure.code'),
      'message', substr(json_extract(i.payload_json, '$.failure.message'), 1, 280),
      'retryable', json_extract(i.payload_json, '$.failure.retryable'),
      'resetAt', json_extract(i.payload_json, '$.failure.resetAt')
    ) from orchestration_v2_projection_turn_items i
     where i.thread_id = l.thread_id and i.run_id = l.run_id and i.type = 'error' and i.status = 'failed'
     order by i.updated_at desc, i.ordinal desc, i.turn_item_id desc limit 1) as failureJson,
  (select json_group_array(json_object(
      'child', json_extract(i.payload_json, '$.childThreadId'),
      'status', i.status,
      'native', json_extract(i.payload_json, '$.origin') = 'provider_native',
      'at', i.updated_at,
      -- A settled child is done with, so its failure no longer needs you.
      'settled', (select coalesce(json_extract(c.payload_json, '$.settledOverride') in ('settled', 1), 0)
        from orchestration_v2_projection_threads c where c.thread_id = json_extract(i.payload_json, '$.childThreadId'))
    )) from (
      select status, updated_at, payload_json from orchestration_v2_projection_turn_items
      where thread_id = l.thread_id and run_id = l.run_id and type = 'subagent' and json_valid(payload_json)
      order by ordinal, turn_item_id
    ) i) as workersJson`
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
    json_extract(t.payload_json, '$.settledOverride') as settledOverride,
    json_extract(t.payload_json, '$.settledAt') as settledAt,
    json_type(t.payload_json, '$.lastVisitedAt') as projectedLastVisitedType,
    json_extract(t.payload_json, '$.lastVisitedAt') as projectedLastVisitedAt,
    -- Only 'pending' is open: T3 marks the rest resolved, expired or cancelled (settling a
    -- thread cancels its requests), and those must not count as asking for you forever.
    (select count(*) from orchestration_v2_projection_runtime_requests q
       where q.thread_id = r.thread_id and q.status = 'pending') as pendingRequests
  from orchestration_v2_projection_runs r
  join orchestration_v2_projection_threads t on t.thread_id = r.thread_id
  where r.ordinal = (select max(r2.ordinal) from orchestration_v2_projection_runs r2 where r2.thread_id = r.thread_id)
    and t.archived_at is null and t.deleted_at is null
), classified as (
  -- Match mapStatus: a failed run stays failed even if it still has a request. Settled
  -- threads are excluded altogether so they neither show up nor crowd out recent completions.
  select latest.*,
    (status in (${ACTIVE.map((s) => `'${s}'`).join(",")})
      or (status is not 'failed' and pendingRequests > 0)) as isActive
  from latest
  where not ${SETTLED_SQL}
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
  -- A settled parent is intentionally absent. Keep its children grouped out of sight
  -- when subagent cards are hidden, unlike workers whose parent simply disappeared.
  case when l.relationship = 'subagent' then l.parentThreadId in (
    select thread_id from latest where ${SETTLED_SQL}
  ) end as parentSettled,
  l.provider_thread_id as providerThreadId,
  l.settledOverride, l.settledAt,
  -- The thread projection holds T3's read mark (including explicit null when marked unread);
  -- older builds without the field in payload_json fall back to the events.
  case when l.projectedLastVisitedType is not null then l.projectedLastVisitedAt
    else (select json_extract(e.payload_json, '$.lastVisitedAt') from orchestration_events e
       where e.aggregate_kind = 'thread' and e.stream_id = l.thread_id
         and e.event_type in (${sqlList(READ_EVENTS)})
       order by e.sequence desc limit 1)
  end as lastVisitedAt,
  -- When the read mark last moved. The payload's lastVisitedAt is clamped to the thread's last
  -- activity, so the event time is the one that says when the visit happened.
  (select e.occurred_at from orchestration_events e
     where e.aggregate_kind = 'thread' and e.stream_id = l.thread_id
       and e.event_type in (${sqlList(READ_EVENTS)})
     order by e.sequence desc limit 1) as visitedAt,
  (select e.stream_id from orchestration_events e
     where e.aggregate_kind = 'thread' and e.event_type in (${sqlList(VISIT_EVENTS)})
     order by e.sequence desc limit 1) as openThreadId,
  l.pendingRequests,
  (select substr(json_extract(m.payload_json, '$.text'), 1, 280) from orchestration_v2_projection_messages m
     where m.thread_id = l.thread_id and m.role = 'assistant' order by m.updated_at desc limit 1) as lastMessage${turnSelect}
from visible l
left join projection_projects p on p.project_id = l.project_id
order by coalesce(l.completed_at, l.requested_at) desc`;
}

const KNOWN_AGENTS = ["claude", "codex", "antigravity", "kiro", "cursor", "opencode", "grok", "gemini", "pi", "junie", "devin", "muse", "fx"];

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

/** Whether the user (or T3's auto-settle) settled the thread, as SETTLED_SQL decides it. */
function isSettled(row) {
  const override = row.settledOverride;
  if (override !== "settled" && override !== 1 && override !== true) return false;
  // A run requested after the thread was settled is new work, whatever the projection says.
  return !(Date.parse(row.requestedAt) > Date.parse(row.settledAt));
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
    project: row.project && row.project !== "No project" ? row.project : baseName(row.cwd),
    cwd: row.cwd || null,
    status,
    detail,
    startedAt: Date.parse(row.requestedAt) || Date.now(),
    updatedAt: Date.parse(row.completedAt || row.requestedAt) || Date.now(),
    finishedAt,
    // T3's own read state, for finished and failed runs alike: opening the thread in T3 shows
    // you either. Older T3 builds also mark a thread read when it finishes while open, even with
    // T3 in the background; T3ReadGuard (t3-read.js) checks that before a card is cleared.
    seen: (status === "ready" || status === "error") && Number.isFinite(finishedAt) && Date.parse(row.lastVisitedAt) >= finishedAt,
    // When that visit happened, and whether this is the thread T3 has open now.
    visitedAt: Date.parse(row.visitedAt) || null,
    openInT3: row.openThreadId === row.threadId,
    // Settled in T3: done with, whatever the run or read state says. mergeSessions drops it.
    settled: isSettled(row),
    runWorkers: row.workersJson ? JSON.parse(row.workersJson) : [],
    subagent: row.relationship === "subagent",
    parentId: row.parentThreadId ? `t3:${row.parentThreadId}` : null,
    parentSettled: !!row.parentSettled,
    providerThreadId: row.providerThreadId || null,
    // A new run on the same thread is a new thing to review.
    reviewKey: `${row.runId}`,
    open: environmentId
      ? { kind: "url", url: `t3code://threads/${environmentId}/${row.threadId}` }
      : { kind: "app", bundleId: "com.t3tools.t3code", winProcess: ["T3 Code (Beta)", "T3 Code"] },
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
    if (process.platform !== "darwin") {
      this.#pollNativeSqlite();
      return;
    }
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

  #pollNativeSqlite() {
    try {
      const rows = readSqlite(this.db, buildQuery(this.recentMinutes, { hasTurnItems: this.hasTurnItems }));
      const env = this.environmentId();
      this.#update(rows.map((row) => toSession(row, env)), true);
    } catch (err) {
      if (this.hasTurnItems && /no such table:\s*orchestration_v2_projection_turn_items/i.test(err.message)) {
        this.hasTurnItems = false;
        this.inFlight = false;
        this.poll();
      } else {
        this.emit("error", err);
      }
    } finally {
      this.inFlight = false;
    }
  }

  #update(sessions, available) {
    const changed = available !== this.available || JSON.stringify(sessions) !== JSON.stringify(this.sessions);
    this.sessions = sessions;
    this.available = available;
    if (changed) this.emit("change", sessions);
  }
}

module.exports = { T3Source, toSession, mapStatus, agentName, buildQuery, plainText, isSettled };
