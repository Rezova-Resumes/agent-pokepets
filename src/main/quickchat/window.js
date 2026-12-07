"use strict";
// The Quick Chat composer window: created on first use, shown next to the pet, and closed after
// it has been hidden for a while so it costs nothing at idle.
//
// Electron can't show a window that takes typing without activating its app, so opening Quick
// Chat makes Agent PokePets the active app. Dismissing it (Escape) gives focus back to the app
// that was in front before.

const focus = require("./focus");

const WIDTH = 600;
const MIN_HEIGHT = 132;
const MAX_HEIGHT = 560;
const CLOSE_AFTER_HIDDEN_MS = 10 * 60 * 1000;

class ComposerWindow {
  /**
   * @param {object} o
   * @param {typeof import("electron").BrowserWindow} o.BrowserWindow
   * @param {import("electron").Screen} o.screen
   * @param {import("electron").App} o.app
   * @param {string} o.preload
   * @param {string} o.html
   * @param {() => ({x,y,width,height}|null)} o.anchor   Where the pet is.
   * @param {string[]} o.ownBundleIds
   * @param {(win) => void} [o.onCreate]
   */
  constructor(o) {
    Object.assign(this, o);
    this.win = null;
    this.previousApp = null;
    this.closeTimer = null;
    this.height = 180;
    this.opening = null; // the show() in progress, so repeated presses share it
  }

  get webContents() {
    return this.win && !this.win.isDestroyed() ? this.win.webContents : null;
  }

  isVisible() {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  #create() {
    const win = new this.BrowserWindow({
      width: WIDTH,
      height: this.height,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      fullscreenable: false,
      minimizable: false,
      maximizable: false,
      // The card draws its own background and shadow inside a transparent window.
      hasShadow: false,
      webPreferences: { preload: this.preload, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true },
    });
    win.setAlwaysOnTop(true, "pop-up-menu");
    // POKEPETS_HEADLESS: invisible, click-through and never focused, for tests and agents.
    if (this.headless) {
      win.setOpacity(0);
      win.setIgnoreMouseEvents(true);
    }
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // Nothing in the composer navigates or opens windows.
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    // Clicking another app hides it; the draft stays. Focus stays where you clicked.
    win.on("blur", () => {
      if (!process.env.POKEPETS_KEEP_COMPOSER) this.hide({ restoreFocus: false });
    });
    win.on("closed", () => {
      if (this.win === win) this.win = null;
    });
    win.loadFile(this.html);
    this.win = win;
    this.onCreate?.(win);
    return win;
  }

  #place() {
    const anchor = this.anchor();
    const { width, height } = this.win.getBounds();
    const display = anchor ? this.screen.getDisplayMatching(anchor) : this.screen.getDisplayNearestPoint(this.screen.getCursorScreenPoint());
    const a = display.workArea;
    let x;
    let y;
    if (anchor) {
      // Beside the pet, bottom-aligned with it, so its cards stay in view.
      x = anchor.x - width - 14 >= a.x ? anchor.x - width - 14 : anchor.x + anchor.width + 14;
      y = anchor.y + anchor.height - height;
    } else {
      x = a.x + (a.width - width) / 2;
      y = a.y + a.height * 0.28;
    }
    x = Math.round(Math.min(Math.max(x, a.x + 8), a.x + a.width - width - 8));
    y = Math.round(Math.min(Math.max(y, a.y + 8), a.y + a.height - height - 8));
    this.win.setPosition(x, y);
  }

  /**
   * Shows the composer and focuses its text box. Pressing the shortcut again refocuses it.
   * Presses that arrive while it's still opening join that opening instead of starting another,
   * so only one window is ever created and the app to return to is recorded once.
   */
  show() {
    clearTimeout(this.closeTimer);
    if (this.opening) return this.opening;
    if (this.isVisible()) {
      this.#focus();
      this.win.webContents.send("qc-focus");
      return Promise.resolve();
    }
    this.opening = this.#open().finally(() => (this.opening = null));
    return this.opening;
  }

  async #open() {
    // Before anything of ours takes focus.
    this.previousApp = this.headless ? null : await focus.frontmostBundleId({ ownIds: this.ownBundleIds }).catch(() => null);
    const fresh = !this.win || this.win.isDestroyed();
    const win = fresh ? this.#create() : this.win;
    if (fresh) await new Promise((r) => win.webContents.once("did-finish-load", r));
    if (win.isDestroyed()) return;
    this.#place();
    win.webContents.send("qc-open");
    if (this.headless) win.showInactive();
    else {
      win.show();
      this.#focus();
    }
  }

  #focus() {
    if (this.headless) return;
    this.app.focus({ steal: true });
    this.win.focus();
  }

  /** Hides it. With `restoreFocus`, the app that was in front before gets focus back. */
  hide({ restoreFocus = true } = {}) {
    if (!this.isVisible()) return;
    this.win.hide();
    const prev = this.previousApp;
    this.previousApp = null;
    if (restoreFocus && prev) focus.activate(prev);
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => this.close(), CLOSE_AFTER_HIDDEN_MS);
    this.closeTimer.unref?.();
  }

  /** Fits the window to its content, keeping the bottom edge in place. */
  resize(height) {
    if (!this.win || this.win.isDestroyed()) return;
    const h = Math.round(Math.min(Math.max(Number(height) || MIN_HEIGHT, MIN_HEIGHT), MAX_HEIGHT));
    if (h === this.height && this.win.getBounds().height === h) return;
    this.height = h;
    const b = this.win.getBounds();
    const a = this.screen.getDisplayMatching(b).workArea;
    const y = Math.max(a.y + 8, b.y + b.height - h);
    this.win.setBounds({ x: b.x, y, width: WIDTH, height: h });
  }

  close() {
    clearTimeout(this.closeTimer);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { ComposerWindow, WIDTH, MIN_HEIGHT, MAX_HEIGHT, CLOSE_AFTER_HIDDEN_MS };
