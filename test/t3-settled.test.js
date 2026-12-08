"use strict";
// T3 threads you settled, un-settled or that started again: a settled thread must never sit
// under "Needs you", and a thread with new work must come back. Also T3's current read marks
// (`thread.visit-recorded`, the projection's lastVisitedAt) and stale request statuses.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mergeSessions, summarize } = require("../src/main/sessions");
const { T3Source, buildQuery, toSession, isSettled } = require("../src/main/sources/t3");
const { FrontApp } = require("../src/main/sources/front-app");
const { T3ReadGuard, T3_BUNDLE_ID } = require("../src/main/sources/t3-read");
const { WaitingNotices } = require("../src/main/waiting-notices");

const settings = { sources: { t3: true, claude: true, codex: true }, showSubagents: false, readyRetentionMin: 60 };
const TERMINAL = "com.apple.Terminal";
const iso = (ms) => new Date(ms).toISOString();
const ids = (cards) => cards.map((s) => [s.id, s.status]);

// The parts of T3's schema PokéPets reads (statev2.sqlite, late 2026).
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-settled-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", ["-json", db, statement], { encoding: "utf8" });
  sql(T3_SCHEMA);
  const rows = () => JSON.parse(sql(buildQuery(60)) || "[]").map((row) => toSession(row, "env"));
  const byId = () => new Map(rows().map((s) => [s.id, s]));
  const thread = (id, payload = {}) =>
    sql(`insert into orchestration_v2_projection_threads values ('${id}', '${id.toUpperCase()}', null, '${JSON.stringify(payload)}', null, null);`);
  // Replaces the thread's projection payload, as T3 does on every thread event.
  const payload = (id, fields) => {
    const current = JSON.parse(JSON.parse(sql(`select payload_json as p from orchestration_v2_projection_threads where thread_id = '${id}';`))[0].p);
    const next = { ...current, ...fields };
    sql(`update orchestration_v2_projection_threads set payload_json = '${JSON.stringify(next)}' where thread_id = '${id}';`);
  };
  const run = (id, ordinal, status, requestedAt, completedAt = null) =>
    sql(`insert into orchestration_v2_projection_runs values ('${id}', '${id}-run-${ordinal}', ${ordinal}, 'claude', null, '${status}', '${iso(requestedAt)}', ${completedAt === null ? "null" : `'${iso(completedAt)}'`});`);
  const request = (id, status) => sql(`insert into orchestration_v2_projection_runtime_requests values ('${id}', '${status}');`);
  const event = (id, type, at, body = {}) =>
    sql(`insert into orchestration_events (aggregate_kind, stream_id, event_type, payload_json, occurred_at)
         values ('thread', '${id}', '${type}', '${JSON.stringify(body)}', '${iso(at)}');`);
  // T3's own visit: the projection's read mark moves (clamped to the thread's last activity),
  // and a `thread.visit-recorded` event lands; `opens` is there when you opened the thread.
  const visit = (id, at, lastVisitedAt, { opened = false } = {}) => {
    payload(id, { lastVisitedAt: iso(lastVisitedAt) });
    event(id, "thread.visit-recorded", at, { lastVisitedAt: iso(lastVisitedAt), ...(opened ? { opens: { openedAt: at } } : {}) });
  };
  const settle = (id, at) => {
    payload(id, { settledOverride: "settled", settledAt: iso(at), unsettledAt: null });
    event(id, "thread.settled", at, { settledAt: iso(at) });
  };
  const unsettle = (id, at, override = "active") => {
    payload(id, { settledOverride: override, settledAt: null, unsettledAt: iso(at) });
    event(id, "thread.unsettled", at, { unsettledAt: iso(at) });
  };
  return { db, dir, sql, rows, byId, thread, payload, run, request, event, visit, settle, unsettle };
}

// ---------------------------------------------------------------------------------------------
// Runtime requests

