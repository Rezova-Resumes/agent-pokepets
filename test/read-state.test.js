"use strict";
// Read state and subagent hand-offs: when a card may disappear. Getting these wrong either
// hides finished work you never saw or hides a thread that is still running.
const test = require("node:test");
const assert = require("node:assert/strict");
const { fixtureSql } = require("./fixtures/sqlite");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mergeSessions, summarize, trayEntries } = require("../src/main/sessions");
const { buildQuery, toSession } = require("../src/main/sources/t3");
const { FrontApp } = require("../src/main/sources/front-app");
const { T3ReadGuard, T3_BUNDLE_ID, T3_BROWSER_NAMES, normalizeT3Browser } = require("../src/main/sources/t3-read");

const settings = { sources: { t3: true, claude: true, codex: true }, showSubagents: false, readyRetentionMin: 60 };
const TERMINAL = "com.apple.Terminal";

// ---------------------------------------------------------------------------------------------
// Subagent hand-offs

function family({ now = Date.now(), parent = {}, children = [] } = {}) {
  const base = { source: "t3", agent: "claude", title: "x", subagent: false, updatedAt: now };
  return [
    { ...base, id: "t3:p", status: "ready", seen: true, reviewKey: "p-run", finishedAt: now - 1000, detail: "Delegated", ...parent },
    ...children.map((c, i) => ({ ...base, id: `t3:c${i}`, subagent: true, parentId: "t3:p", providerThreadId: `native-${i}`, reviewKey: `c${i}-run`, ...c })),
  ];
}
const byId = (cards) => new Map(cards.map((s) => [s.id, s]));

test("a parent that ended its turn stays working while its subagent threads run", () => {
  const t3 = family({ children: [{ status: "working" }, { status: "working" }] });
  const cards = mergeSessions({ t3, settings });
  assert.deepEqual(cards.map((s) => [s.id, s.status]), [["t3:p", "working"]], "T3 marking it read must not hide it");
  assert.equal(cards[0].detail, "Waiting on 2 subagents");
  assert.equal(cards[0].subagentCount, 2);
  assert.equal(summarize(cards).mood, "working");

  const shown = byId(mergeSessions({ t3, settings: { ...settings, showSubagents: true } }));
  assert.deepEqual([...shown.keys()].sort(), ["t3:c0", "t3:c1", "t3:p"]);
  assert.equal(shown.get("t3:p").status, "working");
});

test("one running subagent among finished ones still holds the parent, with the right count", () => {
  const t3 = family({ children: [{ status: "ready" }, { status: "working" }, { status: "error" }] });
  const cards = mergeSessions({ t3, settings });
  const parent = byId(cards).get("t3:p");
  assert.equal(parent.status, "working");
  assert.equal(parent.detail, "Waiting on 1 subagent");
  assert.equal(parent.subagentCount, 1);
});

test("a hidden subagent that needs input surfaces on its parent; a shown one gets its own card", () => {
  const t3 = family({ children: [{ status: "waiting" }, { status: "working" }] });
  const hidden = mergeSessions({ t3, settings });
  assert.deepEqual(hidden.map((s) => [s.id, s.status, s.detail]), [["t3:p", "waiting", "A subagent needs your input"]]);
  assert.equal(summarize(hidden).mood, "waiting");

  const shown = mergeSessions({ t3, settings: { ...settings, showSubagents: true } });
  assert.deepEqual(shown.map((s) => [s.id, s.status]), [["t3:c0", "waiting"], ["t3:p", "working"], ["t3:c1", "working"]]);
});

test("cancelled and interrupted T3 parents leave live workers with their own actionable cards", () => {
  const worker = (threadId, status) => toSession({
    threadId, runId: threadId + "-run", status, relationship: "subagent", parentThreadId: "p",
    requestedAt: iso(Date.now()), completedAt: status === "completed" ? iso(Date.now()) : null,
  }, "env");
  const children = [worker("busy", "running"), worker("ask", "waiting"), worker("done", "completed"), worker("failed", "failed")];
  for (const status of ["cancelled", "interrupted"]) {
    const t3 = [...children, toSession({ threadId: "p", status }, "env")];
    const cards = mergeSessions({ t3, settings });
    assert.deepEqual(cards.map((s) => [s.id, s.status, s.open.url]), [
      ["t3:ask", "waiting", "t3code://threads/env/ask"],
      ["t3:busy", "working", "t3code://threads/env/busy"],
    ]);
    assert.equal(trayEntries(cards, { max: 1 }).entries[0].session.reviewKey, "ask-run");
    const shown = mergeSessions({ t3, settings: { ...settings, showSubagents: true } });
    assert.deepEqual(shown.map((s) => s.id), ["t3:ask", "t3:failed", "t3:done", "t3:busy"]);
  }
});

test("a stopped or missing ancestor exposes nested workers without duplicating their requests", () => {
  const [root, child, grandchild] = family({
    parent: { status: "stopped" },
    children: [{ status: "working" }, { status: "waiting", parentId: "t3:c0" }],
  });
  const ids = (t3) => mergeSessions({ t3, settings }).map((s) => [s.id, s.status]);
  assert.deepEqual(ids([grandchild, child, root]), [["t3:c1", "waiting"], ["t3:c0", "working"]]);
  assert.deepEqual(ids([grandchild, child]), [["t3:c1", "waiting"], ["t3:c0", "working"]]);
  assert.deepEqual(ids([grandchild, { ...child, status: "ready" }, root]), [["t3:c1", "waiting"]]);
  assert.deepEqual(ids([grandchild, { ...child, status: "stopped" }, { ...root, status: "working" }]),
    [["t3:c1", "waiting"], ["t3:p", "working"]]);
  assert.deepEqual(ids([child, { ...root, status: "working" }]), [["t3:p", "working"]]);
  assert.deepEqual(ids([{ ...child, status: "ready" }, root]), []);
});

