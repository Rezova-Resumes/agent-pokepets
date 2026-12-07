"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const sc = require("../src/main/shortcuts");

function fakeGlobalShortcut({ refuse = [] } = {}) {
  const registered = new Map();
  return {
    registered,
    register(acc, fn) {
      if (refuse.includes(acc) || registered.has(acc)) return false;
      registered.set(acc, fn);
      return true;
    },
    unregister(acc) {
      registered.delete(acc);
    },
  };
}

test("accelerators are normalized into a canonical order", () => {
  assert.deepEqual(sc.normalizeAccelerator("Option+Ctrl+p"), { ok: true, accelerator: "Control+Alt+P" });
  assert.deepEqual(sc.normalizeAccelerator("cmd+shift+alt+space"), { ok: true, accelerator: "Alt+Shift+Command+Space" });
  assert.deepEqual(sc.normalizeAccelerator("F5"), { ok: true, accelerator: "F5" });
  assert.equal(sc.normalizeAccelerator("Control+Alt+Return").accelerator, "Control+Alt+Return");
  assert.equal(sc.normalizeAccelerator("P").ok, false); // would capture typing
  assert.equal(sc.normalizeAccelerator("Shift+P").ok, false);
  assert.equal(sc.normalizeAccelerator("Control+Alt").ok, false);
  assert.equal(sc.normalizeAccelerator("Control+A+B").ok, false);
  assert.equal(sc.normalizeAccelerator("Control+Banana").ok, false);
  assert.equal(sc.normalizeAccelerator("").ok, false);
});

test("recorded keys use the physical key, so Option combos don't become symbols", () => {
  // ⌥P produces key "π"; the code is still KeyP.
  assert.equal(sc.acceleratorFromKeys({ code: "KeyP", key: "π", ctrlKey: true, altKey: true }).accelerator, "Control+Alt+P");
  assert.equal(sc.acceleratorFromKeys({ code: "Space", altKey: true }).accelerator, "Alt+Space");
  assert.equal(sc.acceleratorFromKeys({ code: "Digit1", metaKey: true, altKey: true }).accelerator, "Alt+Command+1");
  assert.equal(sc.acceleratorFromKeys({ code: "F12" }).accelerator, "F12");
  assert.equal(sc.acceleratorFromKeys({ code: "IntlBackslash", altKey: true }).ok, false);
});

test("display uses macOS symbols", () => {
  assert.equal(sc.displayAccelerator("Control+Alt+P"), "⌃⌥P");
  assert.equal(sc.displayAccelerator("Alt+Space"), "⌥Space");
  assert.equal(sc.displayAccelerator("Shift+Command+Up"), "⇧⌘↑");
});

test("macOS system combos and plain app shortcuts are refused", () => {
  assert.match(sc.reservedReason("Command+Space"), /Spotlight/);
  assert.match(sc.reservedReason("Control+Space"), /input sources/);
  assert.match(sc.reservedReason("Command+C"), /standard app shortcut/);
  assert.match(sc.reservedReason("Shift+Command+Z"), /standard app shortcut/);
  assert.equal(sc.reservedReason("Control+Alt+P"), null);
  assert.equal(sc.reservedReason("Alt+Space"), null);
  assert.equal(sc.reservedReason("Command+F5"), null);
  assert.equal(sc.reservedReason("Alt+Command+K"), null);
});

test("known apps are named only when running and using that combo", () => {
  const running = ["com.openai.chat", "com.apple.finder"];
  assert.deepEqual(sc.knownConflicts("Alt+Space", running), ["ChatGPT"]);
  assert.deepEqual(sc.knownConflicts("Control+Alt+P", running), []);
  assert.deepEqual(sc.knownConflicts("Alt+Space", ["com.apple.finder"]), []);
  const prod = ["com.osirispatience.agent-pokepets"];
  assert.deepEqual(sc.knownConflicts("Control+Alt+P", prod, { dev: true, ownDefaults: ["Control+Alt+P"] }), ["the installed Agent PokePets"]);
  assert.deepEqual(sc.knownConflicts("Control+Alt+P", prod, { dev: false, ownDefaults: ["Control+Alt+P"] }), []);
});

