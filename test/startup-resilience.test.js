"use strict";
// Startup must not depend on the Keychain, and the pet must find its way onto the screen.
//
// A Keychain prompt that nobody answers (after an update, or with the screen locked) used to hold
// the main thread before the pet, the menu bar icon and Settings were created. These tests use a
// stand-in Keychain that is slow, denied, unavailable or unable to decrypt, and a stand-in pet
// window whose `ready-to-show` may never come. No Electron, no real Keychain.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const { startFakeT3, testCipher } = require("./fixtures/fake-t3");
const { T3Connection, KeychainLocked } = require("../src/main/t3/connection");
const { CredentialStore } = require("../src/main/t3/credentials");
const { simulatedKeychain } = require("../src/main/t3/test-keychain");
const { QuickChat } = require("../src/main/quickchat/controller");
const { watchPetWindow, reloadAfterCrash, ensurePetShown, reopenAction } = require("../src/main/pet-visibility");
const { FocusHold, settleAfterHold } = require("../src/main/focus-hold");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-startup-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

// A cipher whose behaviour can change mid-test (a Keychain that says no, then yes).
function switchableKeychain(spec = "") {
  const base = testCipher();
  let k = simulatedKeychain(base, spec);
  const calls = [];
  return {
    calls,
    set(next) {
      k = simulatedKeychain(base, next);
    },
    isEncryptionAvailable: () => (calls.push("isEncryptionAvailable"), k.isEncryptionAvailable()),
    encryptString: (s) => (calls.push("encryptString"), k.encryptString(s)),
    decryptString: (b) => (calls.push("decryptString"), k.decryptString(b)),
  };
}

/** A stored, valid sign-in on a fake T3, then a fresh "launch" reading it with `keychain`. */
async function launchWithStoredSignIn(keychain) {
  const t3 = await startFakeT3();
  const file = path.join(tmp, `cred-${n++}.bin`);
  const first = new T3Connection({ store: new CredentialStore({ file, service: "com.example.test", cipher: keychain }), clientName: "t", clientVersion: "0", home: t3.home, openExternal: async (url) => t3.browser(url) });
  await first.connect();
  await first.client?.close();
  keychain.calls.length = 0;
  const bytes = fs.readFileSync(file);
  const store = new CredentialStore({ file, service: "com.example.test", cipher: keychain });
  const conn = new T3Connection({ store, clientName: "t", clientVersion: "0", home: t3.home, openExternal: async () => assert.fail("no sign-in") });
  return { t3, file, bytes, store, conn, done: () => t3.close() };
}

// ---------- the Keychain at launch ----------

test("launch never touches the Keychain: a stored sign-in shows as locked", async () => {
  const kc = switchableKeychain("block:400");
  const s = await launchWithStoredSignIn(kc);
  try {
    const started = Date.now();
    s.conn.init();
    assert.ok(Date.now() - started < 100, "init() doesn't wait on the Keychain");
    assert.deepEqual(kc.calls, [], "no Keychain call at launch");
    assert.deepEqual(s.conn.view(), { status: "locked", error: null, readIssue: null, access: null, expiresAt: null, label: null, origin: null });
    assert.deepEqual(kc.calls, [], "view() doesn't touch it either (it's broadcast constantly)");
  } finally {
    await s.done();
  }
});

test("launch with no stored sign-in stays signed out and never touches the Keychain", () => {
  const kc = switchableKeychain();
  const conn = new T3Connection({ store: new CredentialStore({ file: path.join(tmp, "none.bin"), service: "s", cipher: kc }), clientName: "t", clientVersion: "0", openExternal: async () => {} });
  conn.init();
  assert.equal(conn.view().status, "signed-out");
  assert.equal(conn.unlock(), false);
  assert.deepEqual(kc.calls, []);
});