test("a held parent ignores dismissal, read marks and retention until its subagents finish", () => {
  const now = Date.now();
  const old = now - 5 * 3600_000;
  const t3 = family({ now, parent: { finishedAt: old, updatedAt: old }, children: [{ status: "working" }] });
  const held = mergeSessions({ t3, reviewed: { "p-run": now }, settings, now });
  assert.deepEqual(held.map((s) => [s.id, s.status]), [["t3:p", "working"]]);

  // Subagent done: the parent's own finished run is judged normally again.
  t3[1] = { ...t3[1], status: "ready" };
  assert.equal(mergeSessions({ t3, reviewed: { "p-run": now }, settings, now }).length, 0, "dismissed");
  assert.equal(mergeSessions({ t3, settings, now }).length, 0, "past retention");
  const fresh = family({ now, parent: { seen: false }, children: [{ status: "ready" }] });
  assert.deepEqual(mergeSessions({ t3: fresh, settings, now }).map((s) => [s.id, s.status]), [["t3:p", "ready"]]);
  const seen = family({ now, children: [{ status: "ready" }] });
  assert.equal(mergeSessions({ t3: seen, settings, now }).length, 0, "read and done");
});

test("a parent's own state wins over its subagents when it needs you or failed", () => {
  const waiting = mergeSessions({ t3: family({ parent: { status: "waiting", detail: "Approve?" }, children: [{ status: "working" }] }), settings });
  assert.deepEqual(waiting.map((s) => [s.status, s.detail, s.subagentCount]), [["waiting", "Approve?", 1]]);
  const failed = mergeSessions({ t3: family({ parent: { status: "error", seen: false }, children: [{ status: "working" }] }), settings });
  assert.deepEqual(failed.map((s) => [s.status, s.subagentCount]), [["error", 1]]);
  const working = mergeSessions({ t3: family({ parent: { status: "working", detail: "Reading files" }, children: [{ status: "working" }] }), settings });
  assert.deepEqual(working.map((s) => [s.status, s.detail, s.subagentCount]), [["working", "Reading files", 1]]);
});

test("hook-reported workers alone never hold a finished parent open", () => {
  const t3 = family({ parent: { seen: false } });
  const cards = mergeSessions({ t3, settings, subagents: () => ["claude:stale-worker"] });
  assert.deepEqual(cards.map((s) => [s.status, s.subagentCount]), [["ready", 1]]);
  const seen = mergeSessions({ t3: family(), settings, subagents: () => ["claude:stale-worker"] });
  assert.equal(seen.length, 0);
  // With a T3 child running, hook workers add to the count without double-counting it.
  const both = mergeSessions({ t3: family({ children: [{ agent: "codex", status: "working" }] }), settings, subagents: () => ["codex:native-0", "codex:extra"] });
  assert.equal(both[0].subagentCount, 2);
});

test("turning the T3 source off hides held parents too", () => {
  const t3 = family({ children: [{ status: "waiting" }] });
  assert.equal(mergeSessions({ t3, settings: { ...settings, sources: { ...settings.sources, t3: false } } }).length, 0);
});

// ---------------------------------------------------------------------------------------------
// T3 database: parents of running subagents, visit times, open thread

const T3_SCHEMA = `
  create table orchestration_v2_projection_runs(thread_id, run_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at);
  create table orchestration_v2_projection_threads(thread_id, title, project_id, payload_json, archived_at, deleted_at);
  create table projection_projects(project_id, title, workspace_root);
  create table orchestration_v2_projection_runtime_requests(thread_id, status);
  create table orchestration_v2_projection_messages(thread_id, role, updated_at, payload_json);
  create table orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json);
  create table orchestration_events(sequence integer primary key, aggregate_kind, stream_id, event_type, payload_json, occurred_at);
`;

function t3Db(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-read-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => fixtureSql(db, statement, { query: /^\s*(select|with)\b/i.test(statement) });
  sql(T3_SCHEMA);
  const rows = () => JSON.parse(sql(buildQuery(60)) || "[]").map((row) => toSession(row, "env"));
  const visit = (thread, at, lastVisitedAt = at, type = "thread.visited") =>
    sql(`insert into orchestration_events (aggregate_kind, stream_id, event_type, payload_json, occurred_at)
         values ('thread', '${thread}', '${type}', '{"lastVisitedAt":"${lastVisitedAt}"}', '${at}');`);
  return { sql, rows, visit };
}
const iso = (ms) => new Date(ms).toISOString();

