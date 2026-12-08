"use strict";
// Keeps the pet on screen whenever you want it there.
//
// The pet window starts hidden and is shown once it has painted (`ready-to-show`). That event
// doesn't always come: with the screen locked or the display asleep at launch, or with the main
// thread held up (a Keychain prompt, before this was fixed), the window could stay hidden for
// good while the app ran normally. So it's also shown when its page finishes loading, after a
// timeout, when the screen unlocks or wakes, and whenever the app is opened again.
//
// None of that overrides a pet you hid: every path checks `wanted()` (settings().petVisible)
// at the moment it would show the window.

const SHOW_FALLBACK_MS = 3000;

/**
 * Shows a newly created pet window once it's ready, with fallbacks for when `ready-to-show`
 * never fires.
 * @param {Electron.BrowserWindow} win
 * @param {{ wanted: () => boolean, fallbackMs?: number, timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }, log?: (msg: string) => void }} o
 * @returns {{ show: (why: string) => boolean, dispose: () => void }}
 */
function watchPetWindow(win, { wanted, fallbackMs = SHOW_FALLBACK_MS, timers = { setTimeout, clearTimeout }, log = () => {} }) {
  let timer = null;
  const show = (why) => {
    if (win.isDestroyed() || !wanted() || win.isVisible()) return false;
    win.showInactive();
    if (why !== "ready-to-show") log(`pet shown by fallback (${why})`);
    return true;
  };
  const dispose = () => {
    if (timer) timers.clearTimeout(timer);
    timer = null;
  };
  win.once("ready-to-show", () => show("ready-to-show"));
  win.webContents.once("did-finish-load", () => show("did-finish-load"));
  timer = timers.setTimeout(() => {
    timer = null;
    show("timeout");
  }, fallbackMs);
  win.once("closed", dispose);
  return { show, dispose };
}

/**
 * Makes sure the pet is on screen if you want it there: recreates a destroyed window and shows
 * a hidden one. Never shows a pet you hid.
 * @param {{ wanted: () => boolean, getWin: () => (Electron.BrowserWindow | null), create: () => void }} o
 * @returns {"unwanted" | "created" | "shown" | "visible"}
 */
function ensurePetShown({ wanted, getWin, create }) {
  if (!wanted()) return "unwanted";
  const win = getWin();
  if (!win || win.isDestroyed()) {
    create(); // its watchPetWindow shows it once it's ready
    return "created";
  }
  if (!win.isVisible()) {
    win.showInactive();
    return "shown";
  }
  return "visible";
}

/**
 * Opening the app again (Finder, Spotlight, `open`, a second launch).
 *  - Pet hidden by you: bring it back (opening the app is asking for it), as before.
 *  - Otherwise: make sure the pet really is on screen (it may never have been shown, or its
 *    window may be gone), then show the agent list, as before.
 * @param {{ wanted: () => boolean, setPetVisible: (v: boolean) => void, ensure: () => string, showAgents: () => void }} o
 * @returns {string} "brought-back", or what `ensure` did ("created", "shown", "visible")
 */
function reopenAction({ wanted, setPetVisible, ensure, showAgents }) {
  if (!wanted()) {
    setPetVisible(true);
    return "brought-back";
  }
  const result = ensure();
  showAgents();
  return result;
}

module.exports = { watchPetWindow, ensurePetShown, reopenAction, SHOW_FALLBACK_MS };
