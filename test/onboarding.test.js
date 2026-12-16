"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { agentFolders, cachedAgentFolders } = require("../src/main/onboarding");
const Onboarding = require("../src/renderer/onboarding");

// ---------- agent folders ----------

test("agentFolders checks only whether each agent's folder exists, honoring overrides", () => {
  const home = path.join(path.sep, "home", "you");
  const seen = [];
  const present = new Set([path.join(home, ".claude"), path.join(path.sep, "custom", "codex"), path.join(home, ".gemini", "antigravity-cli")]);
  const result = agentFolders({ home, env: { CODEX_HOME: path.join(path.sep, "custom", "codex") }, exists: (d) => (seen.push(d), present.has(d)) });
  assert.deepEqual(result, { t3: false, claude: true, codex: true, antigravity: true, copilot: false, cursor: false, opencode: false, kiro: false, junie: false, devin: false, cline: false, pi: false });
  assert.ok(!seen.includes(path.join(home, ".codex")));
  // A failing check counts as missing instead of throwing.
  assert.deepEqual(agentFolders({ home, exists: () => { throw new Error("EACCES"); } }), { t3: false, claude: false, codex: false, antigravity: false, copilot: false, cursor: false, opencode: false, kiro: false, junie: false, devin: false, cline: false, pi: false });
});

test("cachedAgentFolders looks again only after its ttl", () => {
  let now = 0;
  let calls = 0;
  const get = cachedAgentFolders({ home: "/h", exists: () => (calls++, false) }, { ttlMs: 1000, now: () => now });
  get();
  get();
  const perLookup = calls;
  now = 999;
  get();
  assert.equal(calls, perLookup);
  now = 1000;
  get();
  assert.equal(calls, perLookup * 2);
});

// ---------- what the guide says ----------

function state(over = {}) {
  const base = {
    settings: { sources: { t3: true, claude: true, codex: true, antigravity: true } },
    health: {
      t3: false,
      hooks: { claude: { installed: false }, codex: { installed: false }, antigravity: { installed: false }, copilot: { installed: false }, cursor: { installed: false }, opencode: { installed: false }, kiro: { installed: false }, junie: { installed: false }, devin: { installed: false }, cline: { installed: false }, pi: { installed: false } },
      agents: { t3: false, claude: false, codex: false, antigravity: false, copilot: false, cursor: false, opencode: false, kiro: false, junie: false, devin: false, cline: false, pi: false },
    },
    usage: { byProvider: {} },
    profile: { manageHooks: true },
    t3Connection: { status: "signed-out" },
  };
  return {
    ...base,
    ...over,
    settings: { ...base.settings, ...over.settings },
    health: { ...base.health, ...over.health, agents: { ...base.health.agents, ...over.health?.agents } },
  };
}
const byId = (s) => Object.fromEntries(Onboarding.agentStatuses(s).map((a) => [a.id, a]));

test("a computer with no agents lists every supported agent as not found", () => {
  const a = byId(state());
  assert.deepEqual(Object.keys(a), ["t3", "claude", "codex", "antigravity", "copilot", "cursor", "opencode", "kiro", "junie", "devin", "cline", "pi"]);
  for (const x of Object.values(a)) assert.equal(x.label, "Not found", x.id);
  for (const x of Object.values(a)) assert.equal(x.tone, "muted", x.id);
});

test("T3 can read its threads while installed standalone hooks still await verification", () => {
  const a = byId(state({
    health: { t3: true, hooks: { claude: { installed: true }, codex: { installed: false }, antigravity: { installed: true } }, agents: { codex: true } },
    t3Connection: { status: "connected" },
  }));
  assert.equal(a.t3.label, "Connected");
  assert.match(a.t3.hint, /Quick Chat is signed in/);
  assert.equal(a.claude.label, "Hooks installed");
  assert.equal(a.claude.tone, "muted");
  assert.equal(a.codex.label, "Not connected");
  assert.equal(a.codex.tone, "warn");
  assert.match(a.codex.hint, /threads in T3 Code already show up/);
  assert.equal(a.antigravity.label, "Hooks installed");
});

test("only accepted standalone activity verifies each hook during this launch", () => {
  const { HookSource } = require("../src/main/sources/hooks");
  const source = new HookSource({});
  const payload = { session_id: "test", hook_event_name: "UserPromptSubmit" };
  const s = state();
  for (const hook of Object.values(s.health.hooks)) hook.installed = true;
  const rows = () => {
    s.health.verifiedHooks = [...source.verifiedHooks];
    return byId(s);
  };
  source.ingest({ agent: "claude", env: { t3ThreadId: "t3" }, payload });
  source.ingest({ agent: "claude", env: {}, payload: { ...payload, session_id: "" } });
  source.ingest({ agent: "codex", env: {}, payload: { ...payload, hook_event_name: "PostToolUse" } });
  assert.equal(source.verifiedHooks.size, 0);
  source.ingest({ agent: "claude", env: {}, payload });
  assert.equal(rows().claude.label, "Verified");
  assert.equal(rows().codex.label, "Hooks installed");
  source.ingest({ agent: "codex", env: {}, payload });
  assert.equal(rows().codex.label, "Verified");
  source.ingest({ agent: "antigravity", env: {}, payload: {
    hookEventName: "PreInvocation", conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
  } });
  assert.equal(rows().antigravity.label, "Verified");
  s.settings.sources.codex = false;
  assert.equal(rows().codex.label, "Off");
  s.settings.sources.codex = true;
  s.health.hooks.antigravity.disabled = true;
  assert.equal(rows().antigravity.label, "Turned off");
  s.health.hooks.antigravity.disabled = false;
  source.resetVerification(false);
  assert.equal(rows().claude.label, "Hooks installed");
  assert.equal(rows().codex.label, "Hooks installed");
  assert.equal(rows().antigravity.label, "Verified");
  source.resetVerification(true);
  assert.equal(rows().antigravity.label, "Hooks installed");
});