test("T3 lists a parent whose turn ended hours ago while its subagent thread still runs", (t) => {
  const { sql, rows } = t3Db(t);
  const old = iso(Date.now() - 3 * 3600_000);
  sql(`insert into orchestration_v2_projection_threads values
         ('p', 'Parent', null, '{}', null, null),
         ('c', 'Child', null, '{"lineage":{"parentThreadId":"p","relationshipToParent":"subagent"}}', null, null),
         ('f', 'Fork', null, '{"lineage":{"parentThreadId":"q","relationshipToParent":"fork"}}', null, null),
         ('q', 'Fork parent', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values
         ('p', 'p-run', 1, 'claude', null, 'completed', '${old}', '${old}'),
         ('c', 'c-run', 1, 'claude', null, 'running', '${iso(Date.now())}', null),
         ('q', 'q-run', 1, 'claude', null, 'completed', '${old}', '${old}'),
         ('f', 'f-run', 1, 'claude', null, 'running', '${iso(Date.now())}', null);`);
  const listed = byId(rows());
  assert.deepEqual([...listed.keys()].sort(), ["t3:c", "t3:f", "t3:p"], "a fork doesn't pull in its old parent");
  assert.equal(listed.get("t3:c").parentId, "t3:p");
  assert.deepEqual(mergeSessions({ t3: rows(), settings }).map((s) => [s.id, s.status]), [["t3:f", "working"], ["t3:p", "working"]]);

  sql(`update orchestration_v2_projection_runs set status = 'completed', completed_at = '${old}' where thread_id in ('c', 'f');`);
  assert.deepEqual(rows(), [], "nothing old is listed once the subagent is done");
});

test("a nested worker stays actionable when its interrupted ancestor ages out of the T3 query", (t) => {
  const { sql, rows } = t3Db(t);
  const old = iso(Date.now() - 3 * 3600_000);
  const now = iso(Date.now());
  sql(`insert into orchestration_v2_projection_threads values
         ('p', 'Parent', null, '{}', null, null),
         ('c', 'Child', null, '{"lineage":{"parentThreadId":"p","relationshipToParent":"subagent"}}', null, null),
         ('w', 'Worker', null, '{"lineage":{"parentThreadId":"c","relationshipToParent":"subagent"}}', null, null);
       insert into orchestration_v2_projection_runs values
         ('p', 'p-run', 1, 'claude', null, 'interrupted', '${old}', '${now}'),
         ('c', 'c-run', 1, 'claude', null, 'completed', '${old}', '${old}'),
         ('w', 'w-run', 1, 'claude', null, 'running', '${old}', null);`);
  const cards = () => mergeSessions({ t3: rows(), settings }).map((s) => [s.open.url, s.status]);
  assert.equal(byId(rows()).get("t3:p").status, "stopped");
  assert.deepEqual(cards(), [["t3code://threads/env/w", "working"]]);
  sql(`update orchestration_v2_projection_runs set completed_at = '${old}' where thread_id = 'p';
       insert into orchestration_v2_projection_runtime_requests values ('w', 'pending');`);
  assert.equal(byId(rows()).has("t3:p"), false);
  assert.deepEqual(cards(), [["t3code://threads/env/w", "waiting"]]);
  sql(`update orchestration_v2_projection_runtime_requests set status = 'resolved';
       update orchestration_v2_projection_runs set status = 'completed', completed_at = '${now}' where thread_id = 'w';`);
  assert.deepEqual(cards(), []);
});

test("progress uses the current parent run, including settled results and only the latest retry per worker", (t) => {
  const { sql, rows } = t3Db(t);
  const now = iso(Date.now());
  sql(`insert into orchestration_v2_projection_threads values
         ('p', 'Parent', null, '{}', null, null),
         ('c', 'Worker', null, '{"lineage":{"parentThreadId":"p","relationshipToParent":"subagent"}}', null, null);
       insert into orchestration_v2_projection_runs values
         ('p', 'run', 1, 'claude', null, 'running', '${now}', null),
         ('c', 'child', 1, 'claude', 'native', 'running', '${now}', null);
       insert into orchestration_v2_projection_turn_items values
         ('a', 'p', 'old', 1, 'subagent', 'failed', '${now}', '{"childThreadId":"old"}'),
         ('b', 'p', 'run', 2, 'subagent', 'completed', '${now}', '{"childThreadId":"done"}'),
         ('c', 'p', 'run', 3, 'subagent', 'running', '${now}', '{"childThreadId":"c"}'),
         ('d', 'p', 'run', 4, 'subagent', 'failed', '${now}', '{"childThreadId":"retry"}'),
         ('e', 'p', 'run', 5, 'subagent', 'completed', '${now}', '{"childThreadId":"retry"}'),
         ('f', 'p', 'run', 6, 'subagent', 'interrupted', '${now}', '{"childThreadId":"cancelled"}');`);
  const parent = () => mergeSessions({ t3: rows(), settings })[0];
  assert.deepEqual(parent().subagentProgress, { done: 2, total: 3, waiting: 0, failed: 0 });
  assert.equal(parent().runWorkers, undefined, "the renderer needs counts only");
  sql(`update orchestration_v2_projection_turn_items set status='completed' where turn_item_id='c';
       update orchestration_v2_projection_threads set payload_json='{"settledOverride":"settled"}' where thread_id='c';`);
  assert.deepEqual(parent().subagentProgress, { done: 3, total: 3, waiting: 0, failed: 0 });
  assert.equal(parent().status, "working", "the parent is still writing");
  sql(`update orchestration_v2_projection_runs set status='completed', completed_at='${now}' where thread_id='p';`);
  assert.equal(parent().status, "ready");
  assert.equal(parent().subagentProgress, undefined);
  sql(`insert into orchestration_v2_projection_runs values ('p', 'next', 2, 'claude', null, 'running', '${now}', null);`);
  assert.equal(parent().subagentProgress, undefined);
});