test("defaults keep Control-Option-P on in production and off in development", () => {
  assert.deepEqual(sc.defaultShortcutSettings(), { togglePet: { enabled: true, accelerator: "Control+Alt+P" } });
  assert.deepEqual(sc.defaultShortcutSettings({ dev: true }), { togglePet: { enabled: false, accelerator: "Control+Alt+P" } });
  // Older settings files have no shortcuts at all: they get the existing ⌃⌥P behaviour.
  assert.deepEqual(sc.cleanShortcutSettings(undefined), { togglePet: { enabled: true, accelerator: "Control+Alt+P" } });
  // Bad stored values fall back to the default combo but keep the on/off choice.
  assert.deepEqual(sc.cleanShortcutSettings({ togglePet: { enabled: false, accelerator: "Command+Space" } }), { togglePet: { enabled: false, accelerator: "Control+Alt+P" } });
  assert.deepEqual(sc.cleanShortcutSettings({ togglePet: { enabled: "yes", accelerator: "option+ctrl+k" } }), { togglePet: { enabled: true, accelerator: "Control+Alt+K" } });
});

test("updateShortcut records, toggles, resets and rejects bad combos", () => {
  let cur = sc.defaultShortcutSettings();
  cur = sc.updateShortcut(cur, "togglePet", { keys: { code: "KeyK", ctrlKey: true, altKey: true } });
  assert.deepEqual(cur.togglePet, { enabled: true, accelerator: "Control+Alt+K" });
  cur = sc.updateShortcut(cur, "togglePet", { enabled: false });
  assert.equal(cur.togglePet.enabled, false);
  cur = sc.updateShortcut(cur, "togglePet", { reset: true });
  assert.deepEqual(cur.togglePet, { enabled: false, accelerator: "Control+Alt+P" });
  assert.throws(() => sc.updateShortcut(cur, "togglePet", { keys: { code: "Space", metaKey: true } }), /Spotlight/);
  assert.throws(() => sc.updateShortcut(cur, "togglePet", { keys: { code: "KeyP" } }), /Control, Option or Command/);
  assert.throws(() => sc.updateShortcut(cur, "nope", { enabled: true }), /Unknown shortcut/);
});

test("manager registers enabled shortcuts and reports state", () => {
  const gs = fakeGlobalShortcut();
  let toggles = 0;
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: { togglePet: () => toggles++ }, listApps: async () => [] });
  m.apply(sc.defaultShortcutSettings());
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P"]);
  gs.registered.get("Control+Alt+P")();
  assert.equal(toggles, 1);
  assert.equal(m.view()[0].state, "active");
  assert.equal(m.activeAccelerator("togglePet"), "Control+Alt+P");

  // Changing the combo releases the old one.
  m.apply({ togglePet: { enabled: true, accelerator: "Control+Alt+K" } });
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+K"]);

  // Disabling releases it entirely.
  m.apply({ togglePet: { enabled: false, accelerator: "Control+Alt+K" } });
  assert.equal(gs.registered.size, 0);
  assert.equal(m.view()[0].state, "off");
  assert.equal(m.activeAccelerator("togglePet"), null);
});

test("manager reports a refused registration instead of throwing", () => {
  const gs = fakeGlobalShortcut({ refuse: ["Control+Alt+P"] });
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: {}, listApps: async () => [] });
  m.apply(sc.defaultShortcutSettings());
  const v = m.view()[0];
  assert.equal(v.state, "failed");
  assert.match(v.error, /didn't accept/);
  const throwing = { register: () => { throw new Error("bad accelerator"); }, unregister() {} };
  const m2 = new sc.ShortcutManager({ globalShortcut: throwing, handlers: {}, listApps: async () => [] });
  m2.apply(sc.defaultShortcutSettings());
  assert.equal(m2.view()[0].state, "failed");
});

test("suspending releases shortcuts while recording and restores them after", () => {
  const gs = fakeGlobalShortcut();
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: {}, listApps: async () => [] });
  m.apply(sc.defaultShortcutSettings());
  m.suspend(true);
  assert.equal(gs.registered.size, 0);
  m.suspend(false);
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P"]);
  m.stop();
  assert.equal(gs.registered.size, 0);
});

test("conflict hints come from the running-app list, cached briefly", async () => {
  let calls = 0;
  const m = new sc.ShortcutManager({
    globalShortcut: fakeGlobalShortcut(),
    handlers: {},
    listApps: async () => {
      calls++;
      return ["com.raycast.macos"];
    },
  });
  m.apply({ togglePet: { enabled: true, accelerator: "Alt+Space" } });
  assert.equal(await m.refreshConflicts(), true);
  assert.equal(await m.refreshConflicts(), false); // cached
  assert.equal(calls, 1);
  assert.deepEqual(m.view()[0].conflicts, ["Raycast"]);
});

test("runningBundleIds reads lsappinfo without permissions", { skip: process.platform !== "darwin" }, async () => {
  const ids = await sc.runningBundleIds();
  assert.ok(ids.includes("com.apple.finder") || ids.includes("com.apple.dock"));
});
