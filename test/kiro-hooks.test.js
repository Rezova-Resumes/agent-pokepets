"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { HookSource } = require("../src/main/sources/hooks");
const { mergeSessions } = require("../src/main/sessions");
const { windowsPowerShellPath } = require("../src/main/hooks-install");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiro hooks "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const file = path.join(home, ".kiro", "hooks", "agent-pokepets.json");
  const cli = cmd => JSON.parse(execFileSync(process.execPath,
    [require.resolve("../src/main/hooks-install"), cmd, "--kiro"],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  return { home, env, file, cli };
}

test("Kiro CLI v3 installs independently and preserves edited hooks and neighboring files", t => {
  const { cli, file } = fixture(t);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const neighbor = path.join(dir, "other.json");
  fs.writeFileSync(neighbor, "{}");
  const result = cli("install");
  assert.equal(result.kiro.file, file);
  assert.equal(result.kiro.installed, true);
  for (const [id, hook] of Object.entries(result)) if (id !== "kiro") assert.equal(fs.existsSync(hook.file), false);
  const original = fs.readFileSync(file, "utf8");
  cli("install");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  // Reformatting keeps it ours; a changed setting makes it the user's file.
  fs.appendFileSync(file, " ");
  assert.equal(cli("status").kiro.installed, true);
  const edited = original.replace('"timeout": 3', '"timeout": 30');
  assert.notEqual(edited, original);
  fs.writeFileSync(file, edited);
  assert.equal(cli("status").kiro.conflict, true);
  for (const cmd of ["install", "uninstall"]) assert.throws(() => cli(cmd), /already exists/);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
  fs.writeFileSync(file, original);
  assert.equal(cli("uninstall").kiro.installed, false);
  assert.equal(fs.existsSync(file), false);
  const backups = fs.readdirSync(dir).filter(name => name.includes(".pokepets-backup-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
  assert.equal(fs.readFileSync(neighbor, "utf8"), "{}");
});

test("Kiro's generated commands report one standalone turn, stay silent offline and leave T3 in charge of hosted sessions", async t => {
  const { home, env, file, cli } = fixture(t);
  cli("install");
  const { version, hooks } = JSON.parse(fs.readFileSync(file));
  assert.equal(version, "v1");
  assert.deepEqual(hooks.map(h => h.trigger), ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]);
  const source = new HookSource({ port: 0, token: "fixture-only" });
  t.after(() => source.stop());
  source.start();
  await once(source, "listening");
  const dir = path.join(home, ".agent-pokepets");
  fs.writeFileSync(path.join(dir, "port"), String(source.port));
  fs.writeFileSync(path.join(dir, "token"), "fixture-only");
  async function run(trigger, extra = {}, vars = {}) {
    const { action, timeout } = hooks.find(h => h.trigger === trigger);
    assert.equal(action.type, "command");
    assert.equal(timeout, 3);
    const options = { env: { ...env, ...vars }, cwd: home };
    const child = process.platform === "win32"
      ? spawn(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", action.command], options)
      : spawn("/bin/sh", ["-c", action.command], options);
    const closed = once(child, "close");
    let out = "";
    child.stdout.on("data", b => out += b);
    child.stdin.end(JSON.stringify({ hook_event_name: trigger, session_id: "session", cwd: home, ...extra }));
    assert.equal((await closed)[0], 0);
    assert.equal(out, "");
    return source.list()[0];
  }
  await run("UserPromptSubmit", {}, { T3CODE_THREAD_ID: "hosted" });
  assert.equal(source.t3Detail("hosted").status, "working");
  assert.deepEqual(source.list(), []);
  assert.equal(source.verifiedHooks.has("kiro"), false);
  const first = await run("UserPromptSubmit", { prompt: "Inspect the repo" });
  assert.equal(first.title, "Inspect the repo");
  assert.equal(first.id, "kiro:session");
  assert.equal(source.verifiedHooks.has("kiro"), true);
  const tool = await run("PreToolUse", { tool_name: "read_file", tool_input: { path: "README.md" } });
  assert.equal(tool.status, "working");
  assert.match(tool.detail, /read.file/i);
  assert.equal((await run("PostToolUse")).status, "working");
  assert.equal((await run("Stop", { agent_id: "worker" })).status, "working");
  const ready = await run("Stop");
  assert.equal(ready.status, "ready");
  assert.equal(await run("SessionEnd"), ready);
  assert.equal(source.list().length, 1);
  assert.deepEqual(mergeSessions({ hooks: source.list(), settings: { sources: { kiro: false } } }), []);
  await run("UserPromptSubmit");
  assert.equal(await run("SessionEnd"), undefined);
  fs.unlinkSync(path.join(dir, "token"));
  assert.equal(await run("UserPromptSubmit"), undefined);
});