test("a hidden failure leaves the group without failing the parent, and requests take priority", () => {
  const runWorkers = [{ child: "c0", status: "failed" }, { child: "c1", status: "running" }];
  const t3 = family({ parent: { status: "working", runWorkers }, children: [{ status: "error" }, { status: "working" }] });
  t3.push({ id: "other", source: "t3", status: "working", updatedAt: Date.now() });
  const cards = mergeSessions({ t3, settings });
  const parent = cards[0];
  assert.equal(parent.id, "t3:p");
  assert.equal(parent.status, "working");
  assert.equal(summarize(cards).counts.error, 0);
  assert.deepEqual(parent.subagentProgress, { done: 0, total: 2, waiting: 0, failed: 1 });
  assert.equal(trayEntries(cards, { max: 1 }).entries[0].session, parent);
  const shown = mergeSessions({ t3, settings: { ...settings, showSubagents: true } });
  assert.equal(shown[0].id, "t3:c0");
  assert.equal(byId(shown).get("t3:p").subagentFailure, undefined);
  t3[2].status = "waiting";
  const ask = mergeSessions({ t3, settings })[0];
  assert.equal(ask.status, "waiting");
  assert.equal(ask.subagentRequest, t3[2].title);
  assert.equal(ask.subagentProgress.waiting, 1);
  assert.equal(ask.subagentProgress.failed, 1);
  t3[1].status = "working";
  assert.equal(mergeSessions({ t3, settings })[0].subagentProgress.failed, 0, "a live retry supersedes failure");
});

test("failed subagents leave the parent's grid once settled or seen, not on T3's background visits", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const c = clock(Date.now());
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  const progress = () => mergeSessions({ t3: guard.apply(rows()), settings, now: c.now() }).find((s) => s.id === "t3:p").subagentProgress;
  const failedAt = c.now();
  const child = (id) => `('${id}', '${id}', null, '{"lineage":{"parentThreadId":"p","relationshipToParent":"subagent"}}', null, null)`;
  sql(`insert into orchestration_v2_projection_threads values ('p', 'Parent', null, '{}', null, null), ${["f1", "f2", "r1", "r2"].map(child).join(", ")};
       insert into orchestration_v2_projection_runs values
         ('p', 'run', 1, 'claude', null, 'running', '${iso(failedAt - 60_000)}', null),
         ('r1', 'r1-run', 1, 'claude', null, 'running', '${iso(failedAt)}', null),
         ('r2', 'r2-run', 1, 'claude', null, 'running', '${iso(failedAt)}', null);
       insert into orchestration_v2_projection_turn_items values
         ('a', 'p', 'run', 1, 'subagent', 'failed', '${iso(failedAt)}', '{"childThreadId":"f1"}'),
         ('b', 'p', 'run', 2, 'subagent', 'failed', '${iso(failedAt)}', '{"childThreadId":"f2"}'),
         ('c', 'p', 'run', 3, 'subagent', 'running', '${iso(failedAt)}', '{"childThreadId":"r1"}'),
         ('d', 'p', 'run', 4, 'subagent', 'running', '${iso(failedAt)}', '{"childThreadId":"r2"}');`);
  assert.deepEqual(progress(), { total: 4, done: 0, failed: 2, waiting: 0 });

  // T3 has the parent open in the background and records a visit as the failures land.
  for (let at = failedAt - 3000; at <= failedAt + 1000; at += 1000) front.record(TERMINAL, at);
  visit("p", iso(failedAt + 300));
  assert.equal(progress().failed, 2, "nobody saw it");
  assert.equal(guard.needsFrontApp(rows()), true);
  // Front-app samples age out; the same visit isn't judged again.
  for (let i = 0; i < 180; i++) { c.advance(1000); front.record(TERMINAL); }
  assert.equal(progress().failed, 2);

  // Settling a failed child clears it.
  sql(`update orchestration_v2_projection_threads set payload_json = '{"settledOverride":"settled"}' where thread_id = 'f1';`);
  assert.deepEqual(progress(), { total: 3, done: 0, failed: 1, waiting: 0 });

  // Coming back to T3 with the parent open clears the rest.
  c.advance(1000);
  front.record(T3_BUNDLE_ID);
  assert.deepEqual(progress(), { total: 2, done: 0, failed: 0, waiting: 0 });
  assert.equal(guard.failuresPending, false);

  // A new failure after that shows up again, until you open the parent from the pet.
  c.advance(60_000);
  front.record(TERMINAL);
  sql(`update orchestration_v2_projection_turn_items set status = 'failed', updated_at = '${iso(c.now())}' where turn_item_id = 'c';
       update orchestration_v2_projection_runs set status = 'failed', completed_at = '${iso(c.now())}' where thread_id = 'r1';`);
  assert.deepEqual(progress(), { total: 2, done: 0, failed: 1, waiting: 0 });
  guard.lookedAt({ reviewKey: "run" }, c.now() + 10);
  assert.deepEqual(progress(), { total: 1, done: 0, failed: 0, waiting: 0 });
});

