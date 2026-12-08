"use strict";
// The Quick Chat composer window: created on first use, shown next to the pet, and closed after
// it has been hidden for a while so it costs nothing at idle.
//
// Electron can't show a window that takes typing without activating its app, so opening Quick
// Chat makes Agent PokePets the active app. Dismissing it (Escape) gives focus back to the app
// that was in front before.

const focus = require("./focus");
const { placeComposer } = require("./placement");
const { FocusHold, settleAfterHold } = require("../focus-hold");

// The card is 360 wide. The window adds a 16-point transparent margin, wider than the card's
// shadow reaches (2 + 8 points), so the shadow fades out before the window edge instead of being
// cut off in a rectangle. The window itself has no native shadow.
const INSET = 16;
const WIDTH = 360 + 2 * INSET;
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 520;
const CLOSE_AFTER_HIDDEN_MS = 10 * 60 * 1000;

class ComposerWindow {
  /**
   * @param {object} o
   * @param {typeof import("electron").BrowserWindow} o.BrowserWindow
   * @param {import("electron").Screen} o.screen
   * @param {import("electron").App} o.app
   * @param {string} o.preload
   * @param {string} o.html
   * @param {() => ({ pet: {x,y,width,height}, cards: {x,y,width,height}|null }|null)} o.anchor
   *   Where the pet and its agent cards are, or null when the pet is hidden.
   * @param {string[]} o.ownBundleIds
   * @param {(win) => void} [o.onCreate]
   * @param {(height: number) => void} [o.beforePlace]  Called before placing, with the window height.
   * @param {() => void} [o.onHide]
   * @param {() => Promise<string|null>} [o.frontmost]  The frontmost app's bundle id (default: lsappinfo).
   * @param {string} [o.platform]  For tests (default: process.platform).
   */
  constructor(o) {
    Object.assign(this, o);
    this.focusHold = new FocusHold();
    this.win = null;
    this.previousApp = null;
    this.closeTimer = null;
    this.height = 120;
    this.side = null;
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
      if (process.env.POKEPETS_KEEP_COMPOSER || this.focusHold.absorbBlur()) return;
      this.hide({ restoreFocus: false });
    });
    win.on("focus", () => this.focusHold.focused());
    win.on("closed", () => {
      if (this.win === win) this.win = null;
    });
    win.loadFile(this.html);
    this.win = win;
    this.onCreate?.(win);
    return win;
  }

  /** Puts it next to the pet (see placement.js) and tells the page which side it's on. */
  #place({ keepSide = false } = {}) {
    const anchor = this.anchor();
    const { width, height } = this.win.getBounds();
    let x;
    let y;
    let side = "center";
    let pointer = null;
    if (anchor?.pet) {
      const a = this.screen.getDisplayMatching(anchor.pet).workArea;
      const p = placeComposer({ pet: anchor.pet, cards: anchor.cards, workArea: a, size: { width, height }, inset: INSET, prefer: keepSide ? this.side : undefined });
      ({ x, y, side, pointer } = p);
    } else {
      const a = this.screen.getDisplayNearestPoint(this.screen.getCursorScreenPoint()).workArea;
      x = Math.round(a.x + (a.width - width) / 2);
      y = Math.round(a.y + a.height * 0.28);
    }
    this.win.setBounds({ x, y, width, height });
    if (side !== this.side || pointer !== this.pointer) {
      this.side = side;
      this.pointer = pointer;
      this.win.webContents.send("qc-place", { side, pointer });
    }
  }

  /** Follows the pet when it moves while the composer is open, choosing the best side again. */
  reposition() {
    if (this.isVisible()) this.#place();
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
    this.beforePlace?.(this.height);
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
    if ((this.platform ?? process.platform) === "darwin") this.app.focus({ steal: true });
    this.win.focus();
  }

  /** Hides it. With `restoreFocus`, the app that was in front before gets focus back. */
  hide({ restoreFocus = true } = {}) {
    if (!this.isVisible()) return;
    this.win.hide();
    const prev = this.previousApp;
    this.previousApp = null;
    this.onHide?.();
    // Attachments are dropped whenever it closes; the draft stays.
    this.win.webContents.send("qc-hidden");
    if (restoreFocus && prev) focus.activate(prev);
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => this.close(), CLOSE_AFTER_HIDDEN_MS);
    this.closeTimer.unref?.();
  }

  /** Fits the window to its content and places it again, staying on the same side if it fits. */
  resize(height) {
    if (!this.win || this.win.isDestroyed()) return;
    const h = Math.round(Math.min(Math.max(Number(height) || MIN_HEIGHT, MIN_HEIGHT), MAX_HEIGHT));
    if (h === this.height && this.win.getBounds().height === h) return;
    this.height = h;
    const b = this.win.getBounds();
    this.win.setBounds({ ...b, width: WIDTH, height: h });
    this.beforePlace?.(h);
    this.#place({ keepSide: true });
  }

  /**
   * Keeps it open while something else briefly has focus (see focus-hold.js). Returns
   * release({ behind }); `behind` is passed for a hold that ran a macOS prompt. On release it's
   * focused again if this app is in front, or hidden if you've moved on.
   */
  hold() {
    const release = this.focusHold.acquire();
    return ({ behind = null } = {}) => {
      const blurred = release();
      if (blurred === null || this.headless) return Promise.resolve("kept");
      // Off macOS there's no lsappinfo to tell who's in front (and no Keychain prompt): focus the
      // window again, as pickFiles always did there, instead of hiding it.
      if (!this.frontmost && (this.platform ?? process.platform) !== "darwin") {
        if (!this.isVisible()) return Promise.resolve("kept");
        this.win.focus();
        return Promise.resolve("refocused");
      }
      if (!blurred) return Promise.resolve("kept");
      return settleAfterHold({
        blurred,
        behind,
        isVisible: () => this.isVisible(),
        isFocused: () => this.win.isFocused(),
        isHeld: () => this.focusHold.held,
        stillBlurred: () => this.focusHold.noteBlur(),
        frontmost: () => (this.frontmost ? this.frontmost() : focus.frontmostRaw()),
        ownIds: this.ownBundleIds,
        focus: () => this.win.focus(),
        reactivate: () => this.#focus(),
        hide: () => this.hide({ restoreFocus: false }),
      });
    };
  }

  /** Shows the file picker as a sheet on the composer, keeping it open meanwhile. */
  async pickFiles(dialog, options) {
    if (!this.isVisible()) return [];
    const release = this.hold();
    try {
      const r = await dialog.showOpenDialog(this.win, options);
      return r.canceled ? [] : r.filePaths;
    } finally {
      release();
    }
  }

  close() {
    clearTimeout(this.closeTimer);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { ComposerWindow, INSET, WIDTH, MIN_HEIGHT, MAX_HEIGHT, CLOSE_AFTER_HIDDEN_MS };
