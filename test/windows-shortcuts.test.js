"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { syncWindowsShortcuts, planLink, isOwned, wantsDesktopShortcut, LINK_NAME } = require("../src/main/windows-shortcuts");

const APP_ID = "com.osirispatience.agent-pokepets";

// Stands in for Electron's shell: a .lnk is a JSON file holding the link's fields.
function fakeShell() {
  const writes = [];
  return {
    writes,
    readShortcutLink: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
    writeShortcutLink(p, op, opts) {
      const exists = fs.existsSync(p);
      if (op === "create" && exists) return false;
      if (op === "replace" && !exists) return false;
      writes.push({ path: p, op });
      fs.writeFileSync(p, JSON.stringify(opts));
      return true;
    },
  };
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-winlnk-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installDir = path.join(root, "Local", "Programs", "Agent PokePets");
  const installedExe = path.join(installDir, "Agent PokePets.exe");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(installedExe, "");
  const ctx = {
    root,
    installedExe,
    startMenuDir: path.join(root, "Roaming", "Start Menu", "Programs"),
    desktopDir: path.join(root, "Desktop"),
    stateFile: path.join(root, "Roaming", "Agent PokePets", "windows-shortcuts.json"),
    shell: fakeShell(),
    logs: [],
  };
  fs.mkdirSync(ctx.desktopDir, { recursive: true });
  ctx.startLink = path.join(ctx.startMenuDir, LINK_NAME);
  ctx.deskLink = path.join(ctx.desktopDir, LINK_NAME);
  ctx.sync = (o = {}) =>
    syncWindowsShortcuts({
      shell: ctx.shell,
      execPath: installedExe,
      installedExe,
      appId: APP_ID,
      startMenuDir: ctx.startMenuDir,
      desktopDir: ctx.desktopDir,
      stateFile: ctx.stateFile,
      log: (m) => ctx.logs.push(m),
      ...o,
    });
  ctx.read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  ctx.put = (p, link) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(link));
  };
  return ctx;
}

test("desktop flag is matched exactly, case-insensitively", () => {
  assert.equal(wantsDesktopShortcut(["C:\\x\\Agent PokePets.exe", "--create-desktop-shortcut"]), true);
  assert.equal(wantsDesktopShortcut(["--CREATE-DESKTOP-SHORTCUT"]), true);
  assert.equal(wantsDesktopShortcut(["--create-desktop-shortcut=no", "--create-desktop"]), false);
  assert.equal(wantsDesktopShortcut([]), false);
});

test("ownership: our AppUserModelId or our exe name; other shortcuts are foreign", () => {
  assert.equal(isOwned({ target: "C:\\Elsewhere\\Agent PokePets.exe" }, { appId: APP_ID }), true);
  assert.equal(isOwned({ target: "C:\\other.exe", appUserModelId: APP_ID }, { appId: APP_ID }), true);
  assert.equal(isOwned({ target: "C:\\Tools\\pokepets-fork.exe", appUserModelId: "someone.else" }, { appId: APP_ID }), false);
  assert.equal(isOwned(null, { appId: APP_ID }), false);
});

test("planLink never takes a shortcut from another copy that still exists", () => {
  const live = new Set(["/install/Agent PokePets.exe", "/portable/Agent PokePets.exe"]);
  const exists = (p) => live.has(p);
  const base = { present: true, appId: APP_ID, installedExe: "/install/Agent PokePets.exe", exists };
  const link = (target) => ({ target, cwd: path.dirname(target), icon: target, iconIndex: 0, appUserModelId: APP_ID });
  // An unzipped copy doesn't steal the installed app's shortcut...
  assert.equal(planLink({ ...base, link: link("/install/Agent PokePets.exe"), execPath: "/portable/Agent PokePets.exe" }), "other-copy");
  // ...but the installed app takes it back, and anyone may repair a link to a deleted copy.
  assert.equal(planLink({ ...base, link: link("/portable/Agent PokePets.exe"), execPath: "/install/Agent PokePets.exe" }), "replace");
  assert.equal(planLink({ ...base, link: link("/gone/Agent PokePets.exe"), execPath: "/portable/Agent PokePets.exe" }), "replace");
  assert.equal(planLink({ ...base, link: link("/install/Agent PokePets.exe"), execPath: "/install/Agent PokePets.exe" }), "keep");
  // Case differences don't count as stale on Windows.
  assert.equal(planLink({ ...base, link: link("/INSTALL/agent pokepets.exe"), execPath: "/install/Agent PokePets.exe" }), "keep");
  assert.equal(planLink({ ...base, present: false, link: null, execPath: "/install/Agent PokePets.exe" }), "create");
  assert.equal(planLink({ ...base, present: true, link: null, execPath: "/install/Agent PokePets.exe" }), "foreign");
});

