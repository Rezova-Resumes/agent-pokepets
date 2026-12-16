"use strict";
// Merges T3 threads and terminal hook sessions into one list, like ChatGPT pets' overlay:
// working, waiting for you, or ready for review. A finished session stays until you open or
// dismiss it, its source marks that completion read, or the retention window passes.
// A T3 thread that ended its turn while its subagent threads still run isn't finished: it
// shows as working (or waiting, if a hidden subagent needs you) until they're done.
// A thread settled in T3 is done with: it gets no card, even with a stale request or an
// unread finish, and as a subagent it holds nothing open. Un-settling it, or a new turn on
// it, brings back the usual rules.
//
// Priority matches ChatGPT pets: needs input, then failed, then ready, then running.
const ORDER = { waiting: 0, error: 1, ready: 2, working: 3, idle: 4 };

// Live threads determine whether the parent stays open. Run items supply outcomes
// even after T3 removes a child from the visible list. A retry replaces its old result.
// A failure you've seen (its child settled, or the parent looked at since: `seenAt`) leaves
// the count, as if it had been cancelled.
function workerProgress(items, children, activeCount, seenAt = 0) {
  const waiting = children.filter((c) => c.status === "waiting").length;
  const workers = new Map();
  let known = activeCount === children.length;
  for (const item of items) {
    if (item.child) workers.set(`t3:${item.child}`, item);
    else known = false;
  }
  // Live children can outlast the run that launched them. If any worker (including
  // a hook-only one) can't be tied to this run, fall back to the active count.
  for (const child of children) {
    if (!workers.delete(child.id)) known = false;
  }
  let done = 0;
  let failed = 0;
  let nativeActive = 0;
  for (const { status, native, at, settled } of workers.values()) {
    if (status === "failed" && (settled || Date.parse(at) <= seenAt)) continue;
    if (status === "completed") done++;
    else if (status === "failed") failed++;
    // Native workers have no separate T3 run. Don't resurrect settled app-owned threads.
    else if (native && ["pending", "running", "waiting"].includes(status)) nativeActive++;
    else if (!["interrupted", "cancelled"].includes(status)) known = false;
  }
  const total = known ? activeCount + done + failed + nativeActive : 0;
  return total || waiting || failed ? { total, done, failed, waiting } : null;
}

// A stopped or missing ancestor breaks the chain of cards that normally represents
// this worker. A settled parent, by contrast, was deliberately put away.
function needsOwnCard(worker, threads) {
  if (worker.status !== "working" && worker.status !== "waiting") return false;
  const seen = new Set();
  let current = worker;
  while (current.subagent && current.parentId && !current.parentSettled && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = threads.get(current.parentId);
    if (parent?.settled) return false;
    if (!parent || parent.status === "stopped") return true;
    current = parent;
  }
  return false;
}

