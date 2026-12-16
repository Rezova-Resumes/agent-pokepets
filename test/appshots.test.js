"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { Helper } = require("../src/main/native");
const { Appshots, supported, cleanAppName, appBundle, pngSize, MESSAGES } = require("../src/main/appshots");

const FAKE = path.join(__dirname, "fixtures", "fake-helper.js");

function setup({ env = {}, settings = {}, apps = [], binary = "/fake/pokepets-helper", composerVisible = true, previousApp = null } = {}) {
  const spawned = [];
  const calls = [];
  const helper = new Helper({
    path: binary,
    spawn: (bin, args, o) => {
      const c = spawn(process.execPath, [FAKE], { ...o, env: { ...process.env, ...env } });
      spawned.push(c);
      return c;
    },
  });
  const realCall = helper.call.bind(helper);
  helper.call = (cmd, args, opts) => {
    calls.push({ cmd, args });
    return realCall(cmd, args, opts);
  };
  let stored = { enabled: false, commandCommand: null, ...settings };
  const sent = [];
  const composer = {
    visible: false,
    sessionId: 1,
    opened: 0,
    submitted: 0,
    open: async () => {
      composer.opened++;
      composer.visible = composerVisible;
    },
    isVisible: () => composer.visible,
    session: () => composer.sessionId,
    previousApp: () => previousApp,
    send: (channel, payload) => sent.push({ channel, ...payload }),
    submit: () => composer.submitted++,
  };
  const a = new Appshots({
    helper,
    store: { get: () => stored, set: (v) => (stored = v) },
    composer,
    listApps: async () => apps,
    isSupported: true,
    idleStopMs: 60_000,
  });
  return { a, helper, composer, sent, calls, spawned, stored: () => stored };
}

async function done(ctx) {
  ctx.a.stop();
  await ctx.helper.stop();
}

test("supported: macOS 14 (Darwin 23) or later only", () => {
  assert.equal(supported({ platform: "darwin", release: "23.0.0" }), true);
  assert.equal(supported({ platform: "darwin", release: "24.6.0" }), true);
  assert.equal(supported({ platform: "darwin", release: "22.6.0" }), false);
  assert.equal(supported({ platform: "linux", release: "23.0.0" }), false);
});

test("cleanAppName: safe for a file name, short, never empty", () => {
  assert.equal(cleanAppName("Safari"), "Safari");
  assert.equal(cleanAppName("a/b\\c:d\u0007"), "abcd");
  assert.equal(cleanAppName(""), "App");
  assert.equal(cleanAppName(null), "App");
  assert.equal(cleanAppName("x".repeat(100)).length, 60);
});

test("appBundle: the packaged .app to add by hand, never Electron.app from npm start", () => {
  const exec = "/Users/me/Code/x/dist/Agent PokePets Dev-darwin-arm64/Agent PokePets Dev.app/Contents/MacOS/Agent PokePets Dev";
  assert.deepEqual(appBundle({ packaged: true, execPath: exec, platform: "darwin" }), {
    path: "/Users/me/Code/x/dist/Agent PokePets Dev-darwin-arm64/Agent PokePets Dev.app",
    name: "Agent PokePets Dev",
  });
  assert.deepEqual(appBundle({ packaged: true, execPath: "/Applications/Agent PokePets.app/Contents/MacOS/Agent PokePets", platform: "darwin" }), {
    path: "/Applications/Agent PokePets.app",
    name: "Agent PokePets",
  });
  assert.equal(appBundle({ packaged: false, execPath: "/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", platform: "darwin" }), null);
  assert.equal(appBundle({ packaged: true, execPath: exec, platform: "linux" }), null);
  assert.equal(appBundle({ packaged: true, execPath: "/usr/bin/agent-pokepets", platform: "darwin" }), null);
});

test("pngSize: reads width and height, refuses anything else", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000280000001e00806000000", "hex");
  assert.deepEqual(pngSize(png), { width: 640, height: 480 });
  assert.equal(pngSize(Buffer.from("not a png at all, really not")), null);
  assert.equal(pngSize(png.subarray(0, 20)), null);
});

test("view: carries the app bundle for the add-by-hand steps", async () => {
  const ctx = setup();
  assert.equal(ctx.a.view().app, null);
  ctx.a.app = { name: "Agent PokePets Dev", path: "/x/Agent PokePets Dev.app" };
  assert.deepEqual(ctx.a.view().app, { name: "Agent PokePets Dev", path: "/x/Agent PokePets Dev.app" });
  await done(ctx);
});