test("only pending requests ask for you: cancelled and expired ones don't keep a thread waiting or listed", (t) => {
  const db = t3Db(t);
  const old = Date.now() - 3 * 3600_000;
  for (const id of ["cancelled", "expired", "resolved", "pending"]) {
    db.thread(id);
    db.run(id, 1, "completed", old - 60_000, old);
    db.request(id, id);
  }
  // Settling cancels requests, so a cancelled one alongside a resolved one is common.
  db.request("cancelled", "resolved");
  assert.deepEqual(ids(db.rows()), [["t3:pending", "waiting"]], "old threads with closed requests aren't listed at all");
  assert.equal(db.byId().get("t3:pending").settled, false);

  const recent = Date.now() - 60_000;
  db.sql(`update orchestration_v2_projection_runs set requested_at = '${iso(recent - 1000)}', completed_at = '${iso(recent)}';`);
  const byId = db.byId();
  for (const id of ["cancelled", "expired", "resolved"]) assert.equal(byId.get(`t3:${id}`).status, "ready", id);
});

// ---------------------------------------------------------------------------------------------
// Settled threads

test("a settled thread is never under Needs you, whatever its request, run or read state says", (t) => {
  const db = t3Db(t);
  const now = Date.now();
  // A stale pending request (an older T3 left it), a run stuck "waiting", an unread finish and
  // a failure, each on a thread you settled.
  db.thread("asks");
  db.run("asks", 1, "completed", now - 120_000, now - 60_000);
  db.request("asks", "pending");
  db.thread("stuck");
  db.run("stuck", 1, "waiting", now - 120_000);
  db.thread("unread");
  db.run("unread", 1, "completed", now - 120_000, now - 60_000);
  db.thread("failed");
  db.run("failed", 1, "failed", now - 120_000, now - 60_000);
  for (const id of ["asks", "stuck", "unread", "failed"]) {
    assert.notEqual(mergeSessions({ t3: db.rows(), settings, now }).find((s) => s.id === `t3:${id}`), undefined, `${id} shows before settling`);
    db.settle(id, now - 30_000);
  }
  const rows = db.rows();
  assert.deepEqual(rows, [], "settled threads are excluded at the SQL layer, regardless of status");
  const cards = mergeSessions({ t3: rows, settings, now });
  assert.deepEqual(cards, []);
  assert.equal(summarize(cards).mood, "idle");
  // Even if a settled session object reaches mergeSessions directly, it is dropped.
  const direct = { id: "t3:direct", source: "t3", status: "waiting", settled: true, reviewKey: "r-direct", updatedAt: now };
  assert.deepEqual(mergeSessions({ t3: [direct], reviewed: {}, settings: { ...settings, readyRetentionMin: 10_000 }, now }), []);
});

test("recently settled threads do not crowd unsettled completions out of the 60-thread recent cap", (t) => {
  const db = t3Db(t);
  const now = Date.now();
  db.thread("keep");
  db.run("keep", 1, "completed", now - 30 * 60_000, now - 25 * 60_000);
  for (let i = 0; i < 65; i++) {
    const id = `settled-${i}`;
    db.thread(id);
    db.run(id, 1, "completed", now - 10 * 60_000 + i * 1000, now - 5 * 60_000 + i * 1000);
    db.settle(id, now - 4 * 60_000 + i * 1000);
  }
  assert.deepEqual(ids(db.rows()), [["t3:keep", "ready"]]);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:keep", "ready"]]);
});