test("Start Menu shortcut is created with icon, working folder and AppUserModelId, then left alone", (t) => {
  const c = setup(t);
  const r = c.sync();
  assert.deepEqual(r, { startMenu: "create", desktop: "not-requested" });
  const link = c.read(c.startLink);
  assert.equal(link.target, c.installedExe);
  assert.equal(link.cwd, path.dirname(c.installedExe));
  assert.equal(link.icon, c.installedExe);
  assert.equal(link.iconIndex, 0);
  assert.equal(link.appUserModelId, APP_ID);
  assert.equal(link.args, "");
  assert.equal(fs.existsSync(c.deskLink), false, "no Desktop shortcut without the opt-in");
  assert.equal(fs.existsSync(c.stateFile), false);

  c.shell.writes.length = 0;
  assert.equal(c.sync().startMenu, "keep");
  assert.deepEqual(c.shell.writes, [], "an up-to-date shortcut isn't rewritten");
});

test("installer's Start Menu shortcut (no AppUserModelId) gets the id; a foreign one is untouched", (t) => {
  const c = setup(t);
  c.put(c.startLink, { target: c.installedExe, cwd: path.dirname(c.installedExe), icon: c.installedExe, iconIndex: 0 });
  assert.equal(c.sync().startMenu, "replace");
  assert.equal(c.read(c.startLink).appUserModelId, APP_ID);

  const foreign = { target: path.join(c.root, "something-else.exe"), appUserModelId: "other.app" };
  c.put(c.startLink, foreign);
  assert.equal(c.sync().startMenu, "foreign");
  assert.deepEqual(c.read(c.startLink), foreign);
  assert.match(c.logs.join("\n"), /isn't an Agent PokePets shortcut/);
});

test("a deleted Desktop shortcut stays deleted until the user explicitly opts in again", (t) => {
  const c = setup(t);
  const flag = ["Agent PokePets.exe", "--create-desktop-shortcut"];
  assert.deepEqual(c.sync({ argv: flag }), { startMenu: "create", desktop: "create" });
  const link = c.read(c.deskLink);
  assert.equal(link.target, c.installedExe);
  assert.equal(link.cwd, path.dirname(c.installedExe));
  assert.equal(link.appUserModelId, APP_ID);
  assert.equal(c.read(c.stateFile).desktop, "created");

  // Later launches (and the flag again) keep it as is.
  assert.equal(c.sync().desktop, "keep");
  assert.equal(c.sync({ argv: flag }).desktop, "keep");

  fs.unlinkSync(c.deskLink);
  assert.equal(c.sync().desktop, "removed");
  assert.equal(c.read(c.stateFile).desktop, "removed");
  assert.equal(c.sync().desktop, "removed");
  assert.equal(fs.existsSync(c.deskLink), false, "a deleted Desktop shortcut isn't recreated");
  assert.equal(c.sync({ argv: flag }).desktop, "create");
  assert.equal(c.read(c.stateFile).desktop, "created");
  fs.unlinkSync(c.deskLink);
  assert.equal(c.sync({ argv: flag }).desktop, "create", "reinstall immediately after deletion");
  // The Start Menu shortcut is still kept up: toasts need it.
  fs.unlinkSync(c.startLink);
  assert.equal(c.sync().startMenu, "create");
});

test("an owned Desktop shortcut is repaired after the app moves; nothing is created without the flag", (t) => {
  const c = setup(t);
  c.sync({ argv: ["--create-desktop-shortcut"] });
  // The app now lives somewhere else and the old folder is gone.
  const movedDir = path.join(c.root, "Moved", "Agent PokePets");
  const moved = path.join(movedDir, "Agent PokePets.exe");
  fs.mkdirSync(movedDir, { recursive: true });
  fs.writeFileSync(moved, "");
  fs.rmSync(path.dirname(c.installedExe), { recursive: true });
  const r = c.sync({ execPath: moved });
  assert.deepEqual(r, { startMenu: "replace", desktop: "replace" });
  for (const p of [c.startLink, c.deskLink]) {
    const link = c.read(p);
    assert.equal(link.target, moved);
    assert.equal(link.cwd, movedDir);
    assert.equal(link.icon, moved);
  }

  // A fresh profile without the flag never touches the Desktop.
  const d = setup(t);
  assert.equal(d.sync().desktop, "not-requested");
  assert.deepEqual(fs.readdirSync(d.desktopDir), []);
});

test("Desktop opt-in leaves a foreign file alone without using up the opt-in; adopts an older shortcut of ours", (t) => {
  const c = setup(t);
  const foreign = { target: path.join(c.root, "notes.exe") };
  c.put(c.deskLink, foreign);
  assert.equal(c.sync({ argv: ["--create-desktop-shortcut"] }).desktop, "foreign");
  assert.deepEqual(c.read(c.deskLink), foreign);
  assert.equal(fs.existsSync(c.stateFile), false);

  // One that targets a deleted copy of the app is ours: it's repaired and remembered.
  c.put(c.deskLink, { target: path.join(c.root, "Old", "Agent PokePets.exe") });
  assert.equal(c.sync({ argv: ["--create-desktop-shortcut"] }).desktop, "replace");
  assert.equal(c.read(c.deskLink).target, c.installedExe);
  assert.equal(c.read(c.stateFile).desktop, "created");
});

test("a second copy doesn't take the installed app's shortcuts", (t) => {
  const c = setup(t);
  c.sync({ argv: ["--create-desktop-shortcut"] });
  const portableDir = path.join(c.root, "Downloads", "Agent PokePets-win32-x64");
  const portable = path.join(portableDir, "Agent PokePets.exe");
  fs.mkdirSync(portableDir, { recursive: true });
  fs.writeFileSync(portable, "");
  const r = c.sync({ execPath: portable });
  assert.deepEqual(r, { startMenu: "other-copy", desktop: "other-copy" });
  assert.equal(c.read(c.startLink).target, c.installedExe);
  assert.equal(c.read(c.deskLink).target, c.installedExe);
});

test("failures are reported, not thrown, and a corrupt state file counts as no opt-in yet", (t) => {
  const c = setup(t);
  fs.mkdirSync(path.dirname(c.stateFile), { recursive: true });
  fs.writeFileSync(c.stateFile, "{not json");
  const broken = { readShortcutLink: () => { throw new Error("bad"); }, writeShortcutLink: () => false };
  const r = c.sync({ shell: broken, argv: ["--create-desktop-shortcut"] });
  assert.deepEqual(r, { startMenu: "error", desktop: "error" });
  assert.match(c.logs.join("\n"), /couldn't create/);
});

test("main.js keeps shortcuts to the installed prod profile and handles the flag on a second launch", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "main", "main.js"), "utf8");
  const fn = src.slice(src.indexOf("function ensureWindowsShortcuts("), src.indexOf("async function openSession("));
  assert.match(fn, /if \(!IS_WIN \|\| PROFILE\.kind !== "prod"\) return;/);
  assert.match(fn, /stateFile: path\.join\(PROFILE\.dataDir, "windows-shortcuts\.json"\)/);
  assert.match(src, /app\.on\("second-instance", \(_e, argv\) => ensureWindowsShortcuts\(argv\)\)/);
  assert.match(src, /if \(IS_WIN && PROFILE\.kind === "prod"\) app\.setAppUserModelId\(APP_ID\)/);
});