test("found but not set up, tokens seen, turned off and unreadable hooks each say so", () => {
  const a = byId(state({
    settings: { sources: { t3: false, claude: true, codex: true, antigravity: true } },
    health: { hooks: { claude: { installed: false, error: "Unexpected token" }, codex: { installed: true }, antigravity: { installed: true, disabled: true }, kiro: { installed: false } }, agents: { t3: true, kiro: true } },
    usage: { byProvider: { kiro: 1200 } },
  }));
  assert.equal(a.t3.tone, "off");
  assert.equal(a.claude.label, "Can't check");
  assert.match(a.codex.hint, /approve/);
  assert.equal(a.antigravity.label, "Turned off");
  assert.equal(a.kiro.label, "Estimated XP");
  // T3 installed but its database not readable yet.
  assert.equal(byId(state({ health: { agents: { t3: true } } })).t3.label, "Not open");
  // Usage alone counts as found.
  assert.equal(byId(state({ usage: { byProvider: { claude: 5 } } })).claude.label, "Not connected");
});

test("setup is offered only to the installed app, and only for hooks that are missing", () => {
  const found = { health: { agents: { claude: true, antigravity: true } } };
  assert.deepEqual(Onboarding.setupOffer(state(found)), { manage: true, terminal: true, optional: [{ id: "antigravity", name: "Antigravity" }], blocked: false });
  const dev = Onboarding.setupOffer(state({ ...found, profile: { manageHooks: false } }));
  assert.deepEqual(dev, { manage: false, terminal: false, optional: [], blocked: true });
  const done = state({ health: { hooks: { claude: { installed: true }, codex: { installed: true }, antigravity: { installed: true } } } });
  assert.deepEqual(Onboarding.setupOffer(done), { manage: true, terminal: false, optional: [], blocked: false });
  // Unreadable files are fixed in Settings, not here.
  const broken = state({ health: { hooks: { claude: { installed: false, error: "x" }, codex: { installed: false }, antigravity: { error: "y" } } } });
  assert.equal(Onboarding.setupOffer(broken).terminal, false);
  assert.equal(Onboarding.setupOffer(state({ health: { hooks: { error: "boom" } } })).terminal, false);
  // Antigravity isn't pushed on people who don't use it.
  assert.deepEqual(Onboarding.setupOffer(state()).optional, []);
});

test("Kiro estimates remain separate from verified cards and OpenCode offers its plugin", () => {
  const s = state({ health: { agents: { opencode: true } }, usage: { byProvider: { kiro: 12 } } });
  assert.equal(byId(s).kiro.label, "Estimated XP");
  assert.deepEqual(Onboarding.setupOffer(s).optional.map(a => a.id), ["opencode", "kiro"]);
  for (const id of ["opencode", "kiro"]) s.health.hooks[id].installed = true;
  assert.equal(byId(s).kiro.label, "Hooks installed");
  assert.deepEqual(Onboarding.setupOffer(s).optional, []);
  s.health.verifiedHooks = ["opencode", "kiro"];
  assert.equal(byId(s).kiro.label, "Verified");
  assert.equal(byId(s).opencode.label, "Verified");
});

test("Kiro T3 cards follow the same subagent visibility setting as other providers", () => {
  const { toSession } = require("../src/main/sources/t3");
  const { mergeSessions } = require("../src/main/sessions");
  const parent = toSession({ threadId: "parent", provider: "kiro", status: "running" }, "test");
  const child = toSession({ threadId: "child", parentThreadId: "parent", relationship: "subagent", provider: "acpRegistry_kiro_cli", status: "running" }, "test");
  const cards = (settings) => mergeSessions({ t3: [parent, child], settings });
  assert.deepEqual(cards({}).map(s => [s.agent, s.status, s.subagentCount]), [["kiro", "working", 1]]);
  assert.equal(cards({ showSubagents: true }).filter(s => s.agent === "kiro").length, 2);
});

test("Copilot and Cursor setup follows folder detection, hook verification and source switches", () => {
  const home = path.resolve("/home/test");
  const env = { COPILOT_HOME: path.join(home, "custom") };
  const agents = agentFolders({ home, env, exists: file => [env.COPILOT_HOME, path.join(home, ".cursor")].includes(file) });
  const s = state({ health: { agents } });
  const offers = () => Onboarding.setupOffer(s).optional.map(a => a.id);
  assert.deepEqual(offers(), ["copilot", "cursor"]);
  s.health.hooks.copilot.installed = true;
  assert.deepEqual(offers(), ["cursor"]);
  assert.equal(byId(s).copilot.label, "Hooks installed");
  s.health.verifiedHooks = ["copilot"];
  assert.equal(byId(s).copilot.label, "Verified");
  s.health.hooks.cursor.partial = true;
  assert.equal(byId(s).cursor.label, "Incomplete");
  s.settings.sources.cursor = false;
  assert.equal(byId(s).cursor.label, "Off");
  assert.deepEqual(offers(), []);
});