test("T3's older settled flags and mixed ISO-8601 timestamp precisions match across SQL and JS", (t) => {
  const row = { threadId: "a", runId: "r", status: "completed", requestedAt: iso(1000), completedAt: iso(2000), pendingRequests: 1 };
  assert.equal(isSettled({ ...row, settledOverride: 1, settledAt: null }), true);
  assert.equal(isSettled({ ...row, settledOverride: true, settledAt: null }), true);
  assert.equal(isSettled({ ...row, settledOverride: false, settledAt: null }), false);
  assert.equal(isSettled({ ...row, settledOverride: "settled", settledAt: iso(3000) }), true);
  assert.equal(isSettled({ ...row, settledOverride: "active", settledAt: null }), false);
  assert.equal(isSettled({ ...row, settledOverride: null }), false);
  assert.equal(isSettled(row), false, "schemas without the field");
  assert.equal(isSettled({ ...row, settledOverride: "settled", settledAt: iso(500) }), false, "a run requested after settling is new work");

  // Exercise SETTLED_SQL directly through SQLite for boolean true/false, missing field, and mixed ISO precisions.
  const db = t3Db(t);
  const now = Date.now();
  const baseSec = Math.floor((now - 60_000) / 1000) * 1000;
  const noMs = new Date(baseSec).toISOString().replace(".000Z", "Z");
  const plus500ms = new Date(baseSec + 500).toISOString();

  db.thread("legacy-true", { settledOverride: true });
  db.run("legacy-true", 1, "completed", baseSec - 1000, baseSec);
  db.thread("legacy-false", { settledOverride: false });
  db.run("legacy-false", 1, "completed", baseSec - 1000, baseSec);
  db.thread("no-field", {});
  db.run("no-field", 1, "completed", baseSec - 1000, baseSec);
  // New run 500ms after settledAt where settledAt omits fractional seconds: must count as unsettled.
  db.thread("wake-mixed-ts", { settledOverride: "settled", settledAt: noMs });
  db.sql(`insert into orchestration_v2_projection_runs values ('wake-mixed-ts', 'wake-mixed-ts-1', 1, 'claude', null, 'running', '${plus500ms}', null);`);
  // Old run 500ms before settledAt where requested_at omits fractional seconds: must stay settled.
  db.thread("old-mixed-ts", { settledOverride: "settled", settledAt: plus500ms });
  db.sql(`insert into orchestration_v2_projection_runs values ('old-mixed-ts', 'old-mixed-ts-1', 1, 'claude', null, 'completed', '${noMs}', '${plus500ms}');`);

  assert.deepEqual(
    ids(db.rows()).sort((a, b) => a[0].localeCompare(b[0])),
    [["t3:legacy-false", "ready"], ["t3:no-field", "ready"], ["t3:wake-mixed-ts", "working"]],
  );
  assert.equal(isSettled({ settledOverride: "settled", settledAt: noMs, requestedAt: plus500ms }), false);
  assert.equal(isSettled({ settledOverride: "settled", settledAt: plus500ms, requestedAt: noMs }), true);
});

test("settled subagents hold nothing open, and a settled parent isn't brought back by its children", (t) => {
  const db = t3Db(t);
  const now = Date.now();
  const old = now - 3 * 3600_000;
  const child = (parent) => ({ lineage: { parentThreadId: parent, relationshipToParent: "subagent" } });
  // Parent p finished long ago; its child c has a stale request and was settled with it.
  db.thread("p");
  db.run("p", 1, "completed", old - 60_000, old);
  db.thread("c", child("p"));
  db.run("c", 1, "running", now - 60_000);
  db.request("c", "pending");
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:p", "waiting"]], "A subagent needs your input");
  db.settle("c", now - 1000);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), []);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings: { ...settings, showSubagents: true }, now })), []);

  // A settled parent stays settled while a delegated child of its own keeps running.
  db.thread("q");
  db.run("q", 1, "completed", now - 120_000, now - 60_000);
  db.thread("d", child("q"));
  db.run("d", 1, "running", now - 30_000);
  db.settle("q", now - 50_000);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), []);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings: { ...settings, showSubagents: true }, now })), [["t3:d", "working"]],
    "the running child is still shown when subagents are");
});

