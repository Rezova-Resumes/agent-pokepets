"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const {
  ensureAppDir,
  withOurHooks,
  withoutOurHooks,
  commandFor,
  isOurHook,
  hookFileName,
} = require("../src/main/hooks-install");
const { HookSource, defaultIsT3Hosted, toolDetail } = require("../src/main/sources/hooks");
const { T3Source, toSession } = require("../src/main/sources/t3");
const { colorPokeballBitmap, trayImage } = require("../src/main/icons");
const { UsageTracker } = require("../src/main/usage/tracker");
const { JsonStore } = require("../src/main/store");

test("Windows hook install generates PowerShell command, is idempotent, and uninstalls cleanly", () => {
  assert.equal(hookFileName("win32"), "hook.ps1");
  assert.equal(hookFileName("darwin"), "hook.sh");

  const winHookPath = "C:\\Users\\Alice Smith\\.agent-pokepets\\hook.ps1";
  const cmd = commandFor("claude", { platform: "win32", hookPath: winHookPath });
  assert.ok(cmd.startsWith("powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "));
  assert.ok(cmd.includes(`"${winHookPath}" claude`));
  assert.equal(isOurHook(cmd), true);

  const config = {
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "node other.mjs" }] }],
    },
  };
  const once = withOurHooks(config, "claude", { platform: "win32", hookPath: winHookPath });
  const twice = withOurHooks(once, "claude", { platform: "win32", hookPath: winHookPath });
  assert.deepEqual(once, twice);
  assert.equal(once.hooks.Stop.length, 2);
  assert.equal(once.hooks.Stop[0].hooks[0].command, "node other.mjs");
  assert.ok(once.hooks.Stop[1].hooks[0].command.includes("hook.ps1"));

  const removed = withoutOurHooks(once);
  assert.equal(removed.hooks.Stop.length, 1);
  assert.ok(!JSON.stringify(removed).includes("agent-pokepets"));
});

test("ensureAppDir copies hook.ps1 for win32", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-win-"));
  const res = ensureAppDir({ platform: "win32", appDir: dir, port: 48001 });
  assert.equal(res.port, 48001);
  assert.ok(res.token.length >= 32);
  assert.equal(path.basename(res.hookPath), "hook.ps1");
  const content = fs.readFileSync(res.hookPath, "utf8");
  assert.ok(content.includes("X-PokePets-Token"));
  assert.ok(content.includes("X-Win-App"));
  assert.ok(content.includes("app-path"));
});

test("Windows terminal detection, file paths, and case-insensitive T3 host check", () => {
  const h = new HookSource({ port: 0, token: "t", isT3Hosted: (env) => defaultIsT3Hosted(env, { t3Home: "C:\\Users\\Alice\\.t3" }) });

  // Windows Terminal session
  h.ingest({
    agent: "claude",
    env: { t3ThreadId: "", bundleId: "", termProgram: "", codexHome: "", wtSession: "guid-123", winApp: "" },
    payload: { hook_event_name: "UserPromptSubmit", session_id: "w1", cwd: "C:\\Users\\Alice\\code\\my-app", prompt: "Fix build" },
  });
  let [s] = h.list();
  assert.equal(s.host, "Windows Terminal");
  assert.equal(s.project, "my-app");
  assert.deepEqual(s.open, { kind: "win-app", winApp: "WindowsTerminal" });

  // VS Code via X-Win-App / TERM_PROGRAM
  h.ingest({
    agent: "codex",
    env: { t3ThreadId: "", bundleId: "", termProgram: "vscode", codexHome: "", wtSession: "", winApp: "Cursor" },
    payload: { hook_event_name: "UserPromptSubmit", session_id: "w2", cwd: "D:\\work\\repo", prompt: "Refactor" },
  });
  const cursorSession = h.list().find((x) => x.id === "codex:w2");
  assert.equal(cursorSession.host, "Cursor");
  assert.equal(cursorSession.project, "repo");
  assert.deepEqual(cursorSession.open, { kind: "win-app", winApp: "Cursor" });

  // Windows backslash paths in toolDetail
  assert.equal(toolDetail({ tool_name: "Edit", tool_input: { file_path: "C:\\Users\\Alice\\src\\main.js" } }), "Editing main.js");
  assert.equal(toolDetail({ tool_name: "Read", tool_input: { path: "D:\\repo\\README.md" } }), "Reading README.md");

  // Case-insensitive T3-hosted Codex path check on Windows
  assert.equal(
    defaultIsT3Hosted({ bundleId: "", codexHome: "c:\\users\\alice\\.t3\\userdata\\providers\\codex" }, { t3Home: "C:\\Users\\Alice\\.t3" }),
    true,
  );
  assert.equal(
    defaultIsT3Hosted({ bundleId: "", codexHome: "C:\\Users\\Alice\\.codex" }, { t3Home: "C:\\Users\\Alice\\.t3" }),
    false,
  );
});

