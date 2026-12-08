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
  assert.match(sc.reservedReason("Control+A"), /text editing and system navigation/);
  assert.match(sc.reservedReason("Command+C"), /standard app shortcut/);
  assert.match(sc.reservedReason("Shift+Command+Z"), /standard app shortcut/);
  assert.equal(sc.reservedReason("Control+Alt+P"), null);
  assert.equal(sc.reservedReason("Alt+Space"), null);
  assert.equal(sc.reservedReason("Command+F5"), null);
  assert.equal(sc.reservedReason("Alt+Command+K"), null);
});

test("standard app, editing and navigation shortcuts are refused", () => {
  const appShortcuts = [
    "Command+,", "Command+-", "Command+=", "Shift+Command+=", "Command+[", "Command+]", "Command+/", "Command+.", "Command+`",
    "Command+Left", "Command+Right", "Command+Up", "Command+Down", "Shift+Command+Left", "Command+Backspace", "Command+Delete",
    "Command+Return", "Command+Tab", "Shift+Command+Tab", "Command+Space", "Command+Home", "Command+0", "Shift+Command+3",
  ];
  for (const a of appShortcuts) assert.ok(sc.reservedReason(a), `${a} should be refused`);
  const controlShortcuts = ["Control+A", "Control+E", "Control+K", "Control+Tab", "Control+Up", "Control+Left", "Control+1", "Control+Space", "Shift+Control+Tab"];
  for (const a of controlShortcuts) assert.ok(sc.reservedReason(a), `${a} should be refused`);
  const optionShortcuts = ["Alt+E", "Alt+2", "Alt+Left", "Alt+Backspace", "Alt+Shift+K", "Alt+-"];
  for (const a of optionShortcuts) assert.ok(sc.reservedReason(a), `${a} should be refused`);
  const system = ["Control+Alt+Space", "Alt+Command+Space", "Control+Command+Space", "Alt+Command+Escape", "Alt+Command+D", "Alt+Command+H", "Control+Command+F", "Control+Command+Q", "Control+Shift+Command+4"];
  for (const a of system) assert.ok(sc.reservedReason(a), `${a} should be refused`);
  // Usable ones: ⌥Space (Codex/Raycast convention), two-modifier combos, function keys.
  for (const a of ["Alt+Space", "Control+Alt+P", "Control+Alt+K", "Alt+Command+K", "Alt+Shift+Space", "Control+Command+P", "Shift+Command+F5", "F6", "Control+F2", "Command+F5"]) {
    assert.equal(sc.reservedReason(a), null, `${a} should be allowed`);
  }
});

test("every default, fallback and planned combo passes validation", () => {
  for (const def of sc.SHORTCUTS) {
    assert.ok(sc.validateAccelerator(def.accelerator).ok, def.id);
    if (def.fallback) assert.ok(sc.validateAccelerator(def.fallback).ok, `${def.id} fallback`);
  }
  for (const [name, acc] of Object.entries(sc.PLANNED)) assert.equal(sc.validateAccelerator(acc).accelerator, acc, name);
  // The fallback proposed earlier is the input-source switcher, so it must stay refused.
  assert.equal(sc.validateAccelerator("Control+Alt+Space").ok, false);
});

test("the view suggests a definition's fallback", () => {
  const defs = [{ id: "q", label: "Quick Chat", accelerator: sc.PLANNED.quickChat, fallback: sc.PLANNED.quickChatFallback }];
  const m = new sc.ShortcutManager({ globalShortcut: fakeGlobalShortcut(), handlers: {}, defs, listApps: async () => [] });
  m.apply(sc.defaultShortcutSettings({ defs }));
  assert.equal(m.view()[0].fallbackDisplay, "⌃⌥Q");
  m.apply({ q: { enabled: true, accelerator: "Control+Alt+Q" } });
  assert.equal(m.view()[0].fallbackDisplay, null);
});