test("a visit to the parent while T3 was in front clears its failed subagents", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const c = clock(Date.now());
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  const failedAt = c.now() - 30_000;
  sql(`insert into orchestration_v2_projection_threads values ('p', 'Parent', null, '{}', null, null), ('q', 'Other', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values ('p', 'run', 1, 'claude', null, 'running', '${iso(failedAt - 60_000)}', null);
       insert into orchestration_v2_projection_turn_items values
         ('a', 'p', 'run', 1, 'subagent', 'failed', '${iso(failedAt)}', '{"childThreadId":"f1"}'),
         ('b', 'p', 'run', 2, 'subagent', 'completed', '${iso(failedAt)}', '{"childThreadId":"ok"}');`);
  const parent = () => mergeSessions({ t3: guard.apply(rows()), settings, now: c.now() })[0];
  assert.equal(parent().subagentProgress.failed, 1);
  // You looked at it in T3, then moved to another thread: still seen.
  front.record(T3_BUNDLE_ID, c.now() - 2000);
  visit("p", iso(c.now() - 2000));
  visit("q", iso(c.now() - 1000));
  assert.deepEqual(parent().subagentProgress, { total: 1, done: 1, failed: 0, waiting: 0 });
  assert.equal(parent().failuresSeenAt, undefined, "the renderer doesn't get it");
});

test("unmatched hooks keep active counts, matching hooks are deduped, native items can report progress", () => {
  const runWorkers = [{ child: "done", status: "completed" }, { child: "c0", status: "running" }];
  const t3 = family({ parent: { status: "working", runWorkers }, children: [{ status: "working" }] });
  const parent = (...ids) => mergeSessions({ t3, settings, subagents: () => ids })[0];
  assert.equal(parent("claude:native-0").subagentProgress.total, 2);
  assert.equal(parent("extra").subagentProgress, undefined);
  assert.equal(parent("extra").subagentCount, 2);
  t3[1].id = "t3:earlier";
  assert.equal(parent().subagentProgress, undefined, "a child from another run has no known total here");
  t3.pop();
  runWorkers[1].native = true;
  assert.deepEqual(parent().subagentProgress, { total: 2, done: 1, failed: 0, waiting: 0 });
});

test("T3 rows carry when the latest visit happened and which thread is open", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const done = Date.now() - 10_000;
  sql(`insert into orchestration_v2_projection_threads values ('a', 'A', null, '{}', null, null), ('b', 'B', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values
         ('a', 'a-run', 1, 'claude', null, 'completed', '${iso(done - 5000)}', '${iso(done)}'),
         ('b', 'b-run', 1, 'claude', null, 'completed', '${iso(done - 5000)}', '${iso(done)}');`);
  let r = byId(rows());
  assert.equal(r.get("t3:a").visitedAt, null);
  assert.equal(r.get("t3:a").openInT3, false);

  visit("a", iso(done + 150), iso(done));
  r = byId(rows());
  assert.equal(r.get("t3:a").seen, true);
  assert.equal(r.get("t3:a").visitedAt, done + 150, "the event time, not T3's lastVisitedAt");
  assert.equal(r.get("t3:a").openInT3, true);

  visit("b", iso(done + 4000), iso(done));
  r = byId(rows());
  assert.equal(r.get("t3:a").openInT3, false);
  assert.equal(r.get("t3:b").openInT3, true);
  // Marking unread doesn't move which thread is open.
  visit("a", iso(done + 5000), iso(done - 1000), "thread.marked-unread");
  r = byId(rows());
  assert.equal(r.get("t3:a").seen, false);
  assert.equal(r.get("t3:b").openInT3, true);
});

// ---------------------------------------------------------------------------------------------
// Front app samples

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => (now += ms), set: (ms) => (now = ms) };
}

test("front app: answers only near a sample and prefers the last one before the moment", () => {
  const c = clock();
  const front = new FrontApp({ now: c.now });
  assert.equal(front.at(c.now()), undefined, "no samples, no answer");
  front.record(TERMINAL, 1_000_000);
  front.record(T3_BUNDLE_ID, 1_001_000);
  assert.equal(front.at(1_000_500), TERMINAL);
  assert.equal(front.at(1_001_000), T3_BUNDLE_ID);
  assert.equal(front.at(999_000), TERMINAL, "just before sampling started: nearest sample after");
  assert.equal(front.at(990_000), undefined, "long before sampling started");
  assert.equal(front.at(1_010_000), undefined, "long after sampling stopped");
  c.set(1_002_000);
  assert.equal(front.current(), T3_BUNDLE_ID);
  c.set(1_010_000);
  assert.equal(front.current(), undefined, "stale samples don't count as now");
});

test("front app: keeps two minutes of samples and reports only changes", () => {
  const front = new FrontApp();
  const changes = [];
  front.on("change", (id) => changes.push(id));
  for (let i = 0; i <= 300; i++) front.record(i < 200 ? TERMINAL : T3_BUNDLE_ID, i * 1000);
  assert.deepEqual(changes, [TERMINAL, T3_BUNDLE_ID]);
  assert.ok(front.samples.length <= 121, `kept ${front.samples.length}`);
  assert.equal(front.at(100_000), undefined, "aged out");
  assert.equal(front.at(250_000), T3_BUNDLE_ID);
});

