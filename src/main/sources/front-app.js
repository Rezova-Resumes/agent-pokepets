"use strict";
// Which app is frontmost, sampled about once a second and only while something needs it.
// Each sample is one `lsappinfo` call (a few ms); the last two minutes of samples are kept so
// a read receipt that shows up in a later database poll can be checked against the moment it
// was written.
const { execFile } = require("node:child_process");
const { EventEmitter } = require("node:events");

const KEEP_MS = 2 * 60_000;
// A sample older than this says nothing about the moment in question.
const MAX_GAP_MS = 2500;

function readFront() {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", 'exec /usr/bin/lsappinfo info -only bundleID "$(/usr/bin/lsappinfo front)"'], { timeout: 1000 }, (err, stdout) => {
      resolve(err ? null : /"CFBundleIdentifier"="([^"]*)"/.exec(stdout)?.[1] ?? null);
    });
  });
}

class FrontApp extends EventEmitter {
  constructor({ read = readFront, intervalMs = 1000, now = Date.now } = {}) {
    super();
    this.read = read;
    this.intervalMs = intervalMs;
    this.now = now;
    this.samples = []; // { at, bundleId }, oldest first
    this.timer = null;
    this.inFlight = false;
  }

  /** Starts or stops sampling. Samples already taken are kept either way. */
  setActive(active) {
    if (active && !this.timer) {
      this.timer = setInterval(() => this.sample(), this.intervalMs);
      this.sample();
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  stop() {
    this.setActive(false);
  }

  async sample() {
    if (this.inFlight) return;
    this.inFlight = true;
    const bundleId = await this.read();
    this.inFlight = false;
    this.record(bundleId);
  }

  /** Exposed for tests. */
  record(bundleId, at = this.now()) {
    const prev = this.samples.at(-1);
    this.samples.push({ at, bundleId });
    while (this.samples.length && this.samples[0].at < at - KEEP_MS) this.samples.shift();
    if (prev?.bundleId !== bundleId) this.emit("change", bundleId);
  }

  /**
   * The frontmost app at `time`, or undefined when no sample is close enough to tell: before
   * sampling started, after it stopped, or too long ago.
   */
  at(time) {
    let best;
    for (const s of this.samples) {
      if (Math.abs(s.at - time) > MAX_GAP_MS) continue;
      // Prefer the last sample taken at or before `time`; fall back to the nearest after it.
      if (s.at <= time) best = s;
      else if (!best) return s.bundleId;
      else break;
    }
    return best?.bundleId;
  }

  /** The frontmost app right now, if sampling is current. */
  current() {
    return this.at(this.now());
  }
}

module.exports = { FrontApp, readFront };