test("startup order: the UI comes up before the Keychain is read, even when the Keychain is slow", async () => {
  const kc = switchableKeychain("block:300");
  const s = await launchWithStoredSignIn(kc);
  try {
    // What main.js does at launch, in order, with what happens once Quick Chat needs the sign-in.
    const events = [];
    const touched = () => kc.calls.length > 0;
    s.conn.init();
    events.push(["connection-init", touched()]);
    for (const ui of ["tray", "pet", "panel"]) events.push([ui, touched()]);
    const started = Date.now();
    assert.equal(s.conn.unlock(), true, "the slow Keychain still answers");
    events.push(["unlock", touched()]);
    assert.ok(Date.now() - started >= 250, "the wait happened in unlock(), after the UI");
    assert.deepEqual(events, [
      ["connection-init", false],
      ["tray", false],
      ["pet", false],
      ["panel", false],
      ["unlock", true],
    ]);
    assert.equal(s.conn.view().status, "connected");
  } finally {
    await s.done();
  }
});

for (const [mode, expect] of [
  ["deny", /didn't let Agent PokePets use its Keychain key/],
  ["unavailable", /didn't let Agent PokePets use its Keychain key/],
  ["unreadable", /couldn't be decrypted/],
]) {
  test(`a ${mode} Keychain leaves the sign-in stored, says so, and doesn't keep prompting`, async () => {
    const kc = switchableKeychain();
    const s = await launchWithStoredSignIn(kc);
    try {
      kc.set(mode);
      s.conn.init();
      assert.equal(s.conn.unlock(), false);
      const v = s.conn.view();
      assert.equal(v.status, "unavailable");
      assert.match(v.error, expect);
      assert.deepEqual(fs.readFileSync(s.file), s.bytes, "the stored sign-in is untouched");

      // Asked once per launch: nothing re-prompts on its own.
      const asked = kc.calls.length;
      assert.equal(s.conn.unlock(), false);
      await assert.rejects(s.conn.projects(), (err) => err instanceof KeychainLocked && err.code === "keychain_locked");
      assert.equal(kc.calls.length, asked, "no second Keychain prompt without Try again");
      assert.deepEqual(fs.readFileSync(s.file), s.bytes, "a failed call doesn't clear it either");

      // Try again while macOS still refuses (it may not even ask again in this launch): says
      // how to get asked again instead of repeating the same advice.
      assert.equal(s.conn.unlock({ retry: true }), false);
      if (mode !== "unreadable") assert.match(s.conn.view().error, /quit and reopen Agent PokePets/);
      assert.deepEqual(fs.readFileSync(s.file), s.bytes);

      // Try again, once the Keychain allows it, signs back in with the same sign-in.
      kc.set("");
      assert.equal(s.conn.unlock({ retry: true }), true);
      assert.equal(s.conn.view().status, "connected");
      assert.ok(kc.calls.length > asked);
      assert.ok(Array.isArray((await s.conn.projects()).projects));
    } finally {
      await s.done();
    }
  });
}

test("a T3 call unlocks a locked sign-in on first use", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    s.conn.init();
    assert.equal(s.conn.view().status, "locked");
    const r = await s.conn.projects();
    assert.ok(Array.isArray(r.projects));
    assert.equal(s.conn.view().status, "connected");
  } finally {
    await s.done();
  }
});

test("Quick Chat unlocks on open; when the Keychain says no it shows why and the rest keeps working", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    let memory = {};
    const qc = new QuickChat({ connection: s.conn, memory: { get: () => memory, set: (v) => (memory = v) } });
    s.conn.init();
    kc.set("deny");
    const denied = await qc.load();
    assert.equal(denied.ready, false);
    assert.equal(denied.connection.status, "unavailable");
    assert.match(denied.connection.error, /Keychain/);
    const asked = kc.calls.length;
    await qc.load();
    assert.equal(kc.calls.length, asked, "reopening Quick Chat doesn't prompt again");

    kc.set("");
    const ok = await qc.unlock();
    assert.equal(ok.ready, true, "Try again in Quick Chat reads it and loads T3");
    assert.equal(ok.connection.status, "connected");
    assert.deepEqual(fs.readFileSync(s.file), s.bytes);
  } finally {
    await s.done();
  }
});

