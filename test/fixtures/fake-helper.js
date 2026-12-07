"use strict";
// Stands in for pokepets-helper in tests: the same line protocol, no native code.
// Extra commands: "emit" sends an event, "crash" exits, "hang" never answers.
const readline = require("node:readline");

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let watching = false;
const perms = { inputMonitoring: process.env.FAKE_IM !== "0", screenRecording: process.env.FAKE_SR !== "0" };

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
    case "capture": {
      if (!perms.screenRecording) return send({ id: m.id, ok: false, error: "Screen Recording isn't allowed.", code: "screen-recording" });
      const png = Buffer.alloc(m.bytes ?? 16, 1).toString("base64");
      // Written in two pieces, so the reader has to join a split line.
      const line = JSON.stringify({ id: m.id, ok: true, png, width: 2, height: 2 });
      process.stdout.write(line.slice(0, 7));
      return setTimeout(() => process.stdout.write(`${line.slice(7)}\n`), 5);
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
