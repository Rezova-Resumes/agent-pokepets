"use strict";
// T3 marks a thread read the moment a run finishes if that thread is open, even when T3 is
// in the background and nobody saw it. This decides which of T3's "read" marks to believe:
//
// - A visit that lands right after the finish is T3's automatic one. It counts only if T3 was
//   the frontmost app at that moment. Otherwise the card stays until T3 comes to the front
//   with that thread still open, or the thread is visited again later.
// - Any other visit is you opening the thread, and counts.
// - With no front-app sample near the visit (PokéPets just started, say), T3 is believed.
// - A settled thread gets no card at all, so it isn't tracked. If it's un-settled later, its
//   read mark is judged afresh then.
const T3_BUNDLE_ID = "com.t3tools.t3code";
// T3 writes its automatic visit within a few hundred ms of the finish; leave room for a slow disk.
const AUTO_VISIT_MS = 3000;

class T3ReadGuard {
  constructor({ frontApp, bundleId = T3_BUNDLE_ID, autoVisitMs = AUTO_VISIT_MS }) {
    this.frontApp = frontApp;
    this.bundleId = bundleId;
    this.autoVisitMs = autoVisitMs;
    this.confirmed = new Set(); // run ids whose read mark counts
    this.pending = new Map(); // run id -> visitedAt of an automatic visit nobody saw
  }

  /** T3 sessions with `seen` cleared where T3's read mark doesn't count (yet). */
  apply(sessions) {
    const live = new Set();
    const out = sessions.map((s) => {
      const key = s.reviewKey;
      if (s.settled || s.status !== "ready" || !s.seen || !key) return s;
      live.add(key);
      return this.#believe(s, key) ? s : { ...s, seen: false };
    });
    for (const key of this.confirmed) if (!live.has(key)) this.confirmed.delete(key);
    for (const key of this.pending.keys()) if (!live.has(key)) this.pending.delete(key);
    return out;
  }

  /** Whether front-app samples are needed: a run could finish, or a card waits on T3 coming forward. */
  needsFrontApp(sessions) {
    return this.pending.size > 0 || sessions.some((s) => !s.settled && (s.status === "working" || s.status === "waiting"));
  }

  #believe(s, key) {
    if (this.confirmed.has(key)) return true;
    // Decided once per visit: front-app samples age out, and that mustn't flip the answer.
    if (this.pending.has(key) && this.pending.get(key) === s.visitedAt) {
      if (s.openInT3 && this.frontApp.current() === this.bundleId) return this.#confirm(key);
      return false;
    }
    this.pending.delete(key);
    const automatic = Number.isFinite(s.visitedAt) && Number.isFinite(s.finishedAt) && s.visitedAt - s.finishedAt <= this.autoVisitMs;
    if (!automatic) return this.#confirm(key);
    const front = this.frontApp.at(s.visitedAt);
    if (front === undefined || front === this.bundleId) return this.#confirm(key);
    this.pending.set(key, s.visitedAt);
    // Already back in T3 with the thread open by the time we saw the visit.
    if (s.openInT3 && this.frontApp.current() === this.bundleId) return this.#confirm(key);
    return false;
  }

  #confirm(key) {
    this.pending.delete(key);
    this.confirmed.add(key);
    return true;
  }
}

module.exports = { T3ReadGuard, T3_BUNDLE_ID, AUTO_VISIT_MS };
