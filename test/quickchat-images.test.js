"use strict";
// Quick Chat images: validation, upload only on send, once per image, duplicate-safe new
// threads, and an explicit yes before T3's steering attachment send to an existing thread.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { validateImages, sniff, cleanName } = require("../src/main/quickchat/attachments");
const { QuickChat, describe: describeError } = require("../src/main/quickchat/controller");
const { T3Unavailable } = require("../src/main/t3/server");
const { McpProtocolError } = require("../src/main/t3/mcp");
const { T3Connection } = require("../src/main/t3/connection");
const { CredentialStore } = require("../src/main/t3/credentials");
const { startFakeT3, testCipher } = require("./fixtures/fake-t3");

const PNG = (n = 64) => {
  const b = Buffer.alloc(n);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(n, 8); // make each size distinct content
  return new Uint8Array(b);
};
const JPEG = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const GIF = () => new Uint8Array(Buffer.from("GIF89a......"));
const WEBP = () => new Uint8Array(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]));

test("types come from the contents, not the name", () => {
  assert.equal(sniff(Buffer.from(PNG())), "image/png");
  assert.equal(sniff(Buffer.from(JPEG())), "image/jpeg");
  assert.equal(sniff(Buffer.from(GIF())), "image/gif");
  assert.equal(sniff(Buffer.from(WEBP())), "image/webp");
  assert.equal(sniff(Buffer.from("<svg xmlns=...>")), null);
  assert.equal(sniff(Buffer.from("%PDF-1.7")), null);
  const [v] = validateImages([{ name: "photo.png", bytes: JPEG() }]);
  assert.equal(v.mimeType, "image/jpeg");
  assert.equal(v.name, "photo.jpg");
});

test("invalid images are refused before anything is uploaded", () => {
  assert.throws(() => validateImages([{ name: "evil.png", bytes: new Uint8Array(Buffer.from("#!/bin/sh\nrm -rf /")) }]), /isn't a PNG, JPEG, GIF or WebP/);
  assert.throws(() => validateImages([{ name: "x.png", bytes: new Uint8Array(0) }]), /empty/);
  assert.throws(() => validateImages([{ name: "big.png", bytes: PNG(10 * 1024 * 1024 + 1) }]), /up to 10 MB/);
  assert.throws(() => validateImages(Array.from({ length: 9 }, (_, i) => ({ name: `${i}.png`, bytes: PNG(64 + i) }))), /Up to 8/);
  assert.throws(() => validateImages([{ name: "x.png", bytes: "not bytes" }]), /no image data/);
  assert.equal(validateImages([{ name: "ok.png", bytes: PNG(10 * 1024 * 1024) }]).length, 1);
});

test("names are cleaned: no folders, control characters or wrong extensions, at most 255", () => {
  assert.equal(cleanName("../../etc/passwd", "image/png", 0), "passwd.png");
  assert.equal(cleanName("a\u0000b\u001f.png", "image/png", 0), "ab.png");
  assert.equal(cleanName("", "image/webp", 2), "Image 3.webp");
  assert.equal(cleanName("shot.jpeg", "image/jpeg", 0), "shot.jpeg");
  assert.ok(cleanName("x".repeat(400), "image/png", 0).length <= 255);
});

// ---------- against a fake T3 ----------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-qc-img-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const CAPS = { providers: [{ providerInstanceId: "claudeAgent", displayName: "Claude", models: [{ id: "opus", label: "Opus" }], constraints: [] }] };
const PROJECTS = [{ id: "p1", title: "Demo", workspaceRoot: "/x/demo", updatedAt: "2026-12-01T00:00:00Z" }];

async function setup() {
  const t3 = await startFakeT3();
  const st = t3.state;
  const launches = new Map();
  st.launchCount = 0;
  st.threadState = "completed";
  st.tools.orchestrator_capabilities = (_a, tok) => ({ ...CAPS, runtimeMode: tok.access });
  st.tools.t3_project_list = () => ({ projects: PROJECTS });
  st.tools.t3_thread_list = () => ({ threads: [{ threadId: "t1", title: "Thread one", status: st.threadState, runtimeMode: "approval-required" }] });
  st.tools.t3_thread_launch = (a) => {
    for (const att of a.attachments ?? []) {
      const u = st.uploads.get(att.id);
      if (!u?.bytes) throw new Error(`attachment ${att.id} wasn't uploaded`);
    }
    if (!launches.has(a.clientRequestId)) {
      st.launchCount++;
      launches.set(a.clientRequestId, `thread-${launches.size + 1}`);
    }
    return { threadId: launches.get(a.clientRequestId), projectId: a.projectId };
  };
  st.tools.t3_thread_send = (a) => ({ threadId: a.threadId, messageId: "m", runId: "r", status: "queued", delivery: "queued" });
  st.attachmentSends = 0;
  st.tools.t3_thread_send_attachments = (a) => {
    st.attachmentSends++;
    return { threadId: a.threadId, messageId: "m", runId: "r", status: "running" };
  };
  const store = new CredentialStore({ file: path.join(tmp, `c${n++}.bin`), service: "s", cipher: testCipher() });
  const conn = new T3Connection({ store, clientName: "t", clientVersion: "0", home: t3.home, openExternal: (u) => t3.browser(u) });
  await conn.connect();
  let mem = {};
  const qc = new QuickChat({ connection: conn, memory: { get: () => mem, set: (v) => (mem = v) } });
  await qc.load();
  return { t3, st, conn, qc, done: () => t3.close() };
}
const launchChoice = (images, prompt = "Look at this") => ({ prompt, projectId: "p1", providerInstanceId: "claudeAgent", model: "opus", runtimeMode: "approval-required", images });
const calls = (st, name) => st.toolCalls.filter((c) => c.name === name);

test("a new thread with images: uploaded on send, to T3's own address, then one launch", async () => {
  const s = await setup();
  try {
    const r = await s.qc.submit(launchChoice([{ name: "a.png", bytes: PNG(100) }, { name: "b.jpg", bytes: JPEG() }]));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.summary.images, 2);
    assert.equal(calls(s.st, "t3_attachment_prepare_upload").length, 2);
    // Fake T3 also names an evil uploadUrl; the app ignores it and posts to its own origin.
    assert.equal(s.st.uploadPosts.length, 2);
    assert.ok(s.st.uploadPosts.every((p) => p.auth === null), "no bearer token on uploads");
    assert.deepEqual(s.st.uploadPosts.map((p) => p.size), [100, 8]);
    const a = calls(s.st, "t3_thread_launch")[0].arguments;
    assert.equal(a.attachments.length, 2);
    assert.deepEqual(a.attachments.map((x) => [x.type, x.mimeType, x.name]), [["image", "image/png", "a.png"], ["image", "image/jpeg", "b.jpg"]]);
    assert.equal(s.st.launchCount, 1);
  } finally {
    await s.done();
  }
});

