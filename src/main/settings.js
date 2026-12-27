"use strict";
// Pure helpers for settings.json: value normalization and version migrations, kept out of
// main.js so they can be tested without Electron.

const SETTINGS_VERSION = 5;
const NOTIFY_MODES = ["off", "needs-you", "all"];

/** "off" | "needs-you" | "all". Before v4 this was a boolean covering every alert. */
function normalizeNotifications(v) {
  if (v === true) return "all";
  if (NOTIFY_MODES.includes(v)) return v;
  return "off";
}

/** Upgrades saved settings in place to SETTINGS_VERSION. Returns true if anything changed. */
function migrateSettings(data) {
  const from = data.settingsVersion ?? 1;
  if (from >= SETTINGS_VERSION) return false;
  // v2: subagent threads are hidden by default, matching ChatGPT pets.
  if (from < 2) data.showSubagents = false;
  // v3: walking while dragged is the default again.
  if (from < 3) data.dragStyle = "walk";
  // v4: notifications split into "needs you" and "all"; on meant every alert.
  if (from < 4) data.notifications = normalizeNotifications(data.notifications);
  // v5: leveling is five times faster, so evolving a catch takes about as long as meeting the next
  // one. A rate you picked yourself stays; levels already earned aren't touched.
  if (from < 5 && data.tokensPerXp === 25_000) data.tokensPerXp = 5_000;
  data.settingsVersion = SETTINGS_VERSION;
  return true;
}

/** Which macOS alerts a notifications mode allows. */
function alertsFor(mode) {
  const m = normalizeNotifications(mode);
  return { needsYou: m !== "off", game: m === "all" };
}

// Without skipTransformProcessType, Electron turns the app into a foreground app (with a Dock
// icon) when a window stops showing over full-screen apps. PokePets has no Dock icon.
function petSpaces(showOverFullScreen) {
  return showOverFullScreen === false ? { visibleOnFullScreen: false, skipTransformProcessType: true } : { visibleOnFullScreen: true };
}

/** The text beside the menu-bar icon: "2! 3" is 2 waiting and 3 working. */
function menuBarTitle(counts, show) {
  if (show === false) return "";
  const parts = [];
  if (counts.waiting) parts.push(`${counts.waiting}!`);
  if (counts.working) parts.push(String(counts.working));
  return parts.join(" ");
}

const PROGRESS_BOUNDS = {
  encounterEvery: [1_000_000, 1e15],
  tokensPerXp: [100, 1e12],
};

/** Clamps a patched progress number; keeps the saved value when the patch omits it or is invalid. */
function patchProgressNumber(patch, key, saved) {
  if (!patch || !Object.prototype.hasOwnProperty.call(patch, key)) return saved;
  const raw = patch[key];
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n <= 0) return saved;
  const [min, max] = PROGRESS_BOUNDS[key];
  return Math.max(min, Math.min(max, Math.round(n)));
}

module.exports = { SETTINGS_VERSION, NOTIFY_MODES, PROGRESS_BOUNDS, normalizeNotifications, migrateSettings, alertsFor, petSpaces, menuBarTitle, patchProgressNumber };