test("off by default: nothing runs, nothing is asked, a trigger does nothing", async () => {
  const ctx = setup();
  const v = ctx.a.view();
  assert.equal(v.enabled, false);
  assert.equal(v.commandCommand, false);
  assert.equal(v.permissions, null);
  assert.deepEqual(await ctx.a.trigger(), { ok: false, reason: "off" });
  await ctx.a.refresh();
  await ctx.a.apply();
  assert.equal(ctx.composer.opened, 0);
  assert.equal(ctx.spawned.length, 0, "the helper never started");
  assert.equal(ctx.calls.length, 0);
  await done(ctx);
});

test("first enable: asks for Screen Recording and Input Monitoring, then watches Command+Command", async () => {
  const ctx = setup();
  const v = await ctx.a.setEnabled(true);
  assert.deepEqual(ctx.stored(), { enabled: true, commandCommand: true });
  assert.deepEqual(
    ctx.calls.filter((c) => c.cmd === "request").map((c) => c.args.permission),
    ["screenRecording", "inputMonitoring"],
  );
  assert.equal(v.watching, true);
  assert.deepEqual(v.permissions, { inputMonitoring: true, screenRecording: true });
  await done(ctx);
});

test("the Codex app (merged ChatGPT/Codex) also holds Command+Command", async () => {
  const ctx = setup({ apps: ["com.openai.codex"] });
  const v = await ctx.a.setEnabled(true);
  assert.deepEqual(ctx.stored(), { enabled: true, commandCommand: false });
  assert.deepEqual(v.conflicts, ["Codex"]);
  await done(ctx);
});

test("first enable with ChatGPT running: Command+Command starts off and Input Monitoring isn't asked", async () => {
  const ctx = setup({ apps: ["com.openai.chat"] });
  const v = await ctx.a.setEnabled(true);
  assert.deepEqual(ctx.stored(), { enabled: true, commandCommand: false });
  assert.deepEqual(v.conflicts, ["ChatGPT"]);
  assert.deepEqual(
    ctx.calls.filter((c) => c.cmd === "request").map((c) => c.args.permission),
    ["screenRecording"],
  );
  assert.equal(v.watching, false);
  assert.ok(!ctx.calls.some((c) => c.cmd === "watch"));
  // Turning it on later asks then.
  const w = await ctx.a.setCommandCommand(true);
  assert.equal(ctx.calls.filter((c) => c.cmd === "request").at(-1).args.permission, "inputMonitoring");
  assert.equal(w.watching, true);
  await done(ctx);
});

test("a later enable keeps the saved Command+Command choice", async () => {
  const ctx = setup({ settings: { enabled: false, commandCommand: false } });
  await ctx.a.setEnabled(true);
  assert.equal(ctx.stored().commandCommand, false);
  assert.equal(ctx.a.view().watching, false);
  await done(ctx);
});

test("without Input Monitoring the watch fails and says why", async () => {
  const ctx = setup({ env: { FAKE_IM: "0" } });
  const v = await ctx.a.setEnabled(true);
  assert.equal(v.watching, false);
  assert.equal(v.watchError, "input-monitoring");
  await done(ctx);
});

test("disable: stops watching and ends the helper", async () => {
  const ctx = setup();
  await ctx.a.setEnabled(true);
  assert.equal(ctx.helper.running, true);
  const exited = once(ctx.helper, "exit");
  const v = await ctx.a.setEnabled(false);
  assert.equal(v.enabled, false);
  assert.equal(v.watching, false);
  assert.ok(ctx.calls.some((c) => c.cmd === "unwatch"));
  await exited;
  assert.equal(ctx.helper.running, false);
  assert.deepEqual(await ctx.a.trigger(), { ok: false, reason: "off" });
  await done(ctx);
});