test("validateAccelerator combines parsing and the reserved rules", () => {
  assert.deepEqual(sc.validateAccelerator("cmd+,"), { ok: false, error: sc.reservedReason("Command+,") });
  assert.deepEqual(sc.validateAccelerator("option+cmd+k"), { ok: true, accelerator: "Alt+Command+K" });
  assert.equal(sc.validateAccelerator("ctrl+opt+space").ok, false);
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
  const QUIT = "Control+Alt+Shift+Q";
  assert.deepEqual(sc.defaultShortcutSettings(), { togglePet: { enabled: true, accelerator: "Control+Alt+P" }, quickChat: { enabled: true, accelerator: "Alt+Space" }, appshot: { enabled: true, accelerator: "Control+Alt+A" }, quit: { enabled: true, accelerator: QUIT } });
  assert.deepEqual(sc.defaultShortcutSettings({ dev: true }), { togglePet: { enabled: false, accelerator: "Control+Alt+P" }, quickChat: { enabled: false, accelerator: "Alt+Space" }, appshot: { enabled: false, accelerator: "Control+Alt+A" }, quit: { enabled: false, accelerator: QUIT } });
  // Older settings files have no shortcuts at all: they get the existing ⌃⌥P behaviour.
  assert.deepEqual(sc.cleanShortcutSettings(undefined), { togglePet: { enabled: true, accelerator: "Control+Alt+P" }, quickChat: { enabled: true, accelerator: "Alt+Space" }, appshot: { enabled: true, accelerator: "Control+Alt+A" }, quit: { enabled: true, accelerator: QUIT } });
  // Bad stored values fall back to the default combo but keep the on/off choice.
  assert.deepEqual(sc.cleanShortcutSettings({ togglePet: { enabled: false, accelerator: "Command+Space" } }).togglePet, { enabled: false, accelerator: "Control+Alt+P" });
  assert.deepEqual(sc.cleanShortcutSettings({ togglePet: { enabled: "yes", accelerator: "option+ctrl+k" } }).togglePet, { enabled: true, accelerator: "Control+Alt+K" });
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

test("Quit is ⌃⌥⇧Q, clear of every other default and fallback, and runs its handler", () => {
  const quit = sc.SHORTCUTS.find((s) => s.id === "quit");
  assert.equal(quit.accelerator, "Control+Alt+Shift+Q");
  assert.equal(sc.displayAccelerator(quit.accelerator), "⌃⌥⇧Q");
  assert.equal(sc.validateAccelerator(quit.accelerator).ok, true);
  const others = sc.SHORTCUTS.filter((s) => s.id !== "quit").flatMap((s) => [s.accelerator, s.fallback].filter(Boolean));
  assert.ok(!others.includes(quit.accelerator), "doesn't clash with Quick Chat's ⌃⌥Q fallback or any default");
  // A user already on Quick Chat's fallback keeps both.
  const loaded = sc.cleanShortcutSettings({ quickChat: { enabled: true, accelerator: "Control+Alt+Q" } });
  assert.deepEqual([loaded.quickChat.enabled, loaded.quit.enabled], [true, true]);
  const gs = fakeGlobalShortcut();
  let quits = 0;
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: { quit: () => quits++ }, listApps: async () => [] });
  m.apply(loaded);
  gs.registered.get("Control+Alt+Shift+Q")();
  assert.equal(quits, 1);
  assert.equal(m.activeAccelerator("quit"), "Control+Alt+Shift+Q");
  assert.equal(m.view().find((v) => v.id === "quit").label, "Quit Agent PokePets");
});

const TWO = [
  { id: "a", label: "First", accelerator: "Control+Alt+P" },
  { id: "b", label: "Second", accelerator: "Control+Alt+K" },
];

test("duplicates are refused when recording, enabling and resetting", () => {
  let cur = sc.defaultShortcutSettings({ defs: TWO });
  assert.throws(() => sc.updateShortcut(cur, "b", { keys: { code: "KeyP", ctrlKey: true, altKey: true } }, { defs: TWO }), /already “First”/);
  // Park b on ⌃⌥P while a is off, then try to turn a back on.
  cur = sc.updateShortcut(cur, "a", { enabled: false }, { defs: TWO });
  cur = sc.updateShortcut(cur, "b", { keys: { code: "KeyP", ctrlKey: true, altKey: true } }, { defs: TWO });
  assert.deepEqual(cur.b, { enabled: true, accelerator: "Control+Alt+P" });
  assert.throws(() => sc.updateShortcut(cur, "a", { enabled: true }, { defs: TWO }), /already “Second”/);
  // Resetting a (off) to its default is fine; resetting while on would clash.
  assert.doesNotThrow(() => sc.updateShortcut(cur, "a", { reset: true }, { defs: TWO }));
  cur = sc.updateShortcut(cur, "a", { keys: { code: "KeyJ", ctrlKey: true, altKey: true } }, { defs: TWO });
  assert.throws(() => sc.updateShortcut(cur, "a", { reset: true }, { defs: TWO }), /already “Second”/);
  // A disabled shortcut may share a combo; the clash only matters once both are on.
  cur = sc.updateShortcut(cur, "a", { enabled: false }, { defs: TWO });
  assert.doesNotThrow(() => sc.updateShortcut(cur, "a", { reset: true }, { defs: TWO }));
});

