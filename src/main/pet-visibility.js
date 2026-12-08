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
// `did-finish-load` comes before the first paint on a normal launch, so it only arms a short
// timer: `ready-to-show` normally wins it and the pet appears already painted.
const LOADED_GRACE_MS = 500;

/**
 * Shows a newly created pet window once it's ready, with fallbacks for when `ready-to-show`
 * never fires.
 * @param {Electron.BrowserWindow} win
 * @param {{ wanted: () => boolean, fallbackMs?: number, timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }, log?: (msg: string) => void }} o
 * @returns {{ show: (why: string) => boolean, dispose: () => void }}
 */
function watchPetWindow(win, { wanted, fallbackMs = SHOW_FALLBACK_MS, graceMs = LOADED_GRACE_MS, timers = { setTimeout, clearTimeout }, log = () => {} }) {
  let timer = null;
  const dispose = () => {
    if (timer) timers.clearTimeout(timer);
    timer = null;
  };
  const arm = (ms, why) => {
    dispose();
    timer = timers.setTimeout(() => {
      timer = null;
      show(why);
    }, ms);
  };
  // The first of these to find the window ready and wanted shows it and ends the watch, so a
  // later timer can't act on a window that's been hidden since.
  const show = (why) => {
    dispose();
    if (win.isDestroyed() || !wanted() || win.isVisible()) return false;
    win.showInactive();
    if (why !== "ready-to-show") log(`pet shown by fallback (${why})`);
    return true;
  };
  win.once("ready-to-show", () => show("ready-to-show"));
  win.webContents.once("did-finish-load", () => {
    if (timer) arm(graceMs, "did-finish-load");
  });
  arm(fallbackMs, "timeout");
  win.once("closed", dispose);
  return { show, dispose, pending: () => timer !== null };
}

/**
 * Reloads a window whose renderer crashed, a few times at most: a renderer that crashes the same
 * way every time (GPU, memory) would otherwise reload forever. Backs off between tries, and
 * only reloads the window it was set up for, while it's still the current one.
 * @param {Electron.BrowserWindow} win
 * @param {{ isCurrent: () => boolean, max?: number, windowMs?: number, delayMs?: number, timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }, now?: () => number, log?: (msg: string) => void }} o
 * @returns {{ onGone: (details: { reason?: string } | undefined) => boolean }} onGone says whether a reload was scheduled
 */
function reloadAfterCrash(win, { isCurrent, onGiveUp = () => {}, max = 3, windowMs = 60_000, delayMs = 300, timers = { setTimeout, clearTimeout }, now = Date.now, log = () => {} }) {
  const crashes = [];
  let timer = null;
  const onGone = (details) => {
    if (details?.reason === "clean-exit") return false;
    const t = now();
    while (crashes.length && t - crashes[0] > windowMs) crashes.shift();
    crashes.push(t);
    if (crashes.length > max) {
      log(`renderer crashed ${crashes.length} times in ${Math.round(windowMs / 1000)} s (${details?.reason ?? "unknown"}); not reloading again`);
      if (timer) timers.clearTimeout(timer);
      timer = null;
      // Lets the caller close the window, so it can be made afresh (with a fresh budget) later.
      onGiveUp();
      return false;
    }
    if (timer) timers.clearTimeout(timer);
    timer = timers.setTimeout(
      () => {
        timer = null;
        if (!win.isDestroyed() && isCurrent()) win.webContents.reload();
      },
      delayMs * 2 ** (crashes.length - 1),
    );
    return true;
  };
  win.webContents.on("render-process-gone", (_e, details) => onGone(details));
  win.once("closed", () => {
    if (timer) timers.clearTimeout(timer);
    timer = null;
  });
  return { onGone };
}

/**
 * Makes sure the pet is on screen if you want it there: recreates a destroyed window, or one
 * whose page crashed past its reload limit, and shows a hidden one. Never shows a pet you hid.
 * @param {{ wanted: () => boolean, getWin: () => (Electron.BrowserWindow | null), create: () => void }} o
 * @returns {"unwanted" | "created" | "shown" | "visible"}
 */
function ensurePetShown({ wanted, getWin, create }) {
  if (!wanted()) return "unwanted";
  let win = getWin();
  if (win && !win.isDestroyed() && win.webContents?.isCrashed?.()) {
    win.destroy(); // an empty window: replaced below
    win = null;
  }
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

module.exports = { watchPetWindow, reloadAfterCrash, ensurePetShown, reopenAction, SHOW_FALLBACK_MS, LOADED_GRACE_MS };