test("un-settling brings back the usual rules: unread is ready, a pending request needs you", (t) => {
  const db = t3Db(t);
  const now = Date.now();
  db.thread("a");
  db.run("a", 1, "completed", now - 120_000, now - 60_000);
  db.settle("a", now - 30_000);
  assert.deepEqual(mergeSessions({ t3: db.rows(), settings, now }), []);

  db.unsettle("a", now - 10_000);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:a", "ready"]], "T3 still has it unread");
  assert.deepEqual(mergeSessions({ t3: db.rows(), reviewed: { "a-run-1": now }, settings, now }), [], "dismissed in PokéPets stays dismissed");

  db.visit("a", now - 5000, now - 60_000, { opened: true });
  assert.deepEqual(mergeSessions({ t3: db.rows(), settings, now }), [], "read in T3");

  db.request("a", "pending");
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:a", "waiting"]]);
});

test("a new turn after settling is new work: working, then ready until you look", (t) => {
  const db = t3Db(t);
  const now = Date.now();
  db.thread("a");
  db.run("a", 1, "completed", now - 600_000, now - 500_000);
  db.visit("a", now - 499_000, now - 500_000, { opened: true });
  db.settle("a", now - 400_000);
  assert.deepEqual(db.rows(), []);

  // A run starts before the projection's settled state is cleared: it still counts.
  db.run("a", 2, "running", now - 60_000);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:a", "working"]]);
  // Even if an automatic wake completes or fails without clearing settledOverride first, it still shows.
  db.sql(`update orchestration_v2_projection_runs set status = 'completed', completed_at = '${iso(now - 20_000)}' where run_id = 'a-run-2';`);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:a", "ready"]]);
  db.sql(`update orchestration_v2_projection_runs set status = 'running', completed_at = null where run_id = 'a-run-2';`);
  // T3 then resets the override with `thread.unsettled`.
  db.unsettle("a", now - 60_000, null);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now })), [["t3:a", "working"]]);

  db.sql(`update orchestration_v2_projection_runs set status = 'completed', completed_at = '${iso(now - 10_000)}' where run_id = 'a-run-2';`);
  assert.deepEqual(ids(mergeSessions({ t3: db.rows(), settings, now, reviewed: { "a-run-1": now } })), [["t3:a", "ready"]],
    "dismissing the old run doesn't hide the new one");

  // Settled again: gone, without needing a visit.
  db.settle("a", now - 1000);
  assert.deepEqual(mergeSessions({ t3: db.rows(), settings, now }), []);
});

test("T3Source polling transitions on settle/unsettle and leaves snoozed threads unchanged", { timeout: 5000 }, async (t) => {
  const db = t3Db(t);
  const now = Date.now();
  db.thread("snoozed", { settledOverride: null, settledAt: null, snoozedUntil: iso(now + 3600_000) });
  db.run("snoozed", 1, "completed", now - 120_000, now - 60_000);
  db.thread("live");
  db.run("live", 1, "waiting", now - 30_000);

  const source = new T3Source({ db: db.db, envFile: path.join(db.dir, "missing-env"), recentMinutes: 60 });
  t.after(() => source.stop());
  const poll = async () => {
    const changed = once(source, "change", { signal: AbortSignal.timeout(2000) });
    source.poll();
    return (await changed)[0];
  };

  assert.deepEqual(ids(await poll()), [["t3:live", "waiting"], ["t3:snoozed", "ready"]], "snoozed thread behavior is unchanged");
  db.settle("live", now - 10_000);
  assert.deepEqual(ids(await poll()), [["t3:snoozed", "ready"]], "settling emits change and removes the thread");
  db.unsettle("live", now - 5_000);
  assert.deepEqual(ids(await poll()), [["t3:live", "waiting"], ["t3:snoozed", "ready"]], "un-settling emits change and restores it");
});

// ---------------------------------------------------------------------------------------------
// T3's current read marks

