"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const game = require("../src/main/game");
const bonus = require("../src/main/bonus");
const POKEDEX = require("../data/pokedex.json");

const settings = { tokensPerXp: 25_000, encounterEvery: 100_000_000 };
const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();

function starterAt(level) {
  const s = game.initialState();
  game.chooseStarter(s, 4, { settings, rng: () => 0.5 });
  game.equipped(s).xp = game.xpForLevel(level);
  return s;
}
const span = (lv) => game.xpForLevel(lv + 1) - game.xpForLevel(lv);
const run = (s, now, sessionId = `s${now}`) => bonus.recordRun(s, { sessionId, now, pokedex: POKEDEX });

test("first run of the day gives the streak bonus plus the run bonus", () => {
  const s = starterAt(10);
  const events = run(s, at(2026, 12, 10));
  const xp = game.equipped(s).xp - game.xpForLevel(10);
  assert.ok(Math.abs(xp - 0.015 * span(10)) < 1e-9);
  assert.deepEqual(events[0], { type: "bonus-xp", percent: 1.5, runs: 1, streak: 1, streakBonus: true });
  const second = run(s, at(2026, 12, 10, 13));
  assert.deepEqual(second[0], { type: "bonus-xp", percent: 0.5, runs: 2, streak: 1, streakBonus: false });
});

test("runs stop paying after 20 a day but still count toward history", () => {
  const s = starterAt(30);
  for (let i = 0; i < 25; i++) run(s, at(2026, 12, 10, 9) + i * 120_000);
  const v = bonus.bonusView(s, { now: at(2026, 12, 10, 18) });
  assert.equal(v.runsToday, 20);
  assert.equal(v.runsByDay["2026-12-10"], 25);
  assert.equal(v.earnedPercent, 1 + 20 * 0.5);
  assert.deepEqual(run(s, at(2026, 12, 10, 19)), []);
});

test("the same session flapping within a minute counts once", () => {
  const s = starterAt(10);
  run(s, at(2026, 12, 10), "t3:a");
  assert.deepEqual(run(s, at(2026, 12, 10) + 30_000, "t3:a"), []);
  assert.equal(run(s, at(2026, 12, 10) + 61_000, "t3:a")[0].runs, 2);
});

test("streak grows on consecutive days, caps at 7% and resets after a missed day", () => {
  const s = starterAt(20);
  for (let d = 1; d <= 9; d++) {
    const e = run(s, at(2026, 12, d));
    assert.equal(e[0].streak, d);
    assert.equal(e[0].percent, Math.round((Math.min(d, 7) + 0.5) * 10) / 10);
  }
  assert.equal(bonus.bonusView(s, { now: at(2026, 12, 10) }).streak, 9, "still alive the next day");
  assert.equal(bonus.bonusView(s, { now: at(2026, 12, 11) }).streak, 0, "gone after a missed day");
  assert.equal(run(s, at(2026, 12, 11))[0].streak, 1);
});

test("streak crosses month and year boundaries", () => {
  const s = starterAt(20);
  run(s, at(2026, 12, 31));
  assert.equal(run(s, at(2027, 1, 1))[0].streak, 2);
});

test("bonus XP can level up and evolve the pet", () => {
  const s = starterAt(15);
  game.equipped(s).xp = game.xpForLevel(16) - 1;
  const events = run(s, at(2026, 12, 10));
  assert.deepEqual(events.map((e) => e.type).slice(0, 3), ["bonus-xp", "level-up", "evolved"]);
  assert.equal(game.equipped(s).speciesId, 5);
});

test("bonus never touches tokens or encounters, and Lv 100 earns nothing", () => {
  const s = starterAt(100);
  const before = { lifetime: s.lifetimeTokens, next: s.nextEncounterAt, xp: game.equipped(s).xp };
  assert.deepEqual(run(s, at(2026, 12, 10)), []);
  assert.deepEqual({ lifetime: s.lifetimeTokens, next: s.nextEncounterAt, xp: game.equipped(s).xp }, before);
  assert.equal(bonus.bonusView(s, { now: at(2026, 12, 10) }).streak, 1, "streak still counts");
});

test("reply times are recorded per day and long waits are ignored", () => {
  const s = starterAt(10);
  assert.equal(bonus.recordReply(s, 90_000, { now: at(2026, 12, 10) }), true);
  assert.equal(bonus.recordReply(s, 30_000, { now: at(2026, 12, 10) }), true);
  assert.equal(bonus.recordReply(s, 3 * 3600_000, { now: at(2026, 12, 10) }), false);
  assert.deepEqual(bonus.bonusView(s, { now: at(2026, 12, 10) }).replies, { "2026-12-10": [2, 120_000] });
});

