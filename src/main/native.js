"use strict";
// Talks to pokepets-helper (native/helper/main.swift), the small native process that does what
// Electron can't: report and request the Input Monitoring and Screen Recording permissions, watch
// for Command+Command, and capture one window.
//
// The helper runs only while a feature needs it: the first call starts it, stop() ends it, and it
// exits by itself when the app goes away (its stdin closes). Nothing polls. Messages are one JSON
// object per line: requests {id, cmd, ...}, replies {id, ok, ...}, events {event, ...}.

const { spawn: nodeSpawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const HELPER_NAME = "pokepets-helper";
// A window capture is a few MB of base64; anything far bigger is a broken helper.
const MAX_LINE = 64 * 1024 * 1024;
const RESTARTS = { max: 3, windowMs: 60_000 };

class HelperError extends Error {
  constructor(message, code = "error") {
    super(message);
    this.name = "HelperError";
    this.code = code;
  }
}

/**
 * Where the helper binary is: inside the app bundle when packaged, dist/helper when running from
 * the source tree (built by `npm run build:helper`). Null if it isn't there.
 */
function helperPath({ packaged, resourcesPath, root, exists = fs.existsSync }) {
  const p = packaged ? path.join(resourcesPath, HELPER_NAME) : path.join(root, "dist", "helper", HELPER_NAME);
  return exists(p) ? p : null;
}

class Helper extends EventEmitter {
  /**
   * @param {{ path: string|null, spawn?: Function, timeoutMs?: number, log?: (msg: string) => void, now?: () => number }} opts
   */
  constructor({ path: binary, spawn = nodeSpawn, timeoutMs = 10_000, log = () => {}, now = Date.now }) {
    super();
    this.binary = binary;
    this.spawnFn = spawn;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.now = now;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map(); // id → { resolve, reject, timer }
    this.buffer = "";
    this.stopping = false;
    this.watching = false; // re-sent after an unexpected restart
    this.restarts = [];
    this.exiting = null; // set while a stopped helper is exiting
  }

  get running() {
    return !!this.child;
  }

  #start() {
    if (this.child) return this.child;
    if (!this.binary) throw new HelperError("The native helper isn't installed.", "missing");
    this.stopping = false;
    this.buffer = "";
    const child = this.spawnFn(this.binary, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => this.log(`helper: ${String(chunk).trim().slice(0, 500)}`));
    child.stdin.on("error", () => {}); // EPIPE when it died; handled by "exit"
    child.on("error", (err) => this.#onExit(child, null, err));
    child.on("exit", (code, signal) => this.#onExit(child, code ?? signal));
    return child;
  }

  #onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE && !this.buffer.includes("\n")) {
      this.log("helper: reply too large; restarting it");
      this.buffer = "";
      this.child?.kill();
      return;
    }
    let nl;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim()) this.#onLine(line);
    }
  }

  #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log("helper: unreadable line");
      return;
    }
    if (msg && typeof msg.event === "string") {
      this.emit(msg.event, msg);
      return;
    }
    const p = this.pending.get(msg?.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg);
    else p.reject(new HelperError(typeof msg.error === "string" ? msg.error : "The native helper failed.", typeof msg.code === "string" ? msg.code : "error"));
  }

  #onExit(child, how, err) {
    if (this.child !== child) return;
    this.child = null;
    const expected = this.stopping;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new HelperError("The native helper stopped.", "stopped"));
    }
    this.pending.clear();
    if (err) this.log(`helper: couldn't start (${err.code ?? err.message})`);
    else if (!expected) this.log(`helper: exited (${how})`);
    this.emit("exit", { expected });
    if (!expected && this.watching) this.#restart();
  }

  // Command+Command was on and the helper died: start it again, a few times at most.
  #restart() {
    const t = this.now();
    this.restarts = this.restarts.filter((r) => t - r < RESTARTS.windowMs);
    if (this.restarts.length >= RESTARTS.max) {
      this.watching = false;
      this.emit("gave-up");
      return;
    }
    this.restarts.push(t);
    this.call("watch").catch((err) => {
      this.watching = false;
      this.emit("gave-up", err);
    });
  }

  /** Sends a command and resolves with the reply; rejects with a HelperError. */
  call(cmd, args = {}, { timeoutMs = this.timeoutMs } = {}) {
    // A helper that is still shutting down can't take commands; start a fresh one after it exits.
    if (this.exiting) return this.exiting.then(() => this.call(cmd, args, { timeoutMs }));
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.#start();
      } catch (err) {
        reject(err);
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HelperError("The native helper didn't answer.", "timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (cmd === "watch") this.watching = true;
      if (cmd === "unwatch") this.watching = false;
      child.stdin.write(`${JSON.stringify({ ...args, id, cmd })}\n`);
    });
  }

  /**
   * Ends the helper: closes its stdin (it exits on its own) and kills it if it lingers. Resolves
   * once it has exited; commands sent meanwhile go to a new helper.
   */
  stop() {
    const child = this.child;
    this.watching = false;
    if (!child) return this.exiting ?? Promise.resolve();
    this.stopping = true;
    const exiting = new Promise((resolve) => {
      child.once("exit", resolve);
      child.once("error", resolve);
    }).then(() => {
      if (this.exiting === exiting) this.exiting = null;
    });
    this.exiting = exiting;
    child.stdin.end();
    const timer = setTimeout(() => {
      if (this.child === child) child.kill();
    }, 1000);
    timer.unref?.();
    return exiting;
  }
}

module.exports = { Helper, HelperError, helperPath, HELPER_NAME };