function mergeSessions({ t3 = [], hooks = [], t3Detail = () => null, subagents = () => [], codexRead = () => false, reviewed = {}, settings, now = Date.now() }) {
  const retentionMs = (settings.readyRetentionMin ?? 60) * 60_000;
  const out = [];
  const threads = new Map(t3.map((s) => [s.id, s]));
  const children = new Map();
  for (const child of t3) {
    if (child.settled || !child.subagent || !child.parentId || !["working", "waiting"].includes(child.status)) continue;
    const list = children.get(child.parentId) ?? [];
    list.push(child);
    children.set(child.parentId, list);
  }
  const consider = ({ runWorkers = [], failuresSeenAt = 0, ...s }) => {
    if (settings.sources?.[s.source] === false) return;
    if (s.settled) return;
    const separate = s.subagent && !settings.showSubagents && s.source === "t3" && needsOwnCard(s, threads);
    if (s.subagent && !settings.showSubagents && !separate) return;
    if (s.status === "stopped") return;
    const live = children.get(s.id) ?? [];
    const ids = live.map((c) => c.providerThreadId ? `${c.agent}:${c.providerThreadId}` : c.id);
    const n = new Set([...ids, ...subagents(s.id)]).size;
    if (n) s.subagentCount = n;
    // A missed hook or stale turn item must never hold a finished parent open.
    if (live.length && s.status === "ready") {
      s.status = "working";
      s.detail = `Waiting on ${n} ${n === 1 ? "subagent" : "subagents"}`;
    }
    if (s.status === "working" || s.status === "waiting") {
      const progress = workerProgress(runWorkers, live, n, failuresSeenAt);
      if (progress) s.subagentProgress = progress;
      if (!settings.showSubagents && s.status === "working") {
        if (progress?.waiting && !separate) {
          s.status = "waiting";
          s.detail = "A subagent needs your input";
          s.subagentRequest = live.find((c) => c.status === "waiting").title;
        } else if (progress?.failed) {
          // Draw attention without turning a recoverable child failure into a failed parent.
          s.subagentFailure = true;
        }
      }
    }
    // Read in T3 covers failed runs too: opening the thread shows the error.
    if (s.status === "error" && s.seen) return;
    if (s.status === "ready" && (s.seen || (s.source === "codex" && codexRead(s)))) return;
    const finished = s.status === "ready" || s.status === "error";
    if (finished) {
      if (s.reviewKey && reviewed[s.reviewKey]) return;
      if (now - (s.finishedAt ?? s.updatedAt) > retentionMs) return;
    }
    if (s.status === "idle" && now - s.updatedAt > retentionMs) return;
    out.push(s);
  };

  for (const s of t3) {
    const extra = t3Detail(s.id.slice(3));
    // Hooks inside T3 runs report the live tool call, which is fresher than the last message.
    if (extra && s.status === "working" && extra.detail && extra.status === "working") consider({ ...s, detail: extra.detail });
    else consider(s);
  }
  hooks.forEach(consider);

  const priority = (s) => s.subagentFailure ? ORDER.error : ORDER[s.status] ?? 9;
  out.sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
  return out;
}

function summarize(sessions) {
  const counts = { working: 0, waiting: 0, ready: 0, error: 0 };
  for (const s of sessions) if (s.status in counts) counts[s.status] += 1;
  const mood = counts.waiting ? "waiting" : counts.error ? "error" : counts.ready ? "ready" : counts.working ? "working" : "idle";
  return { counts, mood, headline: sessions[0] ?? null };
}

const ATTENTION = new Set(["waiting", "error", "ready"]);
function attentionStatus(s) {
  if (s?.subagentFailure) return "error";
  return ATTENTION.has(s?.status) ? s.status : undefined;
}

/**
 * What the card stack shows. Collapsed: threads that need you, failed or finished each get a
 * card (up to `max`). Running threads fold into one "N working" card when waiting threads
 * leave room. A thread that finishes leaves the group as its own Ready card. Expanded (hover):
 * every thread gets its own card, up to `room`.
 * Sessions arrive in the priority order from mergeSessions.
 */
function trayEntries(sessions, { max = 3, room = 6, expanded = false } = {}) {
  if (expanded) {
    const shown = sessions.slice(0, room);
    const hidden = sessions.slice(room);
    return {
      entries: shown.map((session) => ({ type: "session", session })),
      hidden: hidden.length,
      hiddenAttention: attentionStatus(hidden.find(attentionStatus)),
    };
  }
  const attention = sessions.filter(attentionStatus);
  const running = sessions.filter((s) => s.status === "working" && !s.subagentFailure);
  const limit = Math.max(1, Math.min(max, room));
  const lastSlot = attention[limit - 1];
  const showRunning = running.length > 0 && lastSlot?.status !== "waiting" && !lastSlot?.subagentFailure;
  const attentionSlots = showRunning ? limit - 1 : limit;
  const shown = attention.slice(0, attentionSlots);
  const entries = shown.map((session) => ({ type: "session", session }));
  if (showRunning && running.length === 1) entries.push({ type: "session", session: running[0] });
  else if (showRunning) entries.push({ type: "group", sessions: running });
  return {
    entries,
    hidden: attention.length - shown.length + (showRunning ? 0 : running.length),
    hiddenAttention: attentionStatus(attention[attentionSlots]),
  };
}

// Shared with the pet window, which loads this file as a plain script.
if (typeof module !== "undefined" && module.exports) module.exports = { mergeSessions, summarize, trayEntries };
