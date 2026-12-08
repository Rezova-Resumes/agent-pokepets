"use strict";
// Keeps the "Needs your input" notifications that are on screen, one per session, and takes
// each one back once its session stops waiting: answered, settled in T3, or gone. A stale one
// would still say a settled thread needs you.

class WaitingNotices {
  constructor() {
    this.shown = new Map(); // session id -> notification (anything with close())
  }

  /** Remembers a notification shown for a session, replacing (and closing) an older one. */
  add(id, notification) {
    if (!notification) return;
    const old = this.shown.get(id);
    if (old === notification) return;
    this.shown.set(id, notification);
    if (old) closeQuietly(old);
    notification.once?.("close", () => this.forget(id, notification));
  }

  /** Forgets a notification without closing it, e.g. after it was clicked. */
  forget(id, notification) {
    if (this.shown.get(id) === notification) this.shown.delete(id);
  }

  /** Closes the notifications whose session isn't waiting any more. */
  sync(sessions) {
    const waiting = new Set(sessions.filter((s) => s.status === "waiting").map((s) => s.id));
    const closed = [];
    for (const [id, n] of this.shown) {
      if (waiting.has(id)) continue;
      this.shown.delete(id);
      closeQuietly(n);
      closed.push(id);
    }
    return closed;
  }
}

function closeQuietly(n) {
  try {
    n.close();
  } catch {
    // Already gone.
  }
}

module.exports = { WaitingNotices };
