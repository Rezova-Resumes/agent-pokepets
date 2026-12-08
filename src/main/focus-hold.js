"use strict";
// Keeps a window open while something outside it briefly takes focus: a file sheet, or a macOS
// Keychain prompt that the main thread waits on. Without this, the blur would close the window
// you were using.

/**
 * Holds nest (a file picker and a Keychain prompt can overlap). A blur during a hold is noted,
 * not acted on. When the last hold ends, the caller gets that note and decides with
 * settleAfterHold.
 */
class FocusHold {
  constructor() {
    this.count = 0;
    this.blurred = false;
  }

  get held() {
    return this.count > 0;
  }

  /** For the window's blur handler. True if the blur was absorbed, so the handler does nothing. */
  absorbBlur() {
    if (!this.held) return false;
    this.blurred = true;
    return true;
  }

  /** For the window's focus handler: focus came back, so the earlier blur no longer matters. */
  focused() {
    this.blurred = false;
  }

  /**
   * Starts a hold. Returns release(): null while other holds remain (or if already released),
   * otherwise whether a blur was absorbed and focus didn't come back.
   */
  acquire() {
    this.count++;
    let done = false;
    return () => {
      if (done) return null;
      done = true;
      this.count--;
      if (this.count > 0) return null;
      const blurred = this.blurred;
      this.blurred = false;
      return blurred;
    };
  }
}

/**
 * After a hold that absorbed a blur: if this app is still in front (the prompt was answered and
 * macOS gave focus back), focus the window again. If you moved to another app meanwhile, do what
 * the blur would have done and hide it. Never takes focus from another app.
 * @returns {Promise<"kept" | "refocused" | "hidden">}
 */
async function settleAfterHold({ blurred, isVisible, isFocused, isFrontmost, focus, hide }) {
  if (!blurred || !isVisible() || isFocused()) return "kept";
  const front = await Promise.resolve()
    .then(isFrontmost)
    .catch(() => false);
  if (!isVisible() || isFocused()) return "kept";
  if (front) {
    focus();
    return "refocused";
  }
  hide();
  return "hidden";
}

module.exports = { FocusHold, settleAfterHold };
