"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { SETTINGS_VERSION, normalizeNotifications, migrateSettings, alertsFor, petSpaces, menuBarTitle, patchProgressNumber } = require("../src/main/settings");

test("notifications on before v4 keeps every alert, off stays off", () => {
  const on = { settingsVersion: 3, notifications: true, dragStyle: "held" };
  assert.equal(migrateSettings(on), true);
  assert.deepEqual(on, { settingsVersion: SETTINGS_VERSION, notifications: "all", dragStyle: "held" });

  const off = { settingsVersion: 3, notifications: false };
  migrateSettings(off);
  assert.equal(off.notifications, "off");
});

test("older settings get every earlier migration", () => {
  const v1 = { notifications: true, showSubagents: true, dragStyle: "held" };
  migrateSettings(v1);
  assert.deepEqual(v1, { notifications: "all", showSubagents: false, dragStyle: "walk", settingsVersion: SETTINGS_VERSION });
});

test("the old default leveling rate moves to the faster one once; a rate you chose stays", () => {
  const old = { settingsVersion: 4, tokensPerXp: 25_000 };
  migrateSettings(old);
  assert.equal(old.tokensPerXp, 5_000);
  old.tokensPerXp = 25_000; // set back by hand after the update
  assert.equal(migrateSettings(old), false);
  assert.equal(old.tokensPerXp, 25_000);

  const chosen = { settingsVersion: 4, tokensPerXp: 40_000 };
  migrateSettings(chosen);
  assert.equal(chosen.tokensPerXp, 40_000);
});

test("current settings are left alone", () => {
  const cur = { settingsVersion: SETTINGS_VERSION, notifications: "needs-you", dragStyle: "held" };
  assert.equal(migrateSettings(cur), false);
  assert.deepEqual(cur, { settingsVersion: SETTINGS_VERSION, notifications: "needs-you", dragStyle: "held" });
});

test("unknown notification values from the panel fall back to off", () => {
  assert.equal(normalizeNotifications("needs-you"), "needs-you");
  assert.equal(normalizeNotifications("loud"), "off");
  assert.equal(normalizeNotifications(undefined), "off");
});

test("each notifications mode allows the right alerts", () => {
  assert.deepEqual(alertsFor("off"), { needsYou: false, game: false });
  assert.deepEqual(alertsFor("needs-you"), { needsYou: true, game: false });
  assert.deepEqual(alertsFor("all"), { needsYou: true, game: true });
  assert.deepEqual(alertsFor(false), { needsYou: false, game: false }, "a boolean written by an older build");
});

test("hiding the pet over full-screen apps doesn't bring back a Dock icon", () => {
  assert.deepEqual(petSpaces(true), { visibleOnFullScreen: true });
  assert.deepEqual(petSpaces(undefined), { visibleOnFullScreen: true });
  assert.deepEqual(petSpaces(false), { visibleOnFullScreen: false, skipTransformProcessType: true });
});

test("menu bar counts can be turned off and back on", () => {
  const counts = { waiting: 2, working: 3, ready: 1 };
  assert.equal(menuBarTitle(counts, true), "2! 3");
  assert.equal(menuBarTitle(counts, false), "");
  assert.equal(menuBarTitle({ waiting: 0, working: 1 }, undefined), "1");
});

test("progress number patches clamp edits, keep saved values on invalid input, and ignore unrelated patches", () => {
  assert.equal(patchProgressNumber({ encounterEvery: 50_000_000 }, "encounterEvery", 100_000_000), 50_000_000);
  assert.equal(patchProgressNumber({ encounterEvery: 500_000 }, "encounterEvery", 100_000_000), 1_000_000);
  assert.equal(patchProgressNumber({ encounterEvery: 9e15 }, "encounterEvery", 100_000_000), 1e15);
  assert.equal(patchProgressNumber({ tokensPerXp: 50 }, "tokensPerXp", 25_000), 100);
  assert.equal(patchProgressNumber({ tokensPerXp: 5e12 }, "tokensPerXp", 25_000), 1e12);

  // Invalid edits keep the user's customized saved value instead of resetting to default.
  for (const bad of [NaN, Infinity, -Infinity, 0, -100, null, undefined, "", "   ", true]) {
    assert.equal(patchProgressNumber({ encounterEvery: bad }, "encounterEvery", 42_000_000), 42_000_000);
    assert.equal(patchProgressNumber({ tokensPerXp: bad }, "tokensPerXp", 75_000), 75_000);
  }

  // Unrelated patches leave legacy saved values untouched, even outside the new bounds.
  assert.equal(patchProgressNumber({ petVisible: false }, "encounterEvery", 2e15), 2e15);
  assert.equal(patchProgressNumber({ petVisible: false }, "tokensPerXp", 50), 50);
});
