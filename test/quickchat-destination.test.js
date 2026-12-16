"use strict";
// Quick Chat's controller against a destination that isn't T3: the seam later destinations
// (Claude Code, Codex, other orchestrators) plug into. T3 itself is covered by quickchat.test.js
// and quickchat-images.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const { QuickChat } = require("../src/main/quickchat/controller");
const { QuickChatError } = require("../src/main/quickchat/model");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex");

/** A destination with no T3 in it. `fail` makes the next send throw; `notRun` says it didn't run. */
function fakeDestination() {
  const d = {
    id: "fake",
    kind: "agent",
    label: "Fake",
    sends: [],
    uploads: 0,
    session: "s1",
    fail: null,
    view: () => ({ status: "connected", access: "approval-required", error: null, label: "Fake", readIssue: null }),
    load: async () => ({ view: d.view(), ready: true, projects: [{ id: "p1", title: "Demo" }], providers: [{ id: "fake", name: "Fake", models: [] }] }),
    unlock() {},
    threads: async () => [{ id: "t1", title: "One" }],
    snapshot: async (choice) => ({ choice }),
    recheck: async (_c, snap) => snap,
    pendingAttachments: (images) => images.map(() => ({ id: "pending" })),
    plan(choice, _snap, { clientRequestId, attachments }) {
      if (!choice.prompt) throw new QuickChatError("Type a message first.");
      const toThread = Boolean(choice.threadId);
      const confirm = toThread && attachments.length > 0;
      return { args: { prompt: choice.prompt, clientRequestId, attachments }, retryable: !confirm, confirm, summary: { kind: toThread ? "send" : "launch", projectId: choice.projectId, thread: toThread ? "One" : undefined, title: choice.prompt, steers: false } };
    },
    sessionKey: () => d.session,
    uploadImage: async () => ({ id: `img-${++d.uploads}` }),
    async send(plan) {
      d.sends.push(plan.args);
      if (d.fail) {
        const err = d.fail;
        d.fail = null;
        throw err;
      }
      return { threadId: "new-thread" };
    },
    sentCalls: 0,
    sent() {
      d.sentCalls++;
    },
    notExecuted: (err) => err?.notRun === true,
    sessionChanged: (err) => err?.sessionChanged === true,
    sessionChangedResult: () => ({ ok: false, error: "Signed in again, so nothing was sent.", retrySafe: true }),
    describe: (err) => err?.message ?? "Something went wrong.",
  };
  return d;
}

function setup() {
  const dest = fakeDestination();
  let mem = {};
  let t = 1_000_000;
  const sent = [];
  const qc = new QuickChat({ destination: dest, memory: { get: () => mem, set: (v) => (mem = v) }, onSent: (x) => sent.push(x), now: () => t });
  return { dest, qc, sent, mem: () => mem, tick: (ms) => (t += ms) };
}

const choice = { prompt: "Build it", projectId: "p1", providerInstanceId: "fake", model: "m" };

test("load passes the destination's view, projects and providers through", async () => {
  const { qc } = setup();
  const v = await qc.load();
  assert.equal(v.ready, true);
  assert.equal(v.connection.label, "Fake");
  assert.deepEqual(v.projects.map((p) => p.id), ["p1"]);
  assert.equal(v.providers[0].name, "Fake");
});

test("load without a ready destination says why and offers nothing", async () => {
  const { qc, dest } = setup();
  dest.load = async () => ({ view: dest.view(), ready: false, error: "Not signed in." });
  const v = await qc.load();
  assert.equal(v.ready, false);
  assert.equal(v.error, "Not signed in.");
  assert.equal(v.projects, undefined);
});

test("a send goes through the destination once and clears the draft", async () => {
  const { qc, dest, sent } = setup();
  qc.setDraft("Build it");
  const r = await qc.submit(choice);
  assert.equal(r.ok, true);
  assert.equal(r.result.threadId, "new-thread");
  assert.equal(dest.sends.length, 1);
  assert.equal(dest.sentCalls, 1);
  assert.equal(sent.length, 1);
  assert.equal(qc.draft, "");
  // The same message right away is refused.
  const again = await qc.submit(choice);
  assert.equal(again.ok, false);
  assert.equal(dest.sends.length, 1);
});

test("an unclear send keeps its request id for the retry", async () => {
  const { qc, dest } = setup();
  dest.fail = new Error("Connection lost.");
  const first = await qc.submit(choice);
  assert.equal(first.ok, false);
  assert.equal(first.retrySafe, true);
  const second = await qc.submit(choice);
  assert.equal(second.ok, true);
  assert.equal(dest.sends[0].clientRequestId, dest.sends[1].clientRequestId);
});

test("a choice the destination refuses never reaches send", async () => {
  const { qc, dest } = setup();
  const r = await qc.submit({ ...choice, prompt: "" });
  assert.equal(r.ok, false);
  assert.equal(r.error, "Type a message first.");
  assert.equal(r.retrySafe, false);
  assert.equal(dest.sends.length, 0);
});

test("a send the destination flags with confirm asks first, then sends once with the yes", async () => {
  const { qc, dest } = setup();
  const withImage = { ...choice, threadId: "t1", images: [{ name: "a.png", bytes: PNG }] };
  const ask = await qc.submit(withImage);
  assert.equal(ask.ok, false);
  assert.ok(ask.confirm?.token);
  assert.equal(dest.uploads, 0, "nothing uploaded before the yes");
  const r = await qc.submit({ ...withImage, confirmed: ask.confirm.token });
  assert.equal(r.ok, true);
  assert.equal(dest.uploads, 1);
  assert.equal(dest.sends.length, 1);
});

test("an unclear send that can't be retried safely is flagged, and its uploads are dropped", async () => {
  const { qc, dest } = setup();
  const withImage = { ...choice, threadId: "t1", images: [{ name: "a.png", bytes: PNG }] };
  const ask = await qc.submit(withImage);
  dest.fail = new Error("Connection lost.");
  const r = await qc.submit({ ...withImage, confirmed: ask.confirm.token });
  assert.equal(r.ok, false);
  assert.equal(r.retrySafe, false);
  assert.equal(qc.maybeSent.size, 1);
  assert.equal(qc.uploaded.size, 0);
});

test("a sign-in change during the send is the destination's message", async () => {
  const { qc, dest } = setup();
  dest.fail = Object.assign(new Error("changed"), { sessionChanged: true });
  const r = await qc.submit(choice);
  assert.deepEqual(r, { ok: false, error: "Signed in again, so nothing was sent.", retrySafe: true });
});
