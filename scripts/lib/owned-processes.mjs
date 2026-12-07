// Tracks and stops only the processes a script started, for the e2e test and release checks.
//
// A process counts as ours only if it was recorded with the PID, start time and executable seen
// when it was first observed: either a process we spawned (whose parent is this script) or a
// direct child of one. Every signal re-checks all three plus the parent PID (which may also be 1
// once orphaned), so a recycled PID or an unrelated process is never signalled. No process
// groups and no name matching, so the shell or agent running the script, T3 Code and the
// installed app can't be reached.

import { execFileSync } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** { pid, ppid, start, exe } for every live process; read-only. */
export function processTable() {
  const out = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3], exe: m[4] }));
}

/**
 * @param {string} bundlePrefix  Path every owned executable must start with, e.g. ".../Electron.app/".
 */
export function createOwnership(bundlePrefix) {
  const owned = new Map(); // pid → { pid, ppid, start, exe, parent, main }
  const mains = new Set(); // ChildProcess objects we spawned

  const isSame = (rec, table) => table.some((x) => x.pid === rec.pid && x.start === rec.start && x.exe === rec.exe);

  /** Records spawned mains and any new direct children of them. */
  function track(table = processTable()) {
    for (const c of mains) {
      if (owned.has(c.pid)) continue;
      const p = table.find((x) => x.pid === c.pid && x.ppid === process.pid && x.exe.startsWith(bundlePrefix));
      if (p) owned.set(p.pid, { ...p, parent: process.pid, main: p.pid });
    }
    for (const p of table) {
      const parent = owned.get(p.ppid);
      if (!owned.has(p.pid) && parent && parent.main === parent.pid && p.exe.startsWith(bundlePrefix) && isSame(parent, table)) {
        owned.set(p.pid, { ...p, parent: p.ppid, main: p.ppid });
      }
    }
  }

  /** Owned records whose process is still the same one, under its parent or orphaned to 1. */
  function verified(filter = () => true, table = processTable()) {
    return [...owned.values()].filter((rec) => {
      if (!filter(rec)) return false;
      const now = table.find((x) => x.pid === rec.pid);
      return now && now.start === rec.start && now.exe === rec.exe && (now.ppid === rec.parent || now.ppid === 1);
    });
  }

  function signal(recs, sig) {
    for (const r of recs) {
      try {
        process.kill(r.pid, sig);
      } catch {}
    }
  }

  /** Kills owned helpers that outlived their main. Returns how many. */
  function reapOrphans() {
    const table = processTable();
    const liveMains = new Set(verified((r) => r.main === r.pid, table).map((r) => r.pid));
    const orphans = verified((r) => r.main !== r.pid && !liveMains.has(r.main), table);
    signal(orphans, "SIGKILL");
    return orphans.length;
  }

  const timer = setInterval(() => {
    try {
      track();
    } catch {}
  }, 250);
  timer.unref();

  /** Registers a ChildProcess we spawned. */
  function add(child) {
    mains.add(child);
    try {
      track();
    } catch {}
  }

  /** SIGTERM, then SIGKILL after `graceMs`, then makes sure its helpers are gone. */
  async function stop(child, { graceMs = 3000, timeoutMs = 5000 } = {}) {
    if (!child) return;
    track();
    const mine = (r) => r.main === child.pid;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    signal(verified((r) => r.pid === child.pid), "SIGTERM");
    const end = Date.now() + graceMs;
    while (Date.now() < end && !exited()) await sleep(100);
    if (!exited()) signal(verified(mine), "SIGKILL");
    const until = Date.now() + timeoutMs;
    while (verified(mine).length > 0) {
      if (Date.now() > until) throw new Error(`processes from ${child.pid} didn't exit`);
      signal(verified(mine), "SIGKILL"); // helpers left behind are orphans now
      await sleep(150);
    }
    mains.delete(child);
  }

  /** Synchronous last resort for process exit, errors, deadlines and signals. */
  function killAllSync() {
    clearInterval(timer);
    try {
      track();
      signal(verified(), "SIGKILL");
    } catch {}
  }

  return { add, stop, track, verified, signal, reapOrphans, killAllSync, owned };
}