test("an expired sign-in found on unlock is cleared, as before", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    const later = new T3Connection({ store: s.store, clientName: "t", clientVersion: "0", home: s.t3.home, openExternal: async () => {}, now: () => Date.now() + 365 * 24 * 3600e3 });
    later.init();
    assert.equal(later.view().status, "locked");
    assert.equal(later.unlock(), false);
    assert.equal(later.view().status, "expired");
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    await s.done();
  }
});

test("a failed new sign-in keeps a locked one in place", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    s.conn.init();
    s.t3.state.approval = "deny";
    s.conn.openExternal = async (url) => s.t3.browser(url);
    await assert.rejects(s.conn.connect(), /declined/);
    assert.equal(s.conn.view().status, "locked");
    assert.match(s.conn.view().error, /declined/);
    assert.deepEqual(fs.readFileSync(s.file), s.bytes);
  } finally {
    await s.done();
  }
});

test("disconnect unlocks first so it can end the session on T3; an unreadable one says it couldn't", async () => {
  let kc = switchableKeychain();
  let s = await launchWithStoredSignIn(kc);
  try {
    s.conn.init();
    const token = [...s.t3.state.tokens.keys()][0];
    const r = await s.conn.disconnect();
    assert.equal(r.revoked, true);
    assert.ok(s.t3.state.revoked.has(token));
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    await s.done();
  }
  kc = switchableKeychain();
  s = await launchWithStoredSignIn(kc);
  try {
    kc.set("deny");
    s.conn.init();
    s.conn.unlock();
    const r = await s.conn.disconnect();
    assert.equal(r.revoked, false);
    assert.equal(s.conn.view().status, "signed-out");
    assert.match(s.conn.view().error, /Sharing & access/);
  } finally {
    await s.done();
  }
});

test("cancelling Connect again from an unreadable sign-in keeps it and its message", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    kc.set("unreadable");
    s.conn.init();
    s.conn.unlock();
    const message = s.conn.view().error;
    assert.match(message, /couldn't be decrypted/);
    s.conn.openExternal = async () => {}; // the browser page is never approved
    const p = s.conn.connect();
    s.conn.cancelConnect();
    await p;
    assert.equal(s.conn.view().status, "unavailable");
    assert.equal(s.conn.view().error, message);
    assert.deepEqual(fs.readFileSync(s.file), s.bytes);
  } finally {
    await s.done();
  }
});

test("disconnect during Connect again from a locked sign-in doesn't claim it was revoked", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    s.conn.init();
    s.conn.openExternal = async () => {}; // never approved
    const p = s.conn.connect();
    assert.equal(s.conn.view().status, "connecting");
    const r = await s.conn.disconnect();
    await p.catch(() => {});
    assert.equal(r.revoked, false);
    assert.equal(s.conn.view().status, "signed-out");
    assert.match(s.conn.view().error, /couldn't be read from the Keychain/);
    assert.equal(fs.existsSync(s.file), false, "signed out here, as asked");
  } finally {
    await s.done();
  }
});

test("a sign-in for another T3 install says so and is left for Connect again to replace", async () => {
  const kc = switchableKeychain();
  const s = await launchWithStoredSignIn(kc);
  try {
    fs.writeFileSync(path.join(s.t3.home, "userdata", "environment-id"), "another-install-0000");
    s.conn.init();
    assert.equal(s.conn.unlock(), false);
    assert.equal(s.conn.view().status, "signed-out");
    assert.match(s.conn.view().error, /different T3 Code install or an older version/);
    assert.ok(fs.existsSync(s.file));
    // Signing out from there says why it couldn't be ended, not that the Keychain refused.
    const r = await s.conn.disconnect();
    assert.equal(r.revoked, false);
    assert.match(s.conn.view().error, /different T3 Code install/);
    assert.doesNotMatch(s.conn.view().error, /Keychain/);
    assert.equal(fs.existsSync(s.file), false, "signed out here, as asked");
  } finally {
    await s.done();
  }
});

