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

function mergeSessions({ t3 = [], hooks = [], t3Detail = () => null, subagents = () => [], codexRead = () => false, reviewed = {}, settings, now = Date.now() }) {
  const retentionMs = (settings.readyRetentionMin ?? 60) * 60_000;
  const out = [];
  const childIds = new Map();
  const childWaiting = new Set();
  for (const child of t3) {
    if (child.settled || !child.subagent || !child.parentId || !["working", "waiting"].includes(child.status)) continue;
    const ids = childIds.get(child.parentId) ?? [];
    ids.push(child.providerThreadId ? `${child.agent}:${child.providerThreadId}` : child.id);
    childIds.set(child.parentId, ids);
    if (child.status === "waiting") childWaiting.add(child.parentId);
  }
  const consider = (s) => {
    if (settings.sources?.[s.source] === false) return;
    if (s.settled) return;
    if (s.subagent && !settings.showSubagents) return;
    if (s.status === "stopped") return;
    if (childIds.has(s.id) && (s.status === "ready" || s.status === "working")) {
      // Only T3's own child threads hold a parent open: they come from T3's database, while a
      // missed SubagentStop hook could keep a finished parent working for hours.
      const n = new Set([...childIds.get(s.id), ...subagents(s.id)]).size;
      const hiddenAsk = !settings.showSubagents && childWaiting.has(s.id);
      const detail = hiddenAsk ? "A subagent needs your input"
        : s.status === "ready" ? `Waiting on ${n} ${n === 1 ? "subagent" : "subagents"}` : s.detail;
      out.push({ ...s, status: hiddenAsk ? "waiting" : "working", detail, subagentCount: n });
      return;
    }
    if (s.status === "ready" && (s.seen || (s.source === "codex" && codexRead(s)))) return;
    const finished = s.status === "ready" || s.status === "error";
    if (finished) {
      if (s.reviewKey && reviewed[s.reviewKey]) return;
      if (now - (s.finishedAt ?? s.updatedAt) > retentionMs) return;
    }
    if (s.status === "idle" && now - s.updatedAt > retentionMs) return;
    const workers = new Set([...(childIds.get(s.id) ?? []), ...subagents(s.id)]);
    out.push(workers.size ? { ...s, subagentCount: workers.size } : s);
  };

  for (const s of t3) {
    const extra = t3Detail(s.id.slice(3));
    // Hooks inside T3 runs report the live tool call, which is fresher than the last message.
    if (extra && s.status === "working" && extra.detail && extra.status === "working") consider({ ...s, detail: extra.detail });
    else consider(s);
  }
  hooks.forEach(consider);

  out.sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || b.updatedAt - a.updatedAt);
  return out;
}

function summarize(sessions) {
  const counts = { working: 0, waiting: 0, ready: 0, error: 0 };
  for (const s of sessions) if (s.status in counts) counts[s.status] += 1;
  const mood = counts.waiting ? "waiting" : counts.error ? "error" : counts.ready ? "ready" : counts.working ? "working" : "idle";
  return { counts, mood, headline: sessions[0] ?? null };
}

const ATTENTION = new Set(["waiting", "error", "ready"]);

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
      hiddenAttention: hidden.find((s) => ATTENTION.has(s.status))?.status,
    };
  }
  const attention = sessions.filter((s) => ATTENTION.has(s.status));
  const running = sessions.filter((s) => s.status === "working");
  const limit = Math.max(1, Math.min(max, room));
  const showRunning = running.length > 0 && attention[limit - 1]?.status !== "waiting";
  const attentionSlots = showRunning ? limit - 1 : limit;
  const shown = attention.slice(0, attentionSlots);
  const entries = shown.map((session) => ({ type: "session", session }));
  if (showRunning && running.length === 1) entries.push({ type: "session", session: running[0] });
  else if (showRunning) entries.push({ type: "group", sessions: running });
  return {
    entries,
    hidden: attention.length - shown.length + (showRunning ? 0 : running.length),
    hiddenAttention: attention[attentionSlots]?.status,
  };
}

// Shared with the pet window, which loads this file as a plain script.
if (typeof module !== "undefined" && module.exports) module.exports = { mergeSessions, summarize, trayEntries };
