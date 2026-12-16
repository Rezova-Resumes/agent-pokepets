"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fixtureSql } = require("./fixtures/sqlite");
const { CodexReadSource } = require("../src/main/sources/codex-read");
const { FrontApp } = require("../src/main/sources/front-app");
const { mergeSessions } = require("../src/main/sessions");

const CODEX = "com.openai.codex";
const OTHER = "com.apple.Terminal";
const A = "019ad10b-187b-7e8b-abcd-1234567890ab";
const B = "019ad10b-187b-7e8b-abcd-1234567890cd";

function fixture(t, frontApp = new FrontApp()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-codex-read-"));
  const db = path.join(dir, "state.sqlite");
  const sql = (statement) => fixtureSql(db, statement);
  sql("create table thread_read_receipts(thread_id text primary key, first_unread_turn text, last_published_turn text)");
  const receipt = (id, turn) => sql(`insert or replace into thread_read_receipts values ('${id}', null, '${turn}')`);
  const ready = (id, turn) => ({
    source: "codex", status: "ready", codexThreadId: id, completedTurnId: turn, reviewKey: `${id}:${turn}`, updatedAt: Date.now(),
  });
  const hooks = [ready(A, "one")];
  const settings = { sources: { codex: true } };
  const reviewed = {};
  const cards = (codexRead) => mergeSessions({ hooks, settings, reviewed, codexRead });
  const read = new CodexReadSource({ db, frontApp, sessions: () => cards() });
  t.after(() => {
    read.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const poll = async (startup = false) => {
    if (startup) read.start(60_000);
    else read.poll();
    // A repeated poll may have no change event. macOS reads via a child process.
    if (read.inFlight) await once(read.inFlight, "close");
  };
  const visible = () => cards((s) => read.hasRead(s));
  return { frontApp, read, hooks, reviewed, settings, ready, receipt, sql, poll, visible };
}

test("background receipts stay held across polls until Codex returns, including multiple threads", async (t) => {
  const { frontApp, read, hooks, ready, receipt, poll, visible } = fixture(t);
  frontApp.on("change", () => read.releasePending());
  frontApp.record(OTHER);
  receipt(A, "one");
  await poll();
  assert.equal(visible().length, 1);
  assert.equal(read.needsFrontApp(visible()), true);
  frontApp.record(null);
  await poll();
  assert.equal(visible().length, 1, "losing focus information cannot release a hold");
  frontApp.record(OTHER);
  hooks.push(ready(B, "two"));
  receipt(B, "two");
  await poll();
  assert.equal(visible().length, 2);
  frontApp.record(CODEX);
  assert.deepEqual(visible(), [], "no extra database poll needed");
  assert.equal(read.needsFrontApp(visible()), false);
  frontApp.record(OTHER);
  hooks[0] = ready(A, "three");
  await poll();
  assert.deepEqual(visible(), [hooks[0]], "the old receipt cannot clear a later turn");
  receipt(A, "three");
  await poll();
  assert.deepEqual(visible(), [hooks[0]], "a new background receipt cannot reopen another confirmed turn");
});

test("startup history, foreground and unknown focus trust receipts without reviving old cards", async (t) => {
  const { frontApp, read, hooks, ready, receipt, poll, visible } = fixture(t);
  frontApp.record(OTHER);
  receipt(A, "one");
  await poll(true);
  assert.deepEqual(visible(), []);
  for (const [turn, app] of [["two", CODEX], ["three", null], ["four", undefined]]) {
    hooks[0] = ready(A, turn);
    receipt(A, turn);
    frontApp.record(app);
    await poll();
    assert.deepEqual(visible(), []);
    frontApp.record(OTHER);
    await poll();
    assert.deepEqual(visible(), []);
  }
  assert.equal(read.releasePending(), false);
});

test("mark unread revokes a hold, and dismissal, expiry or disabling Codex stop sampling", async (t) => {
  const { frontApp, read, hooks, reviewed, settings, ready, receipt, sql, poll, visible } = fixture(t);
  frontApp.record(OTHER);
  receipt(A, "one");
  await poll();
  sql("update thread_read_receipts set first_unread_turn='one'");
  await poll();
  frontApp.record(CODEX);
  assert.equal(read.releasePending(), false);
  assert.equal(visible().length, 1);
  frontApp.record(OTHER);
  receipt(A, "one");
  await poll();
  reviewed[hooks[0].reviewKey] = Date.now();
  assert.equal(read.needsFrontApp(visible()), false);
  await poll();
  assert.equal(read.pending.size, 0);
  hooks[0] = ready(A, "two");
  assert.equal(read.needsFrontApp(visible()), true);
  settings.sources.codex = false;
  assert.equal(read.needsFrontApp(visible()), false);
  settings.sources.codex = true;
  hooks[0].updatedAt -= 61 * 60_000;
  assert.equal(read.needsFrontApp(visible()), false);
  assert.equal(read.needsFrontApp([ready(A, null), ready(null, "cli"), { ...ready(A, "two"), status: "working" }]), false);
});

test("without a macOS sampler, matching receipts still clear immediately", async (t) => {
  const { read, receipt, poll, visible } = fixture(t, null);
  assert.equal(read.needsFrontApp(visible()), false);
  receipt(A, "one");
  await poll();
  assert.deepEqual(visible(), []);
});

test("a receipt racing the first focus sample waits for a decision", async (t) => {
  const { frontApp, read, receipt, poll, visible } = fixture(t);
  const first = Promise.withResolvers();
  frontApp.read = () => first.promise;
  const sampling = frontApp.sample();
  receipt(A, "one");
  await poll();
  assert.equal(visible().length, 1);
  first.resolve(OTHER);
  await sampling;
  await poll();
  assert.equal(visible().length, 1);
  frontApp.record(CODEX);
  assert.equal(read.releasePending(), true);
  assert.deepEqual(visible(), []);
});