test("CredentialStore.read says why there's no sign-in and never deletes the file", () => {
  const file = path.join(tmp, "read.bin");
  const ok = new CredentialStore({ file, service: "svc", cipher: testCipher() });
  assert.deepEqual(ok.read(), { cred: null, reason: "missing" });
  ok.save({ token: "t", origin: "http://127.0.0.1:1", expiresAt: Date.now() + 1e6 });
  assert.equal(ok.read().reason, "ok");
  const throwing = { ...testCipher(), isEncryptionAvailable: () => { throw new Error("boom"); } };
  for (const [cipher, reason] of [
    [simulatedKeychain(testCipher(), "deny"), "unavailable"],
    [simulatedKeychain(testCipher(), "unavailable"), "unavailable"],
    [throwing, "unavailable"],
    [simulatedKeychain(testCipher(), "unreadable"), "unreadable"],
  ]) {
    assert.equal(new CredentialStore({ file, service: "svc", cipher }).read().reason, reason);
    assert.ok(fs.existsSync(file));
  }
  assert.equal(new CredentialStore({ file, service: "other", cipher: testCipher() }).read().reason, "invalid");
});

test("the simulated Keychain blocks the thread like safeStorage does", () => {
  const kc = simulatedKeychain(testCipher(), "block:120");
  const started = Date.now();
  assert.equal(kc.isEncryptionAvailable(), true);
  assert.ok(Date.now() - started >= 100);
  assert.equal(kc.calls[0].op, "isEncryptionAvailable");
});

test("main.js boot doesn't read the Keychain before the windows exist", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "main", "main.js"), "utf8");
  const boot = src.slice(src.indexOf("app.whenReady().then("));
  const end = boot.indexOf("\n});\n");
  const body = boot.slice(0, end);
  assert.ok(body.includes("createPet();") && body.includes("t3Connection.init();"));
  for (const bad of [".unlock(", "safeStorage.", ".store.load(", ".store.read(", "isEncryptionAvailable"]) assert.equal(body.includes(bad), false, `boot calls ${bad}`);
});

// ---------- the pet window ----------

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.webContents = new EventEmitter();
    this.visible = false;
    this.destroyed = false;
    this.shows = 0;
  }
  isVisible() {
    return this.visible;
  }
  isDestroyed() {
    return this.destroyed;
  }
  showInactive() {
    this.shows++;
    this.visible = true;
  }
  hide() {
    this.visible = false;
  }
  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }
}

function fakeTimers() {
  const pending = new Map();
  let id = 0;
  return {
    setTimeout: (fn, ms) => (pending.set(++id, { fn, ms }), id),
    clearTimeout: (t) => pending.delete(t),
    fire() {
      for (const [k, t] of [...pending]) {
        pending.delete(k);
        t.fn();
      }
    },
    pending,
  };
}

test("pet: a normal launch (load, then first paint) shows it once on ready-to-show and ends the watch", () => {
  const win = new FakeWindow();
  const timers = fakeTimers();
  const logs = [];
  watchPetWindow(win, { wanted: () => true, timers, log: (m) => logs.push(m) });
  win.webContents.emit("did-finish-load"); // comes first in Electron
  assert.equal(win.visible, false, "not shown before it has painted");
  win.emit("ready-to-show");
  assert.equal(win.shows, 1);
  assert.equal(timers.pending.size, 0, "no timer left behind");
  assert.deepEqual(logs, [], "no fallback on a normal launch");
});

test("pet: shown shortly after the page loads if ready-to-show never fires", () => {
  const win = new FakeWindow();
  const timers = fakeTimers();
  const logs = [];
  watchPetWindow(win, { wanted: () => true, timers, log: (m) => logs.push(m) });
  win.webContents.emit("did-finish-load");
  assert.equal([...timers.pending.values()][0].ms, 500);
  timers.fire();
  assert.equal(win.visible, true);
  assert.match(logs[0], /did-finish-load/);
});

test("pet: once shown, a later timer can't act on it (hidden again soon after launch)", () => {
  const win = new FakeWindow();
  const timers = fakeTimers();
  watchPetWindow(win, { wanted: () => true, timers });
  win.emit("ready-to-show");
  win.hide();
  timers.fire();
  assert.equal(win.visible, false);
  assert.equal(win.shows, 1);
});

