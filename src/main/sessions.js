"use strict";
// Merges T3 threads and terminal hook sessions into one list, like ChatGPT pets' overlay:
// working, waiting for you, or ready for review. A finished session stays until you open or
// dismiss it, or until the retention window passes.

const ORDER = { waiting: 0, working: 1, error: 2, ready: 3, idle: 4 };

function mergeSessions({ t3 = [], hooks = [], t3Detail = () => null, reviewed = {}, settings, now = Date.now() }) {
  const retentionMs = (settings.readyRetentionMin ?? 60) * 60_000;
  const out = [];
  const consider = (s) => {
    if (settings.sources?.[s.source] === false) return;
    if (s.subagent && !settings.showSubagents) return;
    if (s.status === "stopped") return;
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

  out.sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || b.updatedAt - a.updatedAt);
  return out;
}

function summarize(sessions) {
  const counts = { working: 0, waiting: 0, ready: 0, error: 0 };
  for (const s of sessions) if (s.status in counts) counts[s.status] += 1;
  const mood = counts.waiting ? "waiting" : counts.working ? "working" : counts.error ? "error" : counts.ready ? "ready" : "idle";
  return { counts, mood, headline: sessions[0] ?? null };
}

module.exports = { mergeSessions, summarize };