test("front app: samples only while active and never overlaps reads", async () => {
  let calls = 0;
  let release;
  const front = new FrontApp({ intervalMs: 5, read: () => { calls += 1; return new Promise((r) => (release = r)); } });
  front.setActive(true);
  front.setActive(true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1, "a slow read isn't stacked");
  release(TERMINAL);
  await new Promise((r) => setTimeout(r, 30));
  front.setActive(false);
  const after = calls;
  await new Promise((r) => setTimeout(r, 30));
  release?.(TERMINAL);
  assert.ok(after >= 2);
  assert.equal(calls, after, "stopped");
  assert.ok(front.samples.length >= 1);
});

test("front app: the real lookup returns a bundle id or null without throwing", { skip: process.platform !== "darwin" }, async () => {
  const { readFront } = require("../src/main/sources/front-app");
  const id = await readFront();
  assert.ok(id === null || /^[\w.-]+$/.test(id), String(id));
});

// ---------------------------------------------------------------------------------------------
// Which of T3's read marks count

function guarded({ start = 1_000_000 } = {}) {
  const c = clock(start);
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  // Samples every second from `from` to `to` (inclusive), all showing `app`.
  const frontmost = (app, from, to = from) => {
    for (let at = from; at <= to; at += 1000) front.record(app, at);
  };
  const ready = (fields = {}) => ({ id: "t3:a", source: "t3", status: "ready", seen: true, reviewKey: "run-1", finishedAt: start, visitedAt: start + 150, openInT3: true, ...fields });
  const seen = (s, browser = "off") => {
    guard.browser = browser;
    return guard.apply([s])[0].seen;
  };
  return { c, front, guard, frontmost, ready, seen };
}

test("read guard: an automatic visit while T3 was frontmost counts", () => {
  const { frontmost, ready, seen, c } = guarded();
  frontmost(T3_BUNDLE_ID, c.now() - 3000, c.now() + 2000);
  c.advance(2000);
  assert.equal(seen(ready()), true);
});

test("T3 browser: only a known browser name on macOS can opt in", () => {
  for (const name of T3_BROWSER_NAMES) assert.equal(normalizeT3Browser(name, "darwin"), name);
  for (const value of [undefined, null, true, "off", "com.apple.Safari", "com.apple.Terminal", "__proto__", ["Chrome"]]) {
    assert.equal(normalizeT3Browser(value, "darwin"), "off");
  }
  for (const platform of ["win32", "linux"]) assert.equal(normalizeT3Browser("Chrome", platform), "off");
});

test("T3 browser: only the selected browser and desktop count at the automatic visit", () => {
  for (const [name, id] of [["Safari", "com.apple.Safari"], ["Chrome", "com.google.Chrome"], ["Firefox", "org.mozilla.firefox"]]) {
    const { frontmost, ready, seen, c } = guarded();
    frontmost(id, c.now());
    c.advance(1000);
    frontmost(TERMINAL, c.now()); // left before the poll
    assert.equal(seen(ready({ reviewKey: "default" })), false);
    assert.equal(seen(ready({ reviewKey: "other" }), name === "Safari" ? "Chrome" : "Safari"), false);
    assert.equal(seen(ready({ reviewKey: "selected" }), name), true);
  }
  const { frontmost, ready, seen, c } = guarded();
  frontmost(T3_BUNDLE_ID, c.now());
  assert.equal(seen(ready(), "Firefox"), true);
  assert.equal(seen(ready({ seen: false }), "Firefox"), false, "never invent a read mark");
});

test("T3 browser: a missing current sample never matches Off or a selected browser", () => {
  const { frontmost, ready, seen, c } = guarded();
  frontmost(TERMINAL, c.now());
  assert.equal(seen(ready()), false);
  c.advance(60_000);
  assert.equal(seen(ready(), "off"), false);
  assert.equal(seen(ready(), "Safari"), false);
});

test("T3 browser: changing the selection keeps pending visits guarded by the open thread", () => {
  const { frontmost, ready, seen, c } = guarded();
  frontmost(TERMINAL, c.now());
  assert.equal(seen(ready(), "Safari"), false);
  c.advance(1000);
  frontmost("com.google.Chrome", c.now());
  assert.equal(seen(ready(), "Safari"), false);
  assert.equal(seen(ready(), "off"), false);
  assert.equal(seen(ready({ openInT3: false }), "Chrome"), false);
  assert.equal(seen(ready(), "Chrome"), true);
  assert.equal(seen(ready(), "off"), true, "confirmed visits stay confirmed");
});

test("read guard: an automatic visit with T3 in the background is held until T3 comes forward with it open", () => {
  const { guard, frontmost, ready, seen, c, front } = guarded();
  const t0 = c.now();
  frontmost(TERMINAL, t0 - 3000, t0 + 2000);
  c.set(t0 + 2000);
  assert.equal(seen(ready()), false);
  assert.equal(guard.pending.size, 1);

  // Still in the terminal ten minutes later: the old samples are gone, but the answer holds.
  frontmost(TERMINAL, t0 + 3000, t0 + 600_000);
  c.set(t0 + 600_000);
  assert.equal(front.at(t0 + 150), undefined);
  assert.equal(seen(ready()), false);

  // T3 comes forward showing another thread: still unread.
  frontmost(T3_BUNDLE_ID, t0 + 601_000);
  c.set(t0 + 601_000);
  assert.equal(seen(ready({ openInT3: false })), false);

  // That thread is open: read, and it stays read after you leave T3 again.
  assert.equal(seen(ready()), true);
  frontmost(TERMINAL, t0 + 602_000);
  c.set(t0 + 602_000);
  assert.equal(seen(ready()), true);
  assert.equal(guard.pending.size, 0);
});