test("pet: shown after the timeout when neither event comes (screen locked at launch)", () => {
  const win = new FakeWindow();
  const timers = fakeTimers();
  watchPetWindow(win, { wanted: () => true, timers, fallbackMs: 3000 });
  assert.equal(win.visible, false);
  assert.equal([...timers.pending.values()][0].ms, 3000);
  timers.fire();
  assert.equal(win.visible, true);
});

test("pet: no fallback shows a pet you hid", () => {
  const win = new FakeWindow();
  const timers = fakeTimers();
  let wanted = true;
  watchPetWindow(win, { wanted: () => wanted, timers });
  wanted = false; // hidden from the menu bar or a shortcut before it ever appeared
  win.emit("ready-to-show");
  win.webContents.emit("did-finish-load");
  timers.fire();
  assert.equal(win.shows, 0);
  assert.equal(ensurePetShown({ wanted: () => wanted, getWin: () => win, create: () => assert.fail("not wanted") }), "unwanted");
  assert.equal(win.shows, 0);
});

test("pet: a window closed before the timeout is left alone", () => {
  const win = new FakeWindow();
  const timers = fakeTimers();
  watchPetWindow(win, { wanted: () => true, timers });
  win.destroy();
  assert.equal(timers.pending.size, 0, "the timer is cleared");
  win.emit("ready-to-show");
  assert.equal(win.shows, 0);
});

test("pet: ensurePetShown shows a hidden window, recreates a missing one, leaves a visible one", () => {
  const win = new FakeWindow();
  let created = 0;
  const create = () => created++;
  assert.equal(ensurePetShown({ wanted: () => true, getWin: () => win, create }), "shown");
  assert.equal(win.visible, true);
  assert.equal(ensurePetShown({ wanted: () => true, getWin: () => win, create }), "visible");
  assert.equal(win.shows, 1);
  win.destroy();
  assert.equal(ensurePetShown({ wanted: () => true, getWin: () => win, create }), "created");
  assert.equal(ensurePetShown({ wanted: () => true, getWin: () => null, create }), "created");
  assert.equal(created, 2);
});

test("reopening the app: brings back a hidden pet, recovers a missing one, then shows the agents", () => {
  const calls = [];
  const run = ({ wanted, ensure }) => reopenAction({ wanted: () => wanted, setPetVisible: (v) => calls.push(["setPetVisible", v]), ensure: () => (calls.push(["ensure"]), ensure), showAgents: () => calls.push(["agents"]) });

  // You hid it: opening the app is asking for it back (unchanged behaviour).
  assert.equal(run({ wanted: false, ensure: "visible" }), "brought-back");
  assert.deepEqual(calls.splice(0), [["setPetVisible", true]]);

  // Meant to be shown but never was (the bug): shown, then the agent list as before.
  assert.equal(run({ wanted: true, ensure: "shown" }), "shown");
  assert.deepEqual(calls.splice(0), [["ensure"], ["agents"]]);

  // Window gone: recreated.
  assert.equal(run({ wanted: true, ensure: "created" }), "created");
  assert.deepEqual(calls.splice(0), [["ensure"], ["agents"]]);

  // Already on screen: just the agent list.
  assert.equal(run({ wanted: true, ensure: "visible" }), "visible");
  assert.deepEqual(calls.splice(0), [["ensure"], ["agents"]]);
});

test("pet: a crashed renderer reloads, a few times at most, with backoff", () => {
  const win = new FakeWindow();
  let reloads = 0;
  win.webContents.reload = () => reloads++;
  const timers = fakeTimers();
  let t = 0;
  const logs = [];
  const r = reloadAfterCrash(win, { isCurrent: () => true, timers, now: () => t, log: (m) => logs.push(m) });
  assert.equal(r.onGone({ reason: "clean-exit" }), false, "a clean exit isn't a crash");
  const delays = [];
  for (let i = 0; i < 3; i++) {
    win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    delays.push([...timers.pending.values()][0].ms);
    timers.fire();
    t += 1000;
  }
  assert.equal(reloads, 3);
  assert.deepEqual(delays, [300, 600, 1200]);
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(timers.pending.size, 0, "stops after the limit");
  assert.match(logs[0], /not reloading again/);
  t += 61_000; // a minute later it may try again
  assert.equal(r.onGone({ reason: "crashed" }), true);
});

