"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openSessionDestination } = require("../src/main/session-destination");

test("session handoff opens exact deep links and treats T3 window activation as best-effort", async (t) => {
  const calls = [];
  const shell = { openExternal: async (...args) => calls.push(args) };
  const openApp = async (bundleId) => {
    calls.push(bundleId);
    throw new Error("window activation failed");
  };
  for (const url of ["t3code://threads/fixture-env/fixture-thread", "codex://threads/fixture-thread"]) {
    await openSessionDestination({ open: { kind: "url", url } }, { shell, openApp, platform: "darwin" });
  }
  assert.deepEqual(calls, [
    ["t3code://threads/fixture-env/fixture-thread", { activate: true }],
    "com.t3tools.t3code",
    ["codex://threads/fixture-thread", { activate: true }],
  ]);

  t.mock.method(shell, "openExternal", async () => { throw new Error("no handler"); });
  await assert.rejects(openSessionDestination({ open: { kind: "url", url: "t3code://threads/e/t" } }, { shell, openApp, platform: "darwin" }), /open the thread link/);
  assert.equal(calls.length, 3);
});

test("session handoff awaits the terminal app and reports unavailable app, folder, and destination", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-route-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const openApp = t.mock.fn(async () => {});
  const shell = { openPath: t.mock.fn(async () => "") };
  const terminal = { open: { kind: "app", bundleId: "com.apple.Terminal" }, cwd };
  await openSessionDestination(terminal, { shell, openApp, platform: "darwin" });
  assert.deepEqual(openApp.mock.calls[0].arguments, ["com.apple.Terminal"]);
  assert.equal(shell.openPath.mock.callCount(), 0);
  openApp.mock.mockImplementation(async () => { throw new Error("application missing"); });
  await assert.rejects(openSessionDestination(terminal, { shell, openApp, platform: "darwin" }), /open the session app/);
  assert.equal(shell.openPath.mock.callCount(), 0);

  await openSessionDestination({ cwd }, { shell });
  assert.deepEqual(shell.openPath.mock.calls[0].arguments, [cwd]);
  shell.openPath.mock.mockImplementation(async () => "access denied");
  await assert.rejects(openSessionDestination({ cwd }, { shell }), /folder unavailable/);
  await assert.rejects(openSessionDestination({ cwd: path.join(cwd, "removed") }, { shell }), /folder unavailable/);
  assert.equal(shell.openPath.mock.callCount(), 2);
  await assert.rejects(openSessionDestination({}, { shell }), /No session destination/);
  await assert.rejects(openSessionDestination(undefined, { shell }), /no longer available/);
});