test("duplicates in persisted settings turn the later shortcut off", () => {
  const loaded = sc.cleanShortcutSettings(
    { a: { enabled: true, accelerator: "Control+Alt+P" }, b: { enabled: true, accelerator: "control+option+p" } },
    { defs: TWO },
  );
  assert.deepEqual(loaded, { a: { enabled: true, accelerator: "Control+Alt+P" }, b: { enabled: false, accelerator: "Control+Alt+P" } });
  // A stored combo the current rules refuse (⌘, from an older build) falls back to the default.
  assert.deepEqual(sc.cleanShortcutSettings({ a: { enabled: true, accelerator: "Command+," } }, { defs: TWO }).a, { enabled: true, accelerator: "Control+Alt+P" });
  // The manager registers only one of them.
  const gs = fakeGlobalShortcut();
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: {}, defs: TWO, listApps: async () => [] });
  m.apply({ a: { enabled: true, accelerator: "Control+Alt+P" }, b: { enabled: true, accelerator: "Control+Alt+P" } });
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P"]);
  assert.deepEqual(m.view().map((v) => v.state), ["active", "off"]);
});

test("manager registers enabled shortcuts and reports state", () => {
  const gs = fakeGlobalShortcut();
  let toggles = 0;
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: { togglePet: () => toggles++ }, listApps: async () => [] });
  m.apply(sc.defaultShortcutSettings());
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P", "Alt+Space", "Control+Alt+A", "Control+Alt+Shift+Q"]);
  m.apply({ ...sc.defaultShortcutSettings(), quickChat: { enabled: false, accelerator: "Alt+Space" }, appshot: { enabled: false, accelerator: "Control+Alt+A" }, quit: { enabled: false, accelerator: "Control+Alt+Shift+Q" } });
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P"]);
  gs.registered.get("Control+Alt+P")();
  assert.equal(toggles, 1);
  assert.equal(m.view()[0].state, "active");
  assert.equal(m.activeAccelerator("togglePet"), "Control+Alt+P");

  // Changing the combo releases the old one.
  const qcOff = { quickChat: { enabled: false, accelerator: "Alt+Space" }, appshot: { enabled: false, accelerator: "Control+Alt+A" }, quit: { enabled: false, accelerator: "Control+Alt+Shift+Q" } };
  m.apply({ togglePet: { enabled: true, accelerator: "Control+Alt+K" }, ...qcOff });
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+K"]);

  // Disabling releases it entirely.
  m.apply({ togglePet: { enabled: false, accelerator: "Control+Alt+K" }, ...qcOff });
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
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P", "Alt+Space", "Control+Alt+A", "Control+Alt+Shift+Q"]);
  m.stop();
  assert.equal(gs.registered.size, 0);
});

test("shortcuts come back on their own if recording never ends", async () => {
  const gs = fakeGlobalShortcut();
  let changes = 0;
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: {}, listApps: async () => [], maxSuspendMs: 30, onChange: () => changes++ });
  m.apply(sc.defaultShortcutSettings());
  m.suspend(true);
  assert.equal(gs.registered.size, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(m.suspended, false);
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P", "Alt+Space", "Control+Alt+A", "Control+Alt+Shift+Q"]);
  assert.equal(changes, 1);
  // Ending it normally cancels the timer.
  m.suspend(true);
  m.suspend(false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(changes, 1);
  m.stop();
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

test("a shortcut whose feature is off isn't registered and says so", () => {
  const gs = fakeGlobalShortcut();
  let appshotsOn = false;
  const m = new sc.ShortcutManager({ globalShortcut: gs, handlers: {}, listApps: async () => ["com.openai.chat"], available: (def) => def.needs !== "appshots" || appshotsOn });
  m.apply(sc.defaultShortcutSettings());
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P", "Alt+Space", "Control+Alt+Shift+Q"]);
  const shot = m.view().find((v) => v.id === "appshot");
  assert.equal(shot.state, "unavailable");
  assert.equal(shot.needs, "appshots");
  assert.deepEqual(shot.conflicts, []);
  appshotsOn = true;
  m.apply(sc.defaultShortcutSettings());
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P", "Alt+Space", "Control+Alt+A", "Control+Alt+Shift+Q"]);
  const on = m.view().find((v) => v.id === "appshot");
  assert.equal(on.state, "active");
  assert.equal(on.needs, null);
  appshotsOn = false;
  m.apply(sc.defaultShortcutSettings());
  assert.deepEqual([...gs.registered.keys()], ["Control+Alt+P", "Alt+Space", "Control+Alt+Shift+Q"], "released when Appshots turns off");
});
