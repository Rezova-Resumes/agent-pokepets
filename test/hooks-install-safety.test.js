"use strict";

// Regression tests for how the installer treats other tools' config files.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { writeJsonWithBackup, clineHookFiles } = require("../src/main/hooks-install");

const posix = process.platform !== "win32";

function profile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets install safety "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, APPDATA: path.join(home, "roaming") };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [require.resolve("../src/main/hooks-install"), ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  return { home, cli };
}

test("a config is written through its symlink with the target's permissions, and a concurrent edit wins", { skip: !posix }, t => {
  const { home } = profile(t);
  const real = path.join(home, "dotfiles", "hooks.json");
  const link = path.join(home, "hooks.json");
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, JSON.stringify({ hooks: {} }), { mode: 0o600 });
  fs.symlinkSync(real, link);
  writeJsonWithBackup(link, { hooks: { Stop: [] } }, { expected: { hooks: {} } });
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8")), { hooks: { Stop: [] } });
  assert.equal(fs.statSync(real).mode & 0o777, 0o600);

  // The file changed after it was read: nothing is written and no temp file is left behind.
  fs.writeFileSync(real, JSON.stringify({ model: "edited meanwhile" }));
  assert.throws(() => writeJsonWithBackup(link, { hooks: {} }, { expected: { hooks: { Stop: [] } } }), /changed while PokePets was updating it/);
  assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8")), { model: "edited meanwhile" });
  assert.deepEqual(fs.readdirSync(path.dirname(real)).filter(f => f.endsWith(".tmp")), []);
});

test("Copilot never gets a PreToolUse hook, which would deny tools if the bridge failed", t => {
  const { home, cli } = profile(t);
  cli("install", "--copilot");
  const config = JSON.parse(fs.readFileSync(path.join(home, ".copilot", "hooks", "agent-pokepets.json"), "utf8"));
  assert.equal(config.hooks.PreToolUse, undefined);
  assert.ok(config.hooks.UserPromptSubmit && config.hooks.Stop);
});

test("the bridge script is made runnable again on install", { skip: !posix }, t => {
  const { home, cli } = profile(t);
  cli("install", "--cursor");
  const bridge = path.join(home, ".agent-pokepets", "hook.sh");
  fs.chmodSync(bridge, 0o644);
  cli("install", "--cursor");
  assert.equal(fs.statSync(bridge).mode & 0o111, 0o111);
});

test("a hand-edited Junie handler that reuses the command stays the user's", t => {
  const { home, cli } = profile(t);
  cli("install", "--junie");
  const file = path.join(home, ".junie", "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const { command } = config.hooks.Stop[0].hooks[0];
  config.hooks.Stop.push({ matcher: "mine", hooks: [{ type: "command", command, timeout: 2 }] });
  config.hooks.UserPromptSubmit.push({ hooks: [{ type: "command", command, timeout: 9, async: true }] });
  fs.writeFileSync(file, JSON.stringify(config));
  cli("uninstall", "--junie");
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(after.hooks.Stop, [{ matcher: "mine", hooks: [{ type: "command", command, timeout: 2 }] }]);
  assert.deepEqual(after.hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command, timeout: 9, async: true }] }]);
});

test("a reformatted Kiro hook file is still recognized, so it can be removed", t => {
  const { home, cli } = profile(t);
  cli("install", "--kiro");
  const file = path.join(home, ".kiro", "hooks", "agent-pokepets.json");
  fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8"))));
  assert.equal(cli("status").kiro.installed, true);
  assert.equal(cli("uninstall", "--kiro").kiro.installed, false);
  assert.equal(fs.existsSync(file), false);
});

test("Cline's PowerShell wrapper doubles curly apostrophes as well as straight ones", () => {
  const [first] = clineHookFiles({ platform: "win32", dir: "C:\\h", hookPath: "C:\\Users\\O\u2019Neil's\\hook.ps1" });
  assert.match(first.content, /& 'C:\\Users\\O\u2019\u2019Neil''s\\hook\.ps1' cline TaskStart/);
});