test("pet: a crash reload never touches a window that's been replaced or closed", () => {
  const win = new FakeWindow();
  let reloads = 0;
  win.webContents.reload = () => reloads++;
  const timers = fakeTimers();
  let current = true;
  reloadAfterCrash(win, { isCurrent: () => current, timers });
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  current = false; // recreated, or the app is quitting
  timers.fire();
  assert.equal(reloads, 0);
  current = true;
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  win.destroy();
  assert.equal(timers.pending.size, 0, "closing clears it");
});

test("pet: when crash reloads give up, the window is handed back so it can be made afresh", () => {
  const win = new FakeWindow();
  win.webContents.reload = () => {};
  const timers = fakeTimers();
  let gaveUp = 0;
  let petWin = win;
  win.on("closed", () => (petWin = null));
  reloadAfterCrash(win, {
    isCurrent: () => petWin === win,
    onGiveUp: () => {
      gaveUp++;
      win.destroy(); // what main.js does
    },
    timers,
    now: () => 0,
  });
  for (let i = 0; i < 3; i++) {
    win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    timers.fire();
  }
  assert.equal(gaveUp, 0);
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(gaveUp, 1);
  assert.equal(petWin, null);
  // Reopening the app (or Show pet, unlock, wake) then makes a new window.
  let created = 0;
  assert.equal(ensurePetShown({ wanted: () => true, getWin: () => petWin, create: () => created++ }), "created");
  assert.equal(created, 1);
});

// ---------- keeping a window open through a Keychain prompt ----------

test("focus hold: holds nest, and only the last release reports an absorbed blur", () => {
  const h = new FocusHold();
  assert.equal(h.absorbBlur(), false, "no hold: the blur acts as usual");
  const a = h.acquire();
  const b = h.acquire();
  assert.equal(h.absorbBlur(), true);
  assert.equal(a(), null, "another hold remains");
  assert.equal(h.held, true);
  assert.equal(a(), null, "releasing twice does nothing");
  assert.equal(b(), true);
  assert.equal(h.held, false);
  const c = h.acquire();
  h.absorbBlur();
  h.focused(); // focus came back during the hold
  assert.equal(c(), false);
  // Once focus has come back during a hold, the prompt is done: clicking into another app
  // while the hold winds down is handled as usual, not absorbed (and then taken back).
  const d = h.acquire();
  assert.equal(h.absorbBlur(), true, "the prompt's blur");
  h.focused();
  assert.equal(h.absorbBlur(), false, "you leaving afterwards");
  const e = h.acquire(); // a new prompt (Try again) can be absorbed again
  assert.equal(h.absorbBlur(), true);
  e();
  assert.equal(d(), true);
  const f = h.acquire();
  assert.equal(h.absorbBlur(), true, "a fresh hold starts over");
  f();
});

