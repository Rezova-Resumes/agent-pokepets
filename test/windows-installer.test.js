"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { windowsPowerShellPath } = require("../src/main/hooks-install");

const installer = path.join(__dirname, "..", "scripts", "install-win.ps1");
const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

test("Windows installer preserves builds and data across upgrades, failures, and rollbacks", { skip: process.platform !== "win32", timeout: 45_000 }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets install [test]-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, LOCALAPPDATA: path.join(root, "local"), APPDATA: path.join(root, "roaming"), USERPROFILE: root };
  const folder = path.join(env.LOCALAPPDATA, "Programs", "Agent PokePets");
  const backups = path.join(env.LOCALAPPDATA, "Programs", "Agent PokePets Backups");
  const appAsar = (dir) => path.join(dir, "resources", "app.asar");
  const installedVersion = () => fs.readFileSync(appAsar(folder), "utf8");
  const shortcut = path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Agent PokePets.lnk");
  const wake = path.join(root, ".agent-pokepets", "wake");
  const save = path.join(env.APPDATA, "Agent PokePets", "game.json");
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const fixture = (version) => {
    const dir = path.join(root, version);
    write(path.join(dir, "Agent PokePets.exe"), version);
    write(appAsar(dir), version);
    return dir;
  };
  const run = (args, extraEnv = {}) => spawnSync(windowsPowerShellPath(), [...ps, ...args], {
    env: { ...env, ...extraEnv },
    encoding: "utf8",
    timeout: 12_000,
    windowsHide: true,
  });
  const install = (...args) => run(["-File", installer, ...args]);
  const success = (result) => assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  const failure = (result, match) => {
    assert.equal(result.status, 1, result.error?.message || result.stderr || result.stdout);
    assert.match(result.stderr, match);
  };
  const v1 = fixture("first build");
  const v2 = fixture("second build");
  const incomplete = fixture("incomplete build");
  fs.unlinkSync(appAsar(incomplete));
  write(wake, "");
  write(save, "existing pet");

  success(install("-From", v1));
  assert.equal(installedVersion(), "first build");
  assert.ok(fs.statSync(shortcut).size > 0);
  failure(install("-From", incomplete), /Missing or empty package file/);
  assert.equal(installedVersion(), "first build");

  // Lock the existing shortcut so publishing the new one fails after the binary swap.
  const shortcutBefore = fs.readFileSync(shortcut);
  const lockScript = [
    '$file = [IO.File]::Open($env:POKEPETS_TEST_SHORTCUT, "Open", "Read", "Read");',
    'try { & $env:POKEPETS_TEST_INSTALLER -From $env:POKEPETS_TEST_PACKAGE } finally { $file.Dispose() }',
  ].join(" ");
  failure(run(["-Command", lockScript], {
    POKEPETS_TEST_SHORTCUT: shortcut,
    POKEPETS_TEST_INSTALLER: installer,
    POKEPETS_TEST_PACKAGE: v2,
  }), /Replace/);
  assert.equal(installedVersion(), "first build");
  assert.deepEqual(fs.readFileSync(shortcut), shortcutBefore);
  assert.deepEqual(fs.readdirSync(backups), []);
  assert.ok(fs.existsSync(wake));

  success(install("-From", v2));
  assert.equal(installedVersion(), "second build");
  const [backupId] = fs.readdirSync(backups);
  assert.equal(fs.readFileSync(appAsar(path.join(backups, backupId)), "utf8"), "first build");

  success(install("-Rollback"));
  assert.equal(installedVersion(), "first build");
  assert.deepEqual(fs.readdirSync(backups).map(id => fs.readFileSync(appAsar(path.join(backups, id)), "utf8")).sort(), ["first build", "second build"]);
  assert.equal(fs.readFileSync(save, "utf8"), "existing pet");
  assert.ok(fs.existsSync(wake));
  assert.deepEqual(fs.readdirSync(path.dirname(folder)).filter(name => name.includes("-stage-")), []);
});