test("images alone are enough to send; the thread is titled Image", async () => {
  const s = await setup();
  try {
    const r = await s.qc.submit(launchChoice([{ name: "a.png", bytes: PNG() }], ""));
    assert.equal(r.ok, true, r.error);
    const a = calls(s.st, "t3_thread_launch")[0].arguments;
    assert.equal(a.title, "Image");
    assert.equal("message" in a, false);
  } finally {
    await s.done();
  }
});

test("nothing is uploaded when the choice is invalid or the images are", async () => {
  const s = await setup();
  try {
    assert.equal((await s.qc.submit({ ...launchChoice([{ name: "a.png", bytes: PNG() }]), runtimeMode: "full-access" })).ok, false);
    assert.equal((await s.qc.submit(launchChoice([{ name: "a.txt", bytes: new Uint8Array(Buffer.from("hello")) }]))).ok, false);
    assert.equal(calls(s.st, "t3_attachment_prepare_upload").length, 0);
    assert.equal(s.st.uploadPosts.length, 0);
  } finally {
    await s.done();
  }
});

test("after a lost answer, retrying reuses the uploads and the request id: one agent, no re-upload", async () => {
  const s = await setup();
  try {
    s.conn.client.timeoutMs = 150;
    s.st.hooks.beforeTool = (name) => name === "t3_thread_launch" && new Promise((r) => setTimeout(r, 400));
    const choice = launchChoice([{ name: "a.png", bytes: PNG(200) }]);
    assert.equal((await s.qc.submit(choice)).ok, false);
    await new Promise((r) => setTimeout(r, 500));
    s.st.hooks.beforeTool = null;
    s.conn.client.timeoutMs = 15_000;
    assert.equal((await s.qc.submit(choice)).ok, true);
    assert.equal(s.st.launchCount, 1);
    assert.equal(s.st.uploadPosts.length, 1, "uploaded once");
    const [a, b] = calls(s.st, "t3_thread_launch").map((c) => c.arguments);
    assert.equal(a.clientRequestId, b.clientRequestId);
    assert.deepEqual(a.attachments, b.attachments);
  } finally {
    await s.done();
  }
});