test("focus hold: after a prompt it refocuses or brings itself back only when macOS moved focus, and otherwise hides", async () => {
  const OWN = ["com.osirispatience.agent-pokepets"];
  const run = async (o) => {
    const calls = [];
    const fronts = [...(o.fronts ?? ["com.osirispatience.agent-pokepets"])];
    const base = {
      blurred: true,
      isVisible: () => true,
      isFocused: () => false,
      frontmost: async () => (fronts.length > 1 ? fronts.shift() : fronts[0]),
      ownIds: OWN,
      focus: () => calls.push("focus"),
      reactivate: () => calls.push("reactivate"),
      hide: () => calls.push("hide"),
      sleep: async () => calls.push("wait"),
    };
    const { fronts: _f, ...rest } = o;
    const r = await settleAfterHold({ ...base, ...rest });
    return [r, calls];
  };
  // macOS gave activation back to us.
  assert.deepEqual(await run({}), ["refocused", ["focus"]]);
  // macOS handed it to the app that was behind us (no Dock icon): brought back.
  assert.deepEqual(await run({ fronts: ["com.google.Chrome"], behind: Promise.resolve("com.google.Chrome") }), ["reactivated", ["reactivate"]]);
  // SecurityAgent still closing: looks again before deciding.
  assert.deepEqual(await run({ fronts: ["com.apple.SecurityAgent", "com.osirispatience.agent-pokepets"] }), ["refocused", ["wait", "focus"]]);
  // You switched to another app: hidden, no focus taken.
  assert.deepEqual(await run({ fronts: ["com.apple.Terminal"], behind: Promise.resolve("com.google.Chrome") }), ["hidden", ["hide"]]);
  // No prompt ran (a file sheet): the app behind isn't considered.
  assert.deepEqual(await run({ fronts: ["com.google.Chrome"] }), ["hidden", ["hide"]]);
  // Screen locked, or it can't be told.
  assert.deepEqual(await run({ fronts: ["com.apple.loginwindow"], behind: Promise.resolve("com.google.Chrome") }), ["hidden", ["hide"]]);
  const failing = async () => {
    throw new Error("lsappinfo failed");
  };
  assert.deepEqual(await run({ frontmost: failing, behind: Promise.resolve(null) }), ["hidden", ["hide"]]);
  // Nothing to do.
  assert.deepEqual(await run({ blurred: false }), ["kept", []], "nothing was swallowed");
  assert.deepEqual(await run({ isFocused: () => true }), ["kept", []]);
  assert.deepEqual(await run({ isVisible: () => false }), ["kept", []]);
  // A new hold started while it was checking (a file sheet, another unlock): left to that hold,
  // which inherits the blur so its own release still deals with the unfocused window.
  let held = false;
  let handedOn = 0;
  const r = await run({ isHeld: () => held, stillBlurred: () => handedOn++, frontmost: async () => ((held = true), "com.apple.Terminal") });
  assert.deepEqual(r, ["kept", []]);
  assert.equal(handedOn, 1);
  const h = new FocusHold();
  const next = h.acquire(); // the window was already blurred, so this hold absorbs nothing
  h.noteBlur();
  assert.equal(next(), true, "the newer hold's release reports the blur");
  h.noteBlur();
  assert.equal(h.blurred, false, "no hold, nothing to note");
});

test("focus: lsappinfo info gets the ASN form it accepts", () => {
  const { asnArg } = require("../src/main/quickchat/focus");
  assert.equal(asnArg("ASN:0x0-3003:\n"), "ASN:0x0-0x3003:");
  assert.equal(asnArg("ASN:0x0-0x11011:"), "ASN:0x0-0x11011:");
  assert.equal(asnArg("ASN:0x0-3003"), null);
  assert.equal(asnArg(""), null);
});

// Blocks the thread the way a synchronous Keychain read waiting on a prompt does.
const blockFor = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test("focus: a command that finished while the main thread was blocked past its timeout keeps its output", { skip: process.platform === "win32" }, async () => {
  const { run } = require("../src/main/quickchat/focus");
  const p = run("/bin/sh", ["-c", "echo behind"], 100);
  blockFor(600);
  assert.equal(await p, "behind\n");
  // One that's really still running is stopped at the timeout.
  const started = Date.now();
  assert.equal(await run("/bin/sh", ["-c", "sleep 5.371; true"], 100), "");
  assert.ok(Date.now() - started < 2000);
  // One that exited while something it started still holds the pipe doesn't hang.
  const t0 = Date.now();
  assert.equal(await run("/bin/sh", ["-c", "echo early; sleep 3.371 &"], 100), "early\n");
  // Nothing it started is left running.
  await new Promise((r) => setTimeout(r, 100));
  const left = require("node:child_process").spawnSync("/usr/bin/pgrep", ["-f", "sleep [35]\\.371"]).stdout.toString().trim();
  assert.equal(left, "", "no stray sleep processes");
  assert.ok(Date.now() - t0 < 2000);
});