test("T3Source reads SQLite via node:sqlite without external sqlite3 binary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-t3-"));
  const dbPath = path.join(dir, "statev2.sqlite");
  const envFile = path.join(dir, "environment-id");
  fs.writeFileSync(envFile, "env-win-1\n");

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, payload_json TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, requested_at TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, payload_json TEXT, updated_at TEXT);
  `);
  const nowIso = new Date().toISOString();
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?)").run("p1", "No project", "C:\\Users\\Alice\\code\\pokepets");
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, NULL)").run("th1", "p1", "Windows port", "{}");
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, NULL)").run("th1", "run1", 1, "claudeAgent", "running", nowIso);
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)").run("th1", "assistant", JSON.stringify({ text: "Working on **Windows** support" }), nowIso);
  db.close();

  const src = new T3Source({ db: dbPath, envFile, recentMinutes: 60 });
  src.poll();
  assert.equal(src.available, true);
  assert.equal(src.sessions.length, 1);
  assert.equal(src.sessions[0].project, "pokepets");
  assert.equal(src.sessions[0].status, "working");
  assert.equal(src.sessions[0].open.url, "t3code://threads/env-win-1/th1");

  // Fallback open action includes Windows process names when environmentId is missing
  const noEnv = toSession({ threadId: "t", runId: "r", provider: "codex", status: "running", requestedAt: nowIso, cwd: "C:\\dev\\app" }, null);
  assert.equal(noEnv.project, "app");
  assert.ok(Array.isArray(noEnv.open.winProcess) && noEnv.open.winProcess.includes("T3 Code"));
});

test("Windows tray icon renders full-color BGRA bitmap without template mode", () => {
  const buf = colorPokeballBitmap(32);
  assert.equal(buf.length, 32 * 32 * 4);
  // Check top half has red pixels (BGRA: R at offset +2)
  let redPixels = 0;
  for (let i = 0; i < buf.length; i += 4) {
    if (buf[i + 2] > 180 && buf[i] < 50 && buf[i + 3] > 200) redPixels++;
  }
  assert.ok(redPixels > 50, `expected red Poké Ball pixels, got ${redPixels}`);

  let templateCalled = false;
  const fakeNativeImage = {
    createFromBitmap(b, opts) {
      return {
        b,
        opts,
        setTemplateImage() {
          templateCalled = true;
        },
      };
    },
  };
  const winImg = trayImage(fakeNativeImage, { platform: "win32" });
  assert.equal(templateCalled, false);
  assert.equal(winImg.opts.width, 32);

  const macImg = trayImage(fakeNativeImage, { platform: "darwin" });
  assert.equal(templateCalled, true);
  assert.equal(macImg.opts.width, 36);
});

test("assets/icon.ico is a valid multi-resolution Windows ICO containing PNG frames", () => {
  const icoPath = path.join(__dirname, "..", "assets", "icon.ico");
  const buf = fs.readFileSync(icoPath);
  assert.equal(buf.readUInt16LE(0), 0); // reserved
  assert.equal(buf.readUInt16LE(2), 1); // ICO type
  const count = buf.readUInt16LE(4);
  assert.ok(count >= 5, `expected at least 5 icon sizes, got ${count}`);
  // First entry points to PNG signature
  const offset = buf.readUInt32LE(6 + 12);
  assert.deepEqual(buf.subarray(offset, offset + 4), Buffer.from([137, 80, 78, 71]));
});

test("UsageTracker handles CRLF JSONL transcripts from Windows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-crlf-"));
  const claudeDir = path.join(dir, "claude");
  fs.mkdirSync(claudeDir);
  const installedAt = Date.now();
  const store = new JsonStore(path.join(dir, "usage.json"), { installedAt });
  const tracker = new UsageTracker(store, { roots: [{ provider: "claude", dir: claudeDir }] });
  const line = JSON.stringify({
    type: "assistant",
    timestamp: new Date(installedAt + 1000).toISOString(),
    requestId: "req_win",
    sessionId: "s_win",
    message: { id: "msg_win", model: "claude-x", usage: { input_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 25 } },
  });
  fs.writeFileSync(path.join(claudeDir, "win.jsonl"), `${line}\r\n`);
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 175);
});