test("streak days mark the live streak in the last week", () => {
  const s = starterAt(10);
  for (const d of [3, 5, 6, 7, 8, 9]) run(s, at(2026, 12, d));
  const days = bonus.bonusView(s, { now: at(2026, 12, 9) }).streakDays;
  assert.deepEqual(days.map((x) => x.day), ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]);
  assert.deepEqual(days.map((x) => x.on), [false, false, true, true, true, true, true]);
});

test("history keeps the last 45 days", () => {
  const s = starterAt(10);
  for (let d = 0; d < 50; d++) run(s, at(2026, 10, 1) + d * 86_400_000);
  assert.equal(Object.keys(s.stats.runsByDay).length, 45);
});

test("an old save without bonus fields works", () => {
  const s = starterAt(10);
  delete s.bonus;
  delete s.stats;
  const v = bonus.bonusView(s, { now: at(2026, 12, 10) });
  assert.equal(v.streak, 0);
  assert.equal(v.runsToday, 0);
  assert.equal(run(s, at(2026, 12, 10))[0].runs, 1);
});

// ---------- ActivityTracker: what counts as a finished run and a reply ----------

function tick(tracker, s, list, prev, now) {
  const res = tracker.update(s, list, prev, { now, pokedex: POKEDEX });
  return { ...res, next: new Map(list.map((x) => [x.id, x.status])) };
}

test("a card going working → ready is a run; one already ready at launch isn't", () => {
  const s = starterAt(10);
  const t = new bonus.ActivityTracker();
  const t0 = at(2026, 12, 10, 9);
  let r = tick(t, s, [{ id: "a", status: "ready" }, { id: "b", status: "working" }], new Map(), t0);
  assert.equal(r.events.length, 0, "first update only primes");
  r = tick(t, s, [{ id: "a", status: "ready" }, { id: "b", status: "ready" }], r.next, t0 + 2000);
  assert.deepEqual(r.events.map((e) => e.type), ["bonus-xp"]);
  assert.equal(r.changed, true);
  r = tick(t, s, [{ id: "a", status: "ready" }, { id: "b", status: "ready" }], r.next, t0 + 4000);
  assert.equal(r.changed, false, "staying ready isn't another run");
});

test("subagent cards and failed runs don't count", () => {
  const s = starterAt(10);
  const t = new bonus.ActivityTracker();
  const t0 = at(2026, 12, 10, 9);
  let r = tick(t, s, [{ id: "w", status: "working", subagent: true }, { id: "x", status: "working" }], new Map(), t0);
  r = tick(t, s, [{ id: "w", status: "ready", subagent: true }, { id: "x", status: "error" }], r.next, t0 + 2000);
  assert.equal(r.changed, false);
  assert.equal(bonus.bonusView(s, { now: t0 }).runsToday, 0);
});

test("needs you → working records a reply; waiting at launch or vanishing doesn't", () => {
  const s = starterAt(10);
  const t = new bonus.ActivityTracker();
  const t0 = at(2026, 12, 10, 9);
  let r = tick(t, s, [{ id: "old", status: "waiting" }, { id: "a", status: "working" }, { id: "gone", status: "working" }], new Map(), t0);
  r = tick(t, s, [{ id: "old", status: "waiting" }, { id: "a", status: "waiting" }, { id: "gone", status: "waiting" }], r.next, t0 + 1000);
  r = tick(t, s, [{ id: "old", status: "working" }, { id: "a", status: "working" }], r.next, t0 + 46_000);
  assert.equal(r.changed, true);
  assert.deepEqual(bonus.bonusView(s, { now: t0 }).replies, { "2026-12-10": [1, 45_000] });
  // "gone" left without an answer; coming back later as working isn't a reply.
  r = tick(t, s, [{ id: "gone", status: "working" }], r.next, t0 + 90_000);
  assert.deepEqual(bonus.bonusView(s, { now: t0 }).replies, { "2026-12-10": [1, 45_000] });
});

test("needs you → ready is both a reply and a run", () => {
  const s = starterAt(10);
  const t = new bonus.ActivityTracker();
  const t0 = at(2026, 12, 10, 9);
  let r = tick(t, s, [{ id: "a", status: "working" }], new Map(), t0);
  r = tick(t, s, [{ id: "a", status: "waiting" }], r.next, t0 + 1000);
  r = tick(t, s, [{ id: "a", status: "ready" }], r.next, t0 + 31_000);
  assert.deepEqual(r.events.map((e) => e.type), ["bonus-xp"]);
  assert.deepEqual(bonus.bonusView(s, { now: t0 }).replies, { "2026-12-10": [1, 30_000] });
});
