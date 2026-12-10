"use strict";
// Bonus XP for finished runs and daily streaks, plus the small history the Trainer card shows
// (runs per day, how fast you answered agents that needed you). Pure functions over the game
// save, so a bonus and the XP it grants are saved together.
//
// - Finished run: 0.5% of the current level, up to 20 a day.
// - Streak: the first finished run of each day gives 1% of a level per day in a row, capped at
//   7%. A day without a finished run starts it over.
// Both are shares of the current level, so they matter as much at Lv 60 as at Lv 10. Tokens
// stay the main source of XP and are the only thing that brings encounters.

const { grantLevelFraction } = require("./game");

const RUN_FRACTION = 0.005;
const RUNS_PER_DAY = 20;
const STREAK_STEP = 0.01;
const STREAK_CAP = 7;
// One session flapping between ready and working (a read mark, a settle) counts once a minute.
const RUN_COOLDOWN_MS = 60_000;
const MAX_REPLY_MS = 2 * 3600_000; // longer waits are you being away, not slow
const HISTORY_DAYS = 45; // same as the usage tracker's daily totals

function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dayBefore(day) {
  const [y, m, d] = day.split("-").map(Number);
  return localDay(new Date(y, m - 1, d - 1, 12).getTime());
}

function ensure(state) {
  state.bonus ??= {};
  const b = state.bonus;
  b.day ??= null;
  b.runs ??= 0;
  b.streak ??= 0;
  b.streakDay ??= null;
  b.lastRunAt ??= {};
  state.stats ??= {};
  state.stats.runsByDay ??= {};
  state.stats.replies ??= {};
  return b;
}

function prune(state, now) {
  const b = state.bonus;
  for (const [id, at] of Object.entries(b.lastRunAt)) if (now - at > RUN_COOLDOWN_MS) delete b.lastRunAt[id];
  for (const key of ["runsByDay", "replies"]) {
    const days = Object.keys(state.stats[key]).sort();
    for (const day of days.slice(0, Math.max(0, days.length - HISTORY_DAYS))) delete state.stats[key][day];
  }
}

/**
 * A run finished (its card turned green). Returns UI events: a "bonus-xp" event when XP was
 * granted, followed by any level-up, evolution and star events it caused.
 */
function recordRun(state, { sessionId, now = Date.now(), pokedex }) {
  const b = ensure(state);
  if (sessionId && now - (b.lastRunAt[sessionId] ?? -Infinity) < RUN_COOLDOWN_MS) return [];
  if (sessionId) b.lastRunAt[sessionId] = now;
  const day = localDay(now);
  if (b.day !== day) {
    b.day = day;
    b.runs = 0;
  }
  state.stats.runsByDay[day] = (state.stats.runsByDay[day] ?? 0) + 1;

  let streakGain = 0;
  if (b.streakDay !== day) {
    b.streak = b.streakDay === dayBefore(day) ? b.streak + 1 : 1;
    b.streakDay = day;
    streakGain = Math.min(b.streak, STREAK_CAP) * STREAK_STEP;
  }
  let runGain = 0;
  if (b.runs < RUNS_PER_DAY) {
    b.runs++;
    runGain = RUN_FRACTION;
  }
  prune(state, now);

  const fraction = streakGain + runGain;
  const pet = state.pets.find((p) => p.uid === state.equippedUid);
  const xpBefore = pet?.xp;
  const events = grantLevelFraction(state, fraction, { pokedex });
  if (pet && pet.xp > xpBefore) {
    events.unshift({ type: "bonus-xp", percent: Math.round(fraction * 1000) / 10, runs: b.runs, streak: b.streak, streakBonus: streakGain > 0 });
  }
  return events;
}

/** You answered an agent that needed you after `ms`. */
function recordReply(state, ms, { now = Date.now() } = {}) {
  if (!(ms > 0) || ms > MAX_REPLY_MS) return false;
  ensure(state);
  const day = localDay(now);
  const r = (state.stats.replies[day] ??= [0, 0]);
  r[0] += 1;
  r[1] += Math.round(ms);
  prune(state, now);
  return true;
}

/** What the panel shows: the live streak, today's runs and what they earned, and history. */
function bonusView(state, { now = Date.now() } = {}) {
  const b = state.bonus ?? {};
  const today = localDay(now);
  const alive = b.streakDay === today || b.streakDay === dayBefore(today);
  const streak = alive ? b.streak ?? 0 : 0;
  const streakToday = b.streakDay === today;
  const runsToday = b.day === today ? b.runs ?? 0 : 0;
  const streakPercent = streakToday ? Math.min(streak, STREAK_CAP) * STREAK_STEP * 100 : 0;
  return {
    today,
    streak,
    streakToday,
    streakDays: streakDays(b, today),
    nextStreakPercent: Math.min((streakToday ? streak : streak + 1), STREAK_CAP) * STREAK_STEP * 100,
    runsToday,
    runsPerDay: RUNS_PER_DAY,
    runPercent: RUN_FRACTION * 100,
    earnedPercent: Math.round((streakPercent + runsToday * RUN_FRACTION * 100) * 10) / 10,
    streakPercent,
    runsByDay: { ...(state.stats?.runsByDay ?? {}) },
    replies: { ...(state.stats?.replies ?? {}) },
  };
}

/** The last 7 days, oldest first, each marked if it was part of the live streak. */
function streakDays(b, today) {
  const days = [today];
  while (days.length < 7) days.unshift(dayBefore(days[0]));
  const alive = b.streakDay === today || b.streakDay === dayBefore(today);
  const lit = new Set();
  if (alive) {
    let d = b.streakDay;
    for (let i = 0; i < Math.min(b.streak ?? 0, 7); i++) {
      lit.add(d);
      d = dayBefore(d);
    }
  }
  return days.map((day) => ({ day, on: lit.has(day) }));
}

/**
 * Watches session statuses between refreshes: a card turning green is a finished run, and the
 * time from "needs you" to anything else is a reply. Only transitions seen after the first
 * update count, so cards that were already ready or waiting at launch don't. Subagent cards
 * don't count; their parent's run does.
 */
class ActivityTracker {
  #primed = false;
  #waitingSince = new Map(); // session id → when it started waiting

  /** @returns {{ events: object[], changed: boolean }} */
  update(state, sessions, prevStatuses, { now = Date.now(), pokedex }) {
    const events = [];
    let changed = false;
    for (const s of sessions) {
      if (s.subagent) continue;
      if (s.status === "waiting") {
        // Timed from the refresh where it started waiting, never from one where it already was.
        if (this.#primed && prevStatuses.get(s.id) !== "waiting" && !this.#waitingSince.has(s.id)) this.#waitingSince.set(s.id, now);
        continue;
      }
      const since = this.#waitingSince.get(s.id);
      if (since != null) {
        this.#waitingSince.delete(s.id);
        changed = recordReply(state, now - since, { now }) || changed;
      }
      const prev = prevStatuses.get(s.id);
      if (s.status === "ready" && prev && prev !== "ready") {
        events.push(...recordRun(state, { sessionId: s.id, now, pokedex }));
        changed = true;
      }
    }
    for (const id of this.#waitingSince.keys()) if (!sessions.some((s) => s.id === id)) this.#waitingSince.delete(id);
    this.#primed = true;
    return { events, changed };
  }
}

module.exports = { ActivityTracker, recordRun, recordReply, bonusView, localDay, dayBefore, RUN_FRACTION, RUNS_PER_DAY, STREAK_STEP, STREAK_CAP, RUN_COOLDOWN_MS, MAX_REPLY_MS };