test("read guard: the thread open in T3 doesn't count while T3 is in the background", () => {
  const { frontmost, ready, seen, c } = guarded();
  const t0 = c.now();
  frontmost(TERMINAL, t0 - 3000, t0 + 60_000);
  c.set(t0 + 60_000);
  for (let i = 0; i < 5; i++) assert.equal(seen(ready({ openInT3: true })), false);
});

test("read guard: opening the thread later counts wherever you are when we notice", () => {
  const { frontmost, ready, seen, c } = guarded();
  const t0 = c.now();
  frontmost(TERMINAL, t0 - 3000, t0 + 30_000);
  c.set(t0 + 2000);
  assert.equal(seen(ready()), false);
  // A new visit 20s after the finish is a click on the thread (or its card), not T3's own mark.
  c.set(t0 + 30_000);
  assert.equal(seen(ready({ visitedAt: t0 + 20_000 })), true);
});

test("read guard: a visit long after the finish counts even with no samples", () => {
  const { ready, seen, c } = guarded();
  c.advance(60_000);
  assert.equal(seen(ready({ visitedAt: c.now() - 1000 })), true);
});

test("read guard: with no samples around the visit, T3's mark is believed", () => {
  const { ready, seen } = guarded();
  assert.equal(seen(ready()), true, "e.g. PokéPets started after the run finished");
  const other = guarded();
  assert.equal(other.seen(other.ready({ visitedAt: null })), true, "no visit time");
});

test("read guard: back in T3 with the thread open before the visit was even polled", () => {
  const { frontmost, ready, seen, c } = guarded();
  const t0 = c.now();
  frontmost(TERMINAL, t0 - 2000, t0 + 1000);
  frontmost(T3_BUNDLE_ID, t0 + 2000);
  c.set(t0 + 2000);
  assert.equal(seen(ready()), true);
});

test("read guard: each new run and each mark-unread is judged afresh", () => {
  const { guard, frontmost, ready, seen, c } = guarded();
  const t0 = c.now();
  frontmost(T3_BUNDLE_ID, t0 - 3000, t0 + 1000);
  c.set(t0 + 1000);
  assert.equal(seen(ready()), true);

  // Marked unread, then T3 marks it read again automatically while you're elsewhere.
  assert.equal(guard.apply([ready({ seen: false })])[0].seen, false);
  assert.equal(guard.confirmed.size, 0);
  frontmost(TERMINAL, t0 + 2000, t0 + 10_000);
  c.set(t0 + 10_000);
  assert.equal(seen(ready({ finishedAt: t0 + 8000, visitedAt: t0 + 8100 })), false);

  // A new run on the same thread doesn't inherit the old run's confirmation.
  frontmost(TERMINAL, t0 + 11_000, t0 + 20_000);
  c.set(t0 + 20_000);
  assert.equal(seen(ready({ reviewKey: "run-2", finishedAt: t0 + 19_000, visitedAt: t0 + 19_100 })), false);
  assert.deepEqual([...guard.pending.keys()], ["run-2"], "run-1 forgotten once it's gone");
});

test("read guard: leaves everything but T3's read ready and failed cards alone", () => {
  const { guard, frontmost, c } = guarded();
  frontmost(TERMINAL, c.now() - 3000, c.now());
  const input = [
    { id: "w", status: "working", seen: false },
    { id: "q", status: "waiting" },
    { id: "e", status: "error", seen: false, reviewKey: "e" },
    { id: "x", status: "stopped", seen: true, reviewKey: "x" },
    { id: "r", status: "ready", seen: false, reviewKey: "r" },
  ];
  assert.deepEqual(guard.apply(input), input);
  assert.equal(guard.pending.size, 0);
});

test("read guard: front-app sampling runs only while a run could finish or a card is held", () => {
  const { guard, frontmost, ready, seen, c } = guarded();
  assert.equal(guard.needsFrontApp([]), false);
  assert.equal(guard.needsFrontApp([ready({ seen: false })]), false);
  assert.equal(guard.needsFrontApp([{ status: "working" }]), true);
  assert.equal(guard.needsFrontApp([{ status: "waiting" }]), true);
  frontmost(TERMINAL, c.now() - 3000, c.now() + 1000);
  c.advance(1000);
  seen(ready());
  assert.equal(guard.needsFrontApp([ready()]), true, "held");
  guard.apply([]);
  assert.equal(guard.needsFrontApp([]), false, "released once the card is gone");
});

// ---------------------------------------------------------------------------------------------
// End to end: T3 database -> read guard -> cards