test("a failed upload is reported; the next try uploads only what's missing", async () => {
  const s = await setup();
  try {
    let fail = true;
    const realFetch = s.conn.fetchImpl;
    s.conn.fetchImpl = async (url, init) => {
      if (String(url).includes("/api/attachments/upload/") && s.st.uploadPosts.length >= 1 && fail) {
        fail = false;
        throw new Error("connection reset");
      }
      return realFetch(url, init);
    };
    const choice = launchChoice([{ name: "a.png", bytes: PNG(300) }, { name: "b.png", bytes: PNG(301) }]);
    const r = await s.qc.submit(choice);
    assert.equal(r.ok, false);
    assert.equal(s.st.launchCount, 0);
    assert.equal((await s.qc.submit(choice)).ok, true);
    assert.equal(calls(s.st, "t3_attachment_prepare_upload").length, 3, "a once, b twice");
    assert.equal(s.st.launchCount, 1);
  } finally {
    await s.done();
  }
});

test("images to an existing thread need an explicit yes, worded for a running agent", async () => {
  const s = await setup();
  try {
    s.st.threadState = "running";
    const choice = { prompt: "Also this", projectId: "p1", threadId: "t1", images: [{ name: "a.png", bytes: PNG() }] };
    const ask = await s.qc.submit(choice);
    assert.equal(ask.ok, false);
    assert.equal(ask.confirm.steers, true);
    assert.equal(s.st.uploadPosts.length, 0, "nothing uploaded before the yes");
    assert.equal(s.st.attachmentSends, 0);
    // A made-up or stale token isn't a yes.
    assert.ok((await s.qc.submit({ ...choice, confirmed: "yes" })).confirm);
    s.st.threadState = "completed";
    const stale = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.ok(stale.confirm, "the thread's state changed, so it asks again");
    assert.equal(stale.confirm.steers, false);
    assert.equal(stale.confirm.changed, true, "and says it changed since the yes");
    const ok = await s.qc.submit({ ...choice, confirmed: stale.confirm.token });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(s.st.attachmentSends, 1);
    // Text-only messages to the same thread still just queue, with no question.
    s.qc.lastSent = null;
    const text = await s.qc.submit({ prompt: "Text only", projectId: "p1", threadId: "t1" });
    assert.equal(text.ok, true, text.error);
    assert.equal(calls(s.st, "t3_thread_send").at(-1).arguments.mode, "queue");
  } finally {
    await s.done();
  }
});