test("read state comes from the projection's lastVisitedAt and thread.visit-recorded events", (t) => {
  const db = t3Db(t);
  const done = Date.now() - 60_000;
  db.thread("a");
  db.thread("b");
  db.run("a", 1, "completed", done - 5000, done);
  db.run("b", 1, "completed", done - 5000, done);
  let r = db.byId();
  assert.deepEqual([r.get("t3:a").seen, r.get("t3:a").visitedAt, r.get("t3:a").openInT3], [false, null, false]);

  // Opened 40s after the finish; T3 clamps the read mark to the thread's last activity.
  db.visit("a", done + 40_000, done + 20, { opened: true });
  r = db.byId();
  assert.equal(r.get("t3:a").seen, true);
  assert.equal(r.get("t3:a").visitedAt, done + 40_000, "the event time says when the visit happened");
  assert.equal(r.get("t3:a").openInT3, true);

  // T3's automatic visit (no `opens`) on another thread moves which one is open.
  db.visit("b", done + 45_000, done);
  r = db.byId();
  assert.equal(r.get("t3:a").openInT3, false);
  assert.equal(r.get("t3:b").openInT3, true);

  // Mark unread: T3 puts the read mark just before the finish. Which thread is open doesn't move.
  db.payload("a", { lastVisitedAt: iso(done - 1) });
  db.event("a", "thread.marked-unread", done + 50_000, { lastVisitedAt: iso(done - 1) });
  r = db.byId();
  assert.equal(r.get("t3:a").seen, false);
  assert.equal(r.get("t3:a").visitedAt, done + 50_000);
  assert.equal(r.get("t3:b").openInT3, true);
});

test("the projection's read mark (including explicit null) wins over an older visit event", (t) => {
  const db = t3Db(t);
  const done = Date.now() - 60_000;
  db.thread("a", { lastVisitedAt: iso(done - 1) });
  db.run("a", 1, "completed", done - 5000, done);
  db.event("a", "thread.visited", done + 1000, { lastVisitedAt: iso(done) });
  assert.equal(db.byId().get("t3:a").seen, false);

  db.thread("b", { lastVisitedAt: null });
  db.run("b", 1, "completed", done - 5000, done);
  db.event("b", "thread.visit-recorded", done + 1000, { lastVisitedAt: iso(done) });
  assert.equal(db.byId().get("t3:b").seen, false, "explicit null in projection is unread, not a fallback to stale events");

  db.thread("legacy", {});
  db.run("legacy", 1, "completed", done - 5000, done);
  db.event("legacy", "thread.visited", done + 1000, { lastVisitedAt: iso(done) });
  assert.equal(db.byId().get("t3:legacy").seen, true, "older projections without lastVisitedAt still fall back to events");
});

// ---------------------------------------------------------------------------------------------
// Read guard

function guarded(start = 1_000_000) {
  let now = start;
  const front = new FrontApp({ now: () => now });
  const guard = new T3ReadGuard({ frontApp: front });
  const frontmost = (app, from, to = from) => { for (let at = from; at <= to; at += 1000) front.record(app, at); };
  const set = (ms) => (now = ms);
  const ready = (fields = {}) => ({ id: "t3:a", source: "t3", status: "ready", seen: true, reviewKey: "run-1", finishedAt: start, visitedAt: start + 150, openInT3: true, settled: false, ...fields });
  return { front, guard, frontmost, set, ready };
}

test("read guard: settled threads aren't tracked or sampled for, and are judged afresh once un-settled", () => {
  const { guard, frontmost, set, ready } = guarded();
  const t0 = 1_000_000;
  frontmost(TERMINAL, t0 - 3000, t0 + 2000);
  set(t0 + 2000);
  assert.equal(guard.apply([ready()])[0].seen, false, "an automatic visit nobody saw is held");
  assert.equal(guard.pending.size, 1);
  assert.equal(guard.needsFrontApp([]), true);

  // Settled: left alone and forgotten.
  const settled = ready({ settled: true });
  assert.deepEqual(guard.apply([settled]), [settled]);
  assert.equal(guard.pending.size, 0);
  assert.equal(guard.needsFrontApp([{ status: "working", settled: true }, { status: "waiting", settled: true }]), false);
  assert.equal(guard.needsFrontApp([{ status: "working", settled: false }]), true);

  // Un-settled while T3 still has the background visit and samples remain: still held.
  assert.equal(guard.apply([ready()])[0].seen, false);
  // Un-settled long after, with no samples left near the visit: T3's mark is believed.
  const later = guarded();
  later.set(t0 + 600_000);
  later.frontmost(TERMINAL, t0 + 598_000, t0 + 600_000);
  assert.equal(later.guard.apply([later.ready()])[0].seen, true);
});