test("end to end: a run finishing in a background T3 stays a Ready card until you look", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const c = clock(Date.now());
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  const cards = () => mergeSessions({ t3: guard.apply(rows()), settings, now: c.now() });
  const t0 = c.now();
  const sample = (app) => { c.advance(1000); front.record(app); };

  sql(`insert into orchestration_v2_projection_threads values ('a', 'A', null, '{}', null, null), ('b', 'B', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values ('a', 'a-run', 1, 'claude', null, 'running', '${iso(t0 - 60_000)}', null);`);
  visit("a", iso(t0 - 60_000));
  for (let i = 0; i < 3; i++) sample(TERMINAL);
  assert.deepEqual(cards().map((s) => s.status), ["working"]);
  assert.equal(guard.needsFrontApp(rows()), true);

  // Finishes while you're in the terminal; T3 marks it read 150ms later because it's open.
  const done = c.now();
  sql(`update orchestration_v2_projection_runs set status = 'completed', completed_at = '${iso(done)}';`);
  visit("a", iso(done + 150), iso(done));
  sample(TERMINAL);
  sample(TERMINAL);
  assert.equal(rows()[0].seen, true, "T3 says read");
  assert.deepEqual(cards().map((s) => [s.id, s.status]), [["t3:a", "ready"]], "but nobody saw it");

  // Switch to T3 while it shows thread b: still unread.
  visit("b", iso(c.now()));
  sample(T3_BUNDLE_ID);
  assert.equal(cards().length, 1);
  // Click thread a: read.
  sample(T3_BUNDLE_ID);
  visit("a", iso(c.now()), iso(done));
  assert.equal(cards().length, 0);
});

test("end to end: a run finishing while you watch it in T3 clears right away", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const c = clock(Date.now());
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  const done = c.now();
  for (let at = done - 3000; at <= done; at += 1000) front.record(T3_BUNDLE_ID, at);
  sql(`insert into orchestration_v2_projection_threads values ('a', 'A', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values ('a', 'a-run', 1, 'claude', null, 'completed', '${iso(done - 60_000)}', '${iso(done)}');`);
  visit("a", iso(done + 150), iso(done));
  c.advance(2000);
  front.record(TERMINAL);
  assert.equal(mergeSessions({ t3: guard.apply(rows()), settings, now: c.now() }).length, 0);
});

test("end to end: a failed run clears once you open its thread in T3, not when T3 marks it in the background", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const c = clock(Date.now());
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  const cards = () => mergeSessions({ t3: guard.apply(rows()), settings, now: c.now() });
  const done = c.now();
  for (let at = done - 3000; at <= done; at += 1000) front.record(TERMINAL, at);
  sql(`insert into orchestration_v2_projection_threads values ('a', 'A', null, '{}', null, null), ('b', 'B', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values ('a', 'a-run', 1, 'claude', null, 'failed', '${iso(done - 60_000)}', '${iso(done)}');`);
  assert.deepEqual(cards().map((s) => s.status), ["error"]);

  // T3 had it open in the background when it failed: that automatic mark doesn't count.
  visit("a", iso(done + 150), iso(done));
  c.advance(1000);
  front.record(TERMINAL);
  assert.equal(rows()[0].seen, true, "T3 says read");
  assert.deepEqual(cards().map((s) => s.status), ["error"], "but nobody saw it");

  // Opening the thread later clears it.
  c.advance(5000);
  front.record(T3_BUNDLE_ID);
  visit("a", iso(c.now()), iso(done));
  assert.equal(cards().length, 0);

  // A new failed run on the same thread is a new card.
  const again = c.advance(60_000);
  sql(`insert into orchestration_v2_projection_runs values ('a', 'a-run2', 2, 'claude', null, 'failed', '${iso(again - 1000)}', '${iso(again)}');`);
  visit("b", iso(again + 4000));
  assert.deepEqual(cards().map((s) => s.status), ["error"]);
});


test("end to end: a delegating parent T3 marked read stays working, then waits for you to look", (t) => {
  const { sql, rows, visit } = t3Db(t);
  const c = clock(Date.now());
  const front = new FrontApp({ now: c.now });
  const guard = new T3ReadGuard({ frontApp: front });
  const cards = () => mergeSessions({ t3: guard.apply(rows()), settings, now: c.now() }).map((s) => [s.id, s.status]);
  const t0 = c.now();
  for (let at = t0 - 3000; at <= t0 + 2000; at += 1000) front.record(TERMINAL, at);
  sql(`insert into orchestration_v2_projection_threads values
         ('p', 'Parent', null, '{}', null, null),
         ('c', 'Child', null, '{"lineage":{"parentThreadId":"p","relationshipToParent":"subagent"}}', null, null);
       insert into orchestration_v2_projection_runs values
         ('p', 'p-run', 1, 'claude', null, 'completed', '${iso(t0 - 60_000)}', '${iso(t0)}'),
         ('c', 'c-run', 1, 'claude', null, 'running', '${iso(t0 - 1000)}', null);`);
  visit("p", iso(t0 + 150), iso(t0));
  c.set(t0 + 2000);
  assert.deepEqual(cards(), [["t3:p", "working"]]);

  // The subagent finishes and the parent picks up its result in a new run that ends unseen.
  const t1 = t0 + 30_000;
  for (let at = t0 + 3000; at <= t1 + 2000; at += 1000) front.record(TERMINAL, at);
  sql(`update orchestration_v2_projection_runs set status = 'completed', completed_at = '${iso(t1 - 5000)}' where thread_id = 'c';
       insert into orchestration_v2_projection_runs values ('p', 'p-run-2', 2, 'claude', null, 'completed', '${iso(t1 - 4000)}', '${iso(t1)}');`);
  visit("p", iso(t1 + 150), iso(t1));
  c.set(t1 + 2000);
  assert.deepEqual(cards(), [["t3:p", "ready"]]);
});