test("an unclear attachment send to a thread is never resent without asking again, with a warning", async () => {
  const s = await setup();
  try {
    const choice = { prompt: "Also this", projectId: "p1", threadId: "t1", images: [{ name: "a.png", bytes: PNG() }] };
    const ask = await s.qc.submit(choice);
    s.conn.client.timeoutMs = 150;
    s.st.hooks.beforeTool = (name) => name === "t3_thread_send_attachments" && new Promise((r) => setTimeout(r, 400));
    const lost = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(lost.ok, false);
    assert.equal(lost.retrySafe, false);
    assert.doesNotMatch(lost.error, /won't send it twice/, "no duplicate guarantee for a send that has none");
    assert.match(lost.error, /may deliver it twice/);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(s.st.attachmentSends, 1);
    s.st.hooks.beforeTool = null;
    s.conn.client.timeoutMs = 15_000;
    const again = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.ok(again.confirm, "asks again");
    assert.equal(again.confirm.maybeSent, true);
    assert.equal(s.st.attachmentSends, 1, "not resent on its own");
  } finally {
    await s.done();
  }
});

test("a confirmed session loss on the attachment send isn't retried automatically either", async () => {
  const s = await setup();
  try {
    const choice = { prompt: "x", projectId: "p1", threadId: "t1", images: [{ name: "a.png", bytes: PNG() }] };
    const ask = await s.qc.submit(choice);
    // The session drops after the uploads and the recheck, right before the send: T3 answers it with a 404.
    const clientFetch = s.conn.client.fetch;
    s.conn.client.fetch = (url, init) => {
      if (typeof init?.body === "string" && init.body.includes("t3_thread_send_attachments")) s.t3.dropSessions();
      return clientFetch(url, init);
    };
    const r = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(s.st.attachmentSends, 0, "not resent after the 404");
    assert.equal(r.ok, false);
    assert.match(r.error, /nothing was sent/);
  } finally {
    await s.done();
  }
});

// ---------- regression: state rechecked after uploads, honest errors, scoped upload references ----------

const threadChoice = (prompt = "Also this", bytes = PNG(500)) => ({ prompt, projectId: "p1", threadId: "t1", images: [{ name: "a.png", bytes }] });

test("the thread is looked up again after the uploads; if it started running, it asks again and sends nothing", async () => {
  const s = await setup();
  try {
    const choice = threadChoice();
    const ask = await s.qc.submit(choice);
    assert.equal(ask.confirm.steers, false);
    // The agent starts while the image is uploading.
    s.st.hooks.beforeTool = (name) => {
      if (name === "t3_attachment_prepare_upload") s.st.threadState = "running";
    };
    const again = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(again.ok, false);
    assert.ok(again.confirm, "asks again");
    assert.equal(again.confirm.changed, true);
    assert.equal(again.confirm.steers, true);
    assert.equal(s.st.attachmentSends, 0, "nothing sent on the old yes");
    assert.equal(s.st.uploadPosts.length, 1);
    s.st.hooks.beforeTool = null;
    // A yes for the new state sends it, reusing the upload.
    const ok = await s.qc.submit({ ...choice, confirmed: again.confirm.token });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(s.st.attachmentSends, 1);
    assert.equal(s.st.uploadPosts.length, 1, "not uploaded again");
    assert.equal(calls(s.st, "t3_attachment_prepare_upload").length, 1);
  } finally {
    await s.done();
  }
});

test("a thread that stopped running while uploading also needs a fresh yes; one that vanished sends nothing", async () => {
  const s = await setup();
  try {
    s.st.threadState = "running";
    const choice = threadChoice();
    const ask = await s.qc.submit(choice);
    assert.equal(ask.confirm.steers, true);
    s.st.hooks.beforeTool = (name) => {
      if (name === "t3_attachment_prepare_upload") s.st.threadState = "completed";
    };
    const again = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(again.confirm?.changed, true);
    assert.equal(again.confirm.steers, false);
    // Now the thread disappears before the next try's send.
    s.st.hooks.beforeTool = null;
    const list = s.st.tools.t3_thread_list;
    let n = 0;
    s.st.tools.t3_thread_list = (a) => (++n >= 2 ? { threads: [] } : list(a));
    const gone = await s.qc.submit({ ...choice, confirmed: again.confirm.token });
    assert.equal(gone.ok, false);
    assert.match(gone.error, /isn't in this project anymore/);
    assert.equal(s.st.attachmentSends, 0);
  } finally {
    await s.done();
  }
});

test("a failed recheck after uploading sends nothing and says so", async () => {
  const s = await setup();
  try {
    const choice = threadChoice();
    const ask = await s.qc.submit(choice);
    const list = s.st.tools.t3_thread_list;
    let n = 0;
    s.st.tools.t3_thread_list = (a) => {
      if (++n >= 2) throw new Error("database busy");
      return list(a);
    };
    const r = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(r.ok, false);
    assert.match(r.error, /nothing was sent/);
    assert.doesNotMatch(r.error, /twice/);
    assert.equal(s.st.attachmentSends, 0);
  } finally {
    await s.done();
  }
});

test("errors for T3's attachment send never promise duplicate protection", () => {
  for (const err of [new T3Unavailable("T3 Code didn't answer."), new McpProtocolError("the stream ended without an answer"), new Error("socket hang up")]) {
    const msg = describeError(err, { retryable: false });
    assert.doesNotMatch(msg, /won't send it twice|can't run it twice|safe/i, msg);
    assert.match(msg, /may deliver it twice/);
  }
  // Retryable sends still say they're safe to retry.
  assert.match(describeError(new T3Unavailable("T3 Code didn't answer."), { retryable: true }), /won't send it twice/);
  // A failed upload means nothing was sent.
  const up = describeError(Object.assign(new T3Unavailable("T3 Code didn't accept a.png (500)."), { imageName: "a.png" }), { phase: "upload" });
  assert.match(up, /Couldn't upload a\.png, so nothing was sent/);
  assert.doesNotMatch(up, /twice/);
});

test("a failed upload to an existing thread reports that nothing was sent", async () => {
  const s = await setup();
  try {
    const choice = threadChoice();
    const ask = await s.qc.submit(choice);
    const realFetch = s.conn.fetchImpl;
    s.conn.fetchImpl = async (url, init) => {
      if (String(url).includes("/api/attachments/upload/")) throw new Error("connection reset");
      return realFetch(url, init);
    };
    const r = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(r.ok, false);
    assert.match(r.error, /nothing was sent/);
    assert.doesNotMatch(r.error, /twice/);
    assert.equal(s.st.attachmentSends, 0);
    assert.equal(s.qc.maybeSent.size, 0, "not flagged as maybe sent");
  } finally {
    await s.done();
  }
});

/** Makes the launch fail once with a lost answer, so its uploads are kept for a retry. */
async function failLaunchOnce(s, choice) {
  s.conn.client.timeoutMs = 150;
  s.st.hooks.beforeTool = (name) => name === "t3_thread_launch" && new Promise((r) => setTimeout(r, 400));
  assert.equal((await s.qc.submit(choice)).ok, false);
  await new Promise((r) => setTimeout(r, 500));
  s.st.hooks.beforeTool = null;
  s.conn.client.timeoutMs = 15_000;
}

test("upload references are reused only for the same message and target", async () => {
  const s = await setup();
  try {
    const bytes = PNG(700);
    await failLaunchOnce(s, launchChoice([{ name: "a.png", bytes }], "First wording"));
    assert.equal(s.st.uploadPosts.length, 1);
    // A different message with the same image is a different submission: uploaded afresh.
    const r = await s.qc.submit(launchChoice([{ name: "a.png", bytes }], "Second wording"));
    assert.equal(r.ok, true, r.error);
    assert.equal(s.st.uploadPosts.length, 2);
    const ids = calls(s.st, "t3_thread_launch").map((c) => c.arguments.attachments[0].id);
    assert.notEqual(ids.at(-1), ids[0], "not the first submission's upload");
  } finally {
    await s.done();
  }
});

test("upload references belong to one sign-in: after signing in again they're uploaded afresh", async () => {
  const s = await setup();
  try {
    const choice = launchChoice([{ name: "a.png", bytes: PNG(800) }]);
    await failLaunchOnce(s, choice);
    const before = s.conn.sessionKey();
    await s.conn.connect(); // a new sign-in
    assert.notEqual(s.conn.sessionKey(), before);
    assert.doesNotMatch(s.conn.sessionKey(), new RegExp(s.conn.cred.token.slice(0, 12)), "not derived from the token");
    const r = await s.qc.submit(choice);
    assert.equal(r.ok, true, r.error);
    assert.equal(s.st.uploadPosts.length, 2, "uploaded again for the new sign-in");
    // Still one agent: the request id is the same.
    assert.equal(s.st.launchCount, 1);
  } finally {
    await s.done();
  }
});

test("a sign-in change during the uploads sends nothing", async () => {
  const s = await setup();
  try {
    s.st.hooks.beforeTool = (name) => {
      if (name === "t3_attachment_prepare_upload") s.conn.cred = { ...s.conn.cred }; // what connect() does: a new sign-in object
    };
    const r = await s.qc.submit(launchChoice([{ name: "a.png", bytes: PNG(900) }]));
    assert.equal(r.ok, false);
    assert.match(r.error, /sign-in changed while sending, so nothing was sent/);
    assert.equal(s.st.launchCount, 0);
  } finally {
    await s.done();
  }
});

test("closing Quick Chat forgets upload references", async () => {
  const s = await setup();
  try {
    const choice = launchChoice([{ name: "a.png", bytes: PNG(1000) }]);
    await failLaunchOnce(s, choice);
    assert.equal(s.qc.uploaded.size, 1);
    s.qc.discardImages();
    assert.equal(s.qc.uploaded.size, 0);
    assert.equal((await s.qc.submit(choice)).ok, true);
    assert.equal(s.st.uploadPosts.length, 2);
    assert.equal(s.st.launchCount, 1, "the request id still prevents a second agent");
  } finally {
    await s.done();
  }
});

test("a sign-in change during the recheck sends nothing: old uploads never go out on a new sign-in", async () => {
  const s = await setup();
  try {
    const choice = threadChoice();
    const ask = await s.qc.submit(choice);
    let lists = 0;
    s.st.hooks.beforeTool = (name) => {
      if (name === "t3_thread_list" && ++lists === 2) s.conn.cred = { ...s.conn.cred }; // a new sign-in mid-recheck
    };
    const r = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    assert.equal(r.ok, false);
    assert.match(r.error, /sign-in changed while sending, so nothing was sent/);
    assert.equal(s.st.attachmentSends, 0);
  } finally {
    await s.done();
  }
});

test("connection.call refuses a call meant for another sign-in", async () => {
  const s = await setup();
  try {
    const key = s.conn.sessionKey();
    s.conn.cred = { ...s.conn.cred };
    await assert.rejects(s.conn.call("t3_thread_send_attachments", { threadId: "t1", attachments: [] }, { sessionKey: key }), { code: "session_changed" });
    assert.equal(s.st.attachmentSends, 0);
  } finally {
    await s.done();
  }
});

test("closing Quick Chat mid-send stops a send with images before it reaches T3", async () => {
  const s = await setup();
  try {
    s.st.hooks.beforeTool = (name) => {
      if (name === "t3_attachment_prepare_upload") s.qc.discardImages(); // Escape while uploading
    };
    const r = await s.qc.submit(launchChoice([{ name: "a.png", bytes: PNG(1100) }]));
    assert.equal(r.ok, false);
    assert.match(r.error, /Quick Chat closed, so nothing was sent/);
    assert.equal(s.st.launchCount, 0);
    assert.equal(s.qc.uploaded.size, 0, "nothing it uploaded is kept");
    // Text-only sends aren't affected by closing.
    s.st.hooks.beforeTool = (name) => {
      if (name === "t3_thread_launch") s.qc.discardImages();
    };
    assert.equal((await s.qc.submit(launchChoice(undefined, "Just text"))).ok, true);
  } finally {
    await s.done();
  }
});

test("a lookup failure before anything is sent says nothing was sent, without a duplicate promise", async () => {
  const s = await setup();
  try {
    s.st.tools.t3_thread_list = () => {
      throw new Error("database busy");
    };
    const r = await s.qc.submit(threadChoice());
    assert.equal(r.ok, false);
    assert.match(r.error, /^Nothing was sent\./);
    assert.doesNotMatch(r.error, /twice/);
  } finally {
    await s.done();
  }
});

test("a yes without images isn't a yes: nothing is sent", async () => {
  const s = await setup();
  try {
    const ask = await s.qc.submit(threadChoice());
    const r = await s.qc.submit({ prompt: "Also this", projectId: "p1", threadId: "t1", images: [], confirmed: ask.confirm.token });
    assert.equal(r.ok, false);
    assert.match(r.error, /images were removed/);
    assert.equal(calls(s.st, "t3_thread_send").length, 0);
    assert.equal(s.st.attachmentSends, 0);
  } finally {
    await s.done();
  }
});

test("after an unclear attachment send, a confirmed retry uploads afresh instead of reusing claimed uploads", async () => {
  const s = await setup();
  try {
    const choice = threadChoice();
    const ask = await s.qc.submit(choice);
    s.conn.client.timeoutMs = 150;
    s.st.hooks.beforeTool = (name) => name === "t3_thread_send_attachments" && new Promise((r) => setTimeout(r, 400));
    assert.equal((await s.qc.submit({ ...choice, confirmed: ask.confirm.token })).ok, false);
    await new Promise((r) => setTimeout(r, 500));
    s.st.hooks.beforeTool = null;
    s.conn.client.timeoutMs = 15_000;
    assert.equal(s.qc.uploaded.size, 0);
    const again = await s.qc.submit({ ...choice, confirmed: ask.confirm.token });
    const ok = await s.qc.submit({ ...choice, confirmed: again.confirm.token });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(s.st.uploadPosts.length, 2, "uploaded again");
    const [a, b] = calls(s.st, "t3_thread_send_attachments").map((c) => c.arguments.attachments[0].id);
    assert.notEqual(a, b);
  } finally {
    await s.done();
  }
});
