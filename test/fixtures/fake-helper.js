#!/usr/bin/env node
"use strict";
// Stands in for pokepets-helper in tests: the same line protocol, no native code.
// Extra commands: "emit" sends an event, "set-perms" changes what it reports, "crash" exits,
// "hang" never answers.
// Env: FAKE_IM / FAKE_SR = "0" turn a permission off; FAKE_WINDOW sets the front window's id
// ("none" for no window); FAKE_CAPTURE_MS delays captures. Window 404 is never on screen.
const readline = require("node:readline");

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let watching = false;
const perms = { inputMonitoring: process.env.FAKE_IM !== "0", screenRecording: process.env.FAKE_SR !== "0" };
// A real 1×1 PNG.
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    send({ id: null, ok: false, error: "Bad request.", code: "bad-request" });
    return;
  }
  switch (m.cmd) {
    case "hello":
      return send({ id: m.id, ok: true, version: 1, pid: process.pid, permissions: perms });
    case "status":
      return send({ id: m.id, ok: true, permissions: perms, watching });
    case "request":
      if (m.permission !== "inputMonitoring" && m.permission !== "screenRecording") return send({ id: m.id, ok: false, error: "Unknown permission.", code: "bad-request" });
      return send({ id: m.id, ok: true, granted: perms[m.permission], permissions: perms });
    case "target": {
      const w = process.env.FAKE_WINDOW ?? "42";
      const target = { pid: 1, app: "Fake App", bundleId: "com.example.fake", ...(w === "none" ? {} : { windowId: Number(w) }), ...(m.prefer ? { prefer: m.prefer } : {}) };
      return send({ id: m.id, ok: true, target });
    }
    case "watch":
      if (!perms.inputMonitoring) return send({ id: m.id, ok: false, error: "Input Monitoring isn't allowed.", code: "input-monitoring" });
      watching = true;
      return send({ id: m.id, ok: true, watching });
    case "unwatch":
      watching = false;
      return send({ id: m.id, ok: true, watching });
    case "emit":
      send({ event: m.event, target: m.target });
      return send({ id: m.id, ok: true });
    case "set-perms":
      for (const k of Object.keys(perms)) if (typeof m[k] === "boolean") perms[k] = m[k];
      return send({ id: m.id, ok: true, permissions: perms });
    case "capture": {
      if (!perms.screenRecording) return send({ id: m.id, ok: false, error: "Screen Recording isn't allowed.", code: "screen-recording" });
      if (m.windowId === 404) return send({ id: m.id, ok: false, error: "That window isn't on screen anymore.", code: "not-found" });
      const png = m.bytes != null ? Buffer.alloc(m.bytes, 1).toString("base64") : TINY_PNG;
      // Written in two pieces, so the reader has to join a split line.
      const line = JSON.stringify({ id: m.id, ok: true, png, width: 1, height: 1 });
      return setTimeout(() => {
        process.stdout.write(line.slice(0, 7));
        setTimeout(() => process.stdout.write(`${line.slice(7)}\n`), 5);
      }, Number(process.env.FAKE_CAPTURE_MS ?? 0));
    }
    case "crash":
      return process.exit(3);
    case "hang":
      return;
    default:
      return send({ id: m.id, ok: false, error: "Unknown command." });
  }
});
process.stdin.on("end", () => process.exit(0));