test("end to end: a run finishing in a background T3 stays Ready until you look, with visit-recorded", (t) => {
  const db = t3Db(t);
  let now = Date.now();
  const front = new FrontApp({ now: () => now });
  const guard = new T3ReadGuard({ frontApp: front });
  const cards = () => mergeSessions({ t3: guard.apply(db.rows()), settings, now });
  const sample = (app) => { now += 1000; front.record(app); };
  const t0 = now;
  db.thread("a");
  db.thread("b");
  db.run("a", 1, "running", t0 - 60_000);
  for (let i = 0; i < 3; i++) sample(TERMINAL);
  assert.deepEqual(ids(cards()), [["t3:a", "working"]]);

  // Finishes while you're in the terminal; an automatic visit lands 120ms later.
  const done = now;
  db.sql(`update orchestration_v2_projection_runs set status = 'completed', completed_at = '${iso(done)}';`);
  db.visit("a", done + 120, done);
  sample(TERMINAL);
  sample(TERMINAL);
  assert.equal(db.rows()[0].seen, true, "T3 says read");
  assert.deepEqual(ids(cards()), [["t3:a", "ready"]], "but nobody saw it");

  // Settling it in T3 clears it without a visit, and nothing is held for it any more.
  db.settle("a", now);
  assert.deepEqual(cards(), []);
  assert.equal(guard.needsFrontApp(db.rows()), false);
  assert.equal(guard.pending.size, 0);

  // Opening it in T3 after un-settling it is a real visit.
  db.unsettle("a", now + 500);
  sample(T3_BUNDLE_ID);
  db.visit("a", now, done, { opened: true });
  assert.deepEqual(cards(), []);
});

// ---------------------------------------------------------------------------------------------
// Notifications

test("a Needs your input notification is taken back once the thread is settled or answered", () => {
  const notices = new WaitingNotices();
  const shown = () => {
    const n = new EventEmitter();
    n.closed = 0;
    n.close = () => {
      n.closed += 1;
      n.emit("close");
    };
    return n;
  };
  const a = shown();
  const b = shown();
  notices.add("t3:a", a);
  notices.add("t3:b", b);
  notices.add("t3:c", null); // headless: nothing shown, nothing kept
  assert.deepEqual(notices.sync([{ id: "t3:a", status: "waiting" }, { id: "t3:b", status: "waiting" }]), []);

  // a settled (no card), b answered (working again).
  assert.deepEqual(notices.sync([{ id: "t3:b", status: "working" }]), ["t3:a", "t3:b"]);
  assert.deepEqual([a.closed, b.closed], [1, 1]);
  assert.deepEqual(notices.sync([]), [], "closed once");

  // A clicked notification is forgotten, not closed again; a newer one replaces the old even if
  // old.close() synchronously fires "close".
  const c1 = shown();
  const c2 = shown();
  notices.add("t3:c", c1);
  notices.add("t3:c", c2);
  notices.add("t3:c", c2); // idempotent re-add
  assert.equal(c1.closed, 1);
  assert.equal(notices.shown.get("t3:c"), c2);
  notices.forget("t3:c", c2);
  notices.sync([]);
  assert.equal(c2.closed, 0);

  // User dismissing the notification banner ("close" event) forgets it without calling close() later.
  const dismissed = shown();
  notices.add("t3:e", dismissed);
  dismissed.emit("close");
  assert.deepEqual(notices.sync([]), []);
  assert.equal(dismissed.closed, 0);

  // close() throwing (already dismissed) doesn't break the poll.
  notices.add("t3:d", { close() { throw new Error("gone"); } });
  assert.deepEqual(notices.sync([]), ["t3:d"]);
});
