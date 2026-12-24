"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ClaudeSessions, claudePromptText } = require("../src/main/sources/claude-session");
const { HookSource } = require("../src/main/sources/hooks");

const HOST_ID = "local_219048dd-3aa9-4ba3-a84e-4d7fdde70294";
const URL = `claude://code/continue?session=${HOST_ID}`;
const desktopEnv = { bundleId: "com.anthropic.claudefordesktop" };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-claude-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const registry = path.join(home, ".claude", "sessions");
  const metadata = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions", "account", "org");
  for (const dir of [registry, metadata]) fs.mkdirSync(dir, { recursive: true });
  let mtime = 1_000;
  return {
    registry,
    sessions: new ClaudeSessions({ home, env: {}, platform: "darwin" }),
    register: (pid, entry) => fs.writeFileSync(path.join(registry, `${pid}.json`), JSON.stringify(entry)),
    setTitle: (title) => {
      const file = path.join(metadata, `${HOST_ID}.json`);
      fs.writeFileSync(file, JSON.stringify({ sessionId: HOST_ID, title }));
      fs.utimesSync(file, ++mtime, mtime);
    },
  };
}

test("Claude desktop cards open their own thread under its sidebar title", (t) => {
  const f = fixture(t);
  const h = new HookSource({ claudeSessions: f.sessions });
  const send = (payload) => h.ingest({ agent: "claude", env: desktopEnv, payload: { session_id: "cli-1", cwd: "/x/proj", ...payload } });
  f.register(10, { sessionId: "cli-1", entrypoint: "claude-desktop", hostSessionId: HOST_ID });
  send({ hook_event_name: "UserPromptSubmit", prompt: "Fix the login bug" });
  let [s] = h.list();
  assert.deepEqual([s.title, s.host, s.open], ["Fix the login bug", "Claude", { kind: "url", url: URL }]);

  f.setTitle("Login bug");
  assert.equal(h.refreshClaudeSessions(), true);
  assert.equal(h.list()[0].title, "Login bug");
  assert.equal(h.refreshClaudeSessions(), false);
  f.setTitle("Renamed");
  send({ hook_event_name: "UserPromptSubmit", prompt: "now add a test" });
  assert.equal(h.list()[0].title, "Renamed");

  fs.rmSync(path.join(f.registry, "10.json"));
  send({ hook_event_name: "Stop" });
  [s] = h.list();
  assert.deepEqual([s.status, s.title, s.open.url], ["ready", "Renamed", URL], "survives the process exiting");
});

test("Claude lookups tolerate unknown, damaged and terminal sessions", (t) => {
  const f = fixture(t);
  assert.equal(new ClaudeSessions({ home: "/nonexistent", env: {} }).lookup("cli-1"), null);
  fs.writeFileSync(path.join(f.registry, "9.json"), "{");
  assert.equal(f.sessions.lookup("cli-1"), null);
  f.register(1, { sessionId: "bad", entrypoint: "claude-desktop", hostSessionId: "local_x&source=y", name: "Kept  name" });
  assert.deepEqual(f.sessions.lookup("bad"), { title: "Kept name", url: null });
  f.register(2, { sessionId: "term", entrypoint: "cli", name: "proj-3f", nameSource: "derived" });
  assert.deepEqual(f.sessions.lookup("term"), { title: null, url: null });
  f.register(3, { sessionId: "term", entrypoint: "cli", name: "My name", nameSource: "user", startedAt: 5 });
  assert.deepEqual(f.sessions.lookup("term"), { title: "My name", url: null }, "newest process wins");

  const h = new HookSource({ claudeSessions: f.sessions });
  h.ingest({ agent: "claude", env: desktopEnv, payload: { hook_event_name: "UserPromptSubmit", session_id: "unknown", prompt: "hi" } });
  assert.deepEqual(h.list()[0].open, { kind: "app", bundleId: desktopEnv.bundleId });

  // A lookup that works only after the last hook still fixes the finished card's link.
  h.ingest({ agent: "claude", env: desktopEnv, payload: { hook_event_name: "Stop", session_id: "unknown" } });
  f.register(4, { sessionId: "unknown", entrypoint: "claude-desktop", hostSessionId: HOST_ID, name: "hi" });
  assert.equal(h.refreshClaudeSessions(), true, "a new link counts as a change even with the same title");
  assert.deepEqual([h.list()[0].host, h.list()[0].open], ["Claude", { kind: "url", url: URL }]);
  assert.equal(h.refreshClaudeSessions(), false);
});

test("prompt titles skip the text Claude desktop wraps around messages", () => {
  assert.equal(claudePromptText("<system-reminder>\nNo folder.\n</system-reminder>\n\n speed up loading"), "speed up loading");
  assert.equal(claudePromptText('<wake reason="mention">\n<message from="a">old</message>\n<message trigger="true" from="human">Is a &lt; b?</message>\n</wake>'), "Is a < b?");
  assert.equal(claudePromptText('<relay from="coordinator">\nIntro\n<note>\n  Review the run\n</note>\n</relay>'), "Review the run");
  assert.equal(claudePromptText('<wake reason="timer">\n</wake>'), "");
  assert.equal(claudePromptText("<div> isn't centered"), "<div> isn't centered");
});
