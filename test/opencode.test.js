"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const { HookSource } = require("../src/main/sources/hooks");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "opencode hooks "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "config files"),
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  };
  const file = path.join(env.XDG_CONFIG_HOME, "opencode", "plugins", "agent-pokepets.js");
  const cli = cmd => JSON.parse(execFileSync(process.execPath,
    [require.resolve("../src/main/hooks-install"), cmd, "--opencode"],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  return { home, env, file, cli };
}

test("OpenCode honors XDG, installs independently and only removes unchanged plugins", t => {
  const { file, cli } = fixture(t);
  const result = cli("install");
  assert.equal(result.opencode.file, file);
  assert.equal(result.opencode.installed, true);
  for (const [id, hook] of Object.entries(result)) if (id !== "opencode") assert.equal(fs.existsSync(hook.file), false);
  const original = fs.readFileSync(file, "utf8");
  assert.equal(cli("install").opencode.installed, true);
  fs.appendFileSync(file, "// custom");
  assert.equal(cli("status").opencode.conflict, true);
  for (const cmd of ["install", "uninstall"]) assert.throws(() => cli(cmd), /already exists/);
  assert.equal(fs.readFileSync(file, "utf8"), original + "// custom");
  fs.writeFileSync(file, original);
  assert.equal(cli("uninstall").opencode.installed, false);
  assert.equal(fs.existsSync(file), false);
  const dir = path.dirname(file);
  const backups = fs.readdirSync(dir).filter(name => name.includes(".pokepets-backup-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
});

// Run the installed module in its own home so it uses the real HTTP transport
// and never touches the developer's bridge or usage ledger.
async function plugin(t) {
  const { home, env, file, cli } = fixture(t);
  cli("install");
  const source = new HookSource({ port: 0, token: "fixture" });
  t.after(() => source.stop());
  source.start();
  await once(source, "listening");
  const dir = path.join(home, ".agent-pokepets");
  fs.writeFileSync(path.join(dir, "port"), String(source.port));
  fs.writeFileSync(path.join(dir, "token"), "fixture");
  const states = [];
  source.on("change", () => states.push(source.list().map(s => s.status).join(",")));
  const run = (script, vars = {}) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import plugin from ${JSON.stringify(pathToFileURL(file).href)};
    const directory = process.cwd();
    const sessionID = "main";
    const tokens = { input: 100, output: 20, reasoning: 6, cache: { read: 25, write: 3 } };
    ${script}
  `], { cwd: home, env: { ...env, ...vars }, timeout: 10000 });
  const ledger = () => fs.readFileSync(path.join(dir, "opencode-usage", "requests.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  return { source, states, run, ledger };
}

const expectedRow = { sessionId: "main", id: "step", timestampMs: 1234, input: 100, output: 20, reasoning: 6, read: 25, write: 3 };

test("OpenCode v1 flushes the final status and records only completed assistant usage", async t => {
  const { source, states, run, ledger } = await plugin(t);
  await run(`
    const hooks = await plugin.server({ directory });
    const emit = (type, fields) => hooks.event({ event: { type, properties: { sessionID, ...fields } } });
    await emit("session.created", { sessionID: "child", info: { id: "child", parentID: sessionID } });
    await emit("session.status", { sessionID: "child", status: { type: "busy" } });
    await emit("session.status", { status: { type: "busy" } });
    await emit("session.status", { status: { type: "busy" } });
    await emit("permission.asked", { id: "perm", prompt: "private" });
    await emit("permission.replied", { requestID: "perm" });
    const info = { id: "step", sessionID, role: "assistant", tokens, text: "private" };
    await emit("message.updated", { info });
    await emit("message.updated", { info: { ...info, time: { completed: 1234 } } });
    await emit("session.status", { status: { type: "idle" } });
    await emit("session.idle");
    await hooks.dispose();
  `);
  assert.deepEqual(states, ["working", "waiting", "working", "ready"]);
  assert.equal(source.list()[0].id, "opencode:main");
  assert.deepEqual(ledger(), [expectedRow]);
});

test("OpenCode v2 drains pending events, filters locations and ignores cumulative usage", async t => {
  const { states, run, ledger } = await plugin(t);
  await run(`
    let finish, subscription;
    const done = new Promise(resolve => { finish = resolve; });
    async function* subscribe({ signal }) {
      subscription = signal;
      const data = { sessionID, tokens, text: "private" };
      yield { type: "session.execution.started", data };
      yield { type: "session.step.ended", id: "elsewhere", location: { directory: "other" }, created: 1234, data };
      yield { type: "session.usage.updated", id: "total", created: 1234, data };
      yield { type: "session.step.ended", id: "step", created: 1234, data };
      yield { type: "session.execution.failed", data };
      yield { type: "session.execution.succeeded", data };
      yield { type: "session.execution.started", data };
      yield { type: "session.execution.interrupted", data };
      yield { type: "session.execution.started", data };
      yield { type: "session.execution.succeeded", data };
      finish();
    }
    const dispose = plugin.setup({ location: { directory }, event: { subscribe } });
    await done;
    await dispose();
    if (!subscription.aborted) throw new Error("Subscription still active");
  `);
  assert.deepEqual(states, ["working", "error", "working", "stopped", "working", "ready"]);
  assert.deepEqual(ledger(), [expectedRow]);
});

test("OpenCode hosted by T3 updates its thread without creating a standalone card", async t => {
  const { source, run } = await plugin(t);
  await run(`
    const hooks = await plugin.server({ directory });
    await hooks.event({ event: { type: "session.status", properties: { sessionID, status: { type: "busy" } } } });
    await hooks.dispose();
  `, { T3CODE_THREAD_ID: "hosted" });
  assert.equal(source.t3Detail("hosted").status, "working");
  assert.deepEqual(source.list(), []);
  assert.equal(source.verifiedHooks.has("opencode"), false);
});