test("focus: the real lsappinfo names the app behind, even across a blocked main thread", { skip: process.platform !== "darwin" }, async (t) => {
  const { appBehind, asnArg, run } = require("../src/main/quickchat/focus");
  const list = await run("/usr/bin/lsappinfo", ["visibleProcessList"]);
  const m = /^ASN:(0x[0-9a-f]+)-0x([0-9a-f]+)-/i.exec(list);
  if (!m) return t.skip("no GUI session (no visible apps)");
  // The form `lsappinfo front` prints, converted for `lsappinfo info`.
  const info = await run("/usr/bin/lsappinfo", ["info", "-only", "bundleid", asnArg(`ASN:${m[1]}-${m[2]}:`)]);
  assert.match(info, /"CFBundleIdentifier"="[^"]+"/);
  const id = await appBehind();
  assert.match(id, /^[A-Za-z0-9][A-Za-z0-9.-]+$/);
  const p = appBehind(); // started right before a read that waits on a prompt for 2 s
  blockFor(2000);
  assert.equal(await p, id);
});

test("pet: a window whose page crashed past its limit is replaced, not left blank", () => {
  const win = new FakeWindow();
  win.visible = true;
  win.webContents.isCrashed = () => true;
  let created = 0;
  assert.equal(ensurePetShown({ wanted: () => true, getWin: () => win, create: () => created++ }), "created");
  assert.equal(win.destroyed, true);
  assert.equal(created, 1);
  // A hidden pet that crashed stays hidden: nothing is recreated for it.
  const hidden = new FakeWindow();
  hidden.webContents.isCrashed = () => true;
  assert.equal(ensurePetShown({ wanted: () => false, getWin: () => hidden, create: () => assert.fail("not wanted") }), "unwanted");
  assert.equal(hidden.destroyed, false);
});

test("view().readIssue tells windows which action can help, and clears once it's resolved", async () => {
  for (const [mode, issue] of [
    ["deny", "unavailable"],
    ["unreadable", "unreadable"],
  ]) {
    const kc = switchableKeychain();
    const s = await launchWithStoredSignIn(kc);
    try {
      s.conn.init();
      assert.equal(s.conn.view().readIssue, null, "nothing read yet");
      kc.set(mode);
      s.conn.unlock();
      assert.equal(s.conn.view().readIssue, issue);
      kc.set("");
      assert.equal(s.conn.unlock({ retry: true }), true);
      assert.equal(s.conn.view().readIssue, null);
    } finally {
      await s.done();
    }
  }
});

test("Quick Chat file picker off macOS: the composer is focused again afterwards, never hidden", async () => {
  const { ComposerWindow } = require("../src/main/quickchat/window");
  const calls = [];
  const win = { isDestroyed: () => false, isVisible: () => true, isFocused: () => false, focus: () => calls.push("focus") };
  const c = new ComposerWindow({ ownBundleIds: [], platform: "win32" });
  c.win = win;
  c.hide = () => calls.push("hide");
  const dialog = {
    showOpenDialog: async () => {
      assert.equal(c.focusHold.absorbBlur(), true, "the dialog's blur is held");
      return { canceled: false, filePaths: ["C:\\a.png"] };
    },
  };
  assert.deepEqual(await c.pickFiles(dialog, {}), ["C:\\a.png"]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["focus"]);
  // On macOS the same release goes through settleAfterHold (here: front app unknown → hidden).
  const mac = new ComposerWindow({ ownBundleIds: ["x"], platform: "darwin", frontmost: async () => null });
  const macCalls = [];
  mac.win = { ...win, focus: () => macCalls.push("focus") };
  mac.hide = () => macCalls.push("hide");
  const release = mac.hold();
  mac.focusHold.absorbBlur();
  assert.equal(await release(), "hidden");
  assert.deepEqual(macCalls, ["hide"]);
  // …and with no blur during the hold it is simply kept: no focus, no hide.
  const release2 = mac.hold();
  assert.equal(await release2(), "kept");
  assert.deepEqual(macCalls, ["hide"]);
});
