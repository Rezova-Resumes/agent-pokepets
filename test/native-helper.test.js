"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { Helper, HelperError, helperPath } = require("../src/main/native");

const FAKE = path.join(__dirname, "fixtures", "fake-helper.js");

function fake({ env = {}, ...opts } = {}) {
  const spawned = [];
  const h = new Helper({
    path: "/fake/pokepets-helper",
    spawn: (bin, args, o) => {
      const c = spawn(process.execPath, [FAKE], { ...o, env: { ...process.env, ...env } });
      spawned.push(c);
      return c;
    },
    ...opts,
  });
  return { h, spawned };
}

test("helperPath: in the bundle when packaged, dist/helper from source, null when missing", () => {
  const yes = () => true;
  assert.equal(helperPath({ packaged: true, resourcesPath: "/A.app/Contents/Resources", root: "/src", exists: yes }), "/A.app/Contents/Resources/pokepets-helper");
  assert.equal(helperPath({ packaged: false, resourcesPath: "/x", root: "/src", exists: yes }), "/src/dist/helper/pokepets-helper");
  assert.equal(helperPath({ packaged: false, resourcesPath: "/x", root: "/src", exists: () => false }), null);
});

test("not started until the first call; replies match their requests", async () => {
  const { h, spawned } = fake();
  assert.equal(h.running, false);
  assert.equal(spawned.length, 0);
  const [a, b] = await Promise.all([h.call("hello"), h.call("status")]);
  assert.equal(a.version, 1);
  assert.equal(b.watching, false);
  assert.equal(spawned.length, 1, "one process for both calls");
  h.stop();
  await once(h, "exit");
  assert.equal(h.running, false);
});

test("errors carry the helper's code", async () => {
  const { h } = fake({ env: { FAKE_IM: "0" } });
  await assert.rejects(h.call("watch"), (e) => e instanceof HelperError && e.code === "input-monitoring");
  await assert.rejects(h.call("bogus"), (e) => e.code === "error");
  h.stop();
});

test("a missing binary fails cleanly, without spawning", async () => {
  let spawned = 0;
  const h = new Helper({ path: null, spawn: () => spawned++ });
  await assert.rejects(h.call("hello"), (e) => e.code === "missing");
  assert.equal(spawned, 0);
});

test("events are emitted; split lines are joined", async () => {
  const { h } = fake();
  const got = once(h, "gesture");
  await h.call("emit", { event: "gesture", target: { app: "Notes", windowId: 7 } });
  const [ev] = await got;
  assert.deepEqual(ev.target, { app: "Notes", windowId: 7 });
  const cap = await h.call("capture", { windowId: 7, bytes: 300_000 });
  assert.equal(Buffer.from(cap.png, "base64").length, 300_000);
  h.stop();
});

test("a call that gets no answer times out", async () => {
  const { h } = fake({ timeoutMs: 100 });
  await assert.rejects(h.call("hang"), (e) => e.code === "timeout");
  assert.equal((await h.call("hello")).ok, true, "still usable afterwards");
  h.stop();
});

test("a crash rejects pending calls; nothing restarts unless Command+Command was on", async () => {
  const { h, spawned } = fake();
  await h.call("hello");
  const exited = once(h, "exit");
  await assert.rejects(h.call("crash"), (e) => e.code === "stopped");
  const [info] = await exited;
  assert.equal(info.expected, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawned.length, 1);
  assert.equal(h.running, false);
});

test("while watching, a crash restarts the helper and watches again, a few times at most", async () => {
  let t = 0;
  const { h, spawned } = fake({ now: () => t });
  await h.call("watch");
  for (let i = 1; i <= 3; i++) {
    const exited = once(h, "exit");
    await h.call("crash").catch(() => {});
    await exited;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(spawned.length, i + 1, `restart ${i}`);
    assert.equal((await h.call("status")).watching, true);
  }
  const gaveUp = once(h, "gave-up");
  await h.call("crash").catch(() => {});
  await gaveUp;
  assert.equal(spawned.length, 4, "no fourth restart within a minute");
  assert.equal(h.watching, false);
});

test("stop() ends it by closing stdin and isn't treated as a crash", async () => {
  const { h, spawned } = fake();
  await h.call("watch");
  const exited = once(h, "exit");
  h.stop();
  const [info] = await exited;
  assert.equal(info.expected, true);
  assert.equal(spawned[0].exitCode, 0, "exited on its own after stdin closed");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawned.length, 1, "no restart");
});