test("trigger: opens Quick Chat, adds the window as a PNG, never sends", async () => {
  const ctx = setup({ settings: { enabled: true, commandCommand: false } });
  const r = await ctx.a.trigger();
  assert.equal(r.ok, true);
  assert.equal(ctx.composer.opened, 1);
  assert.equal(ctx.composer.submitted, 0);
  const target = ctx.calls.find((c) => c.cmd === "target");
  assert.deepEqual(target.args, {}, "no preference when Quick Chat was closed");
  const cap = ctx.calls.find((c) => c.cmd === "capture");
  assert.deepEqual(cap.args, { windowId: 42, maxEdge: 4096 }, "only the target window");
  assert.deepEqual(
    ctx.sent.map((s) => [s.channel, s.phase]),
    [
      ["qc-appshot", "pending"],
      ["qc-appshot", "done"],
    ],
  );
  const shot = ctx.sent[1];
  assert.equal(shot.name, "Fake App window.png");
  assert.ok(shot.bytes instanceof Uint8Array);
  assert.deepEqual([...shot.bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(shot.key, ctx.sent[0].key);
  await done(ctx);
});

test("trigger with Quick Chat open: captures the app you were in before", async () => {
  const ctx = setup({ settings: { enabled: true, commandCommand: false }, previousApp: "com.apple.Safari" });
  ctx.composer.visible = true;
  await ctx.a.trigger();
  assert.deepEqual(ctx.calls.find((c) => c.cmd === "target").args, { prefer: "com.apple.Safari" });
  await done(ctx);
});

test("a gesture's own target is used, without asking the helper", async () => {
  const ctx = setup({ settings: { enabled: true, commandCommand: true } });
  await ctx.a.apply();
  assert.equal(ctx.a.view().watching, true);
  const before = ctx.sent.length;
  await ctx.helper.call("emit", { event: "gesture", target: { app: "Notes", windowId: 7 } });
  for (let i = 0; i < 100 && ctx.sent.length < before + 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.sent.at(-1).name, "Notes window.png");
  assert.ok(!ctx.calls.some((c) => c.cmd === "target"));
  assert.deepEqual(ctx.calls.find((c) => c.cmd === "capture").args, { windowId: 7, maxEdge: 4096 });
  await done(ctx);
});

test("Quick Chat closing mid-capture drops the picture", async () => {
  const ctx = setup({ settings: { enabled: true, commandCommand: false }, env: { FAKE_CAPTURE_MS: "150" } });
  const p = ctx.a.trigger();
  for (let i = 0; i < 100 && !ctx.sent.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctx.sent[0].phase, "pending");
  ctx.composer.sessionId++; // closed and reopened
  assert.deepEqual(await p, { ok: false, reason: "closed" });
  assert.equal(ctx.sent.length, 1, "nothing after pending");
  await done(ctx);
});

test("errors: window gone, Screen Recording off, no window, no helper", async () => {
  {
    const ctx = setup({ settings: { enabled: true, commandCommand: false }, env: { FAKE_WINDOW: "404" } });
    assert.equal((await ctx.a.trigger()).reason, "not-found");
    assert.equal(ctx.sent.at(-1).phase, "error");
    assert.equal(ctx.sent.at(-1).error, MESSAGES["not-found"]);
    await done(ctx);
  }
  {
    const ctx = setup({ settings: { enabled: true, commandCommand: false }, env: { FAKE_SR: "0" } });
    assert.equal((await ctx.a.trigger()).reason, "screen-recording");
    assert.equal(ctx.sent.at(-1).error, MESSAGES["screen-recording"]);
    assert.equal(ctx.a.view().permissions.screenRecording, false);
    await done(ctx);
  }
  {
    const ctx = setup({ settings: { enabled: true, commandCommand: false }, env: { FAKE_WINDOW: "none" } });
    assert.equal((await ctx.a.trigger()).reason, "no-window");
    assert.deepEqual(
      ctx.sent.map((s) => s.phase),
      ["error"],
    );
    assert.match(ctx.sent[0].error, /No window of Fake App/);
    assert.ok(!ctx.calls.some((c) => c.cmd === "capture"));
    await done(ctx);
  }
  {
    const ctx = setup({ settings: { enabled: true, commandCommand: false }, binary: null });
    assert.equal((await ctx.a.trigger()).reason, "missing");
    assert.equal(ctx.sent.at(-1).error, MESSAGES.missing);
    assert.equal(ctx.spawned.length, 0);
    await done(ctx);
  }
});

test("a reply that isn't a PNG is refused", async () => {
  const ctx = setup({ settings: { enabled: true, commandCommand: false } });
  const realCall = ctx.helper.call;
  ctx.helper.call = (cmd, args, opts) => (cmd === "capture" ? realCall(cmd, { ...args, bytes: 64 }, opts) : realCall(cmd, args, opts));
  assert.equal((await ctx.a.trigger()).reason, "bad-image");
  assert.equal(ctx.sent.at(-1).phase, "error");
  await done(ctx);
});

test("refresh: re-reads permissions from a fresh helper while not watching", async () => {
  const ctx = setup({ settings: { enabled: true, commandCommand: false } });
  await ctx.a.refresh();
  assert.equal(ctx.spawned.length, 1);
  await ctx.a.refresh();
  assert.equal(ctx.spawned.length, 2, "restarted for a fresh answer");
  assert.deepEqual(ctx.a.view().permissions, { inputMonitoring: true, screenRecording: true });
  await done(ctx);
});

test("helper: stop() resolves once it exited; a call right after starts a new one", async () => {
  const ctx = setup();
  await ctx.helper.call("hello");
  const first = ctx.spawned[0];
  const stopped = ctx.helper.stop();
  const next = ctx.helper.call("hello");
  await stopped;
  assert.notEqual(first.exitCode ?? first.signalCode, null, "the first one exited");
  assert.equal((await next).ok, true);
  assert.equal(ctx.spawned.length, 2);
  await ctx.helper.stop();
});
