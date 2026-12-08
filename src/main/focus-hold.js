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
    // Focus came back after a blur during this hold: whatever took it (the prompt, the sheet)
    // is done, so a blur after that is you leaving, and is handled as usual.
    // Known limit: if one prompt ever produced blur, focus, blur (macOS briefly giving focus
    // back before activating another app), the window would hide, as it did before holds.
    this.returned = false;
  }

  get held() {
    return this.count > 0;
  }

  /** For the window's blur handler. True if the blur was absorbed, so the handler does nothing. */
  absorbBlur() {
    if (!this.held || this.returned) return false;
    this.blurred = true;
    return true;
  }

  /**
   * A settle that gave way to a newer hold hands its blur on to it, so that hold's release
   * still deals with a window left unfocused.
   */
  noteBlur() {
    if (this.held) this.blurred = true;
  }

  /** For the window's focus handler: focus came back, so the earlier blur no longer matters. */
  focused() {
    if (this.held && this.blurred) this.returned = true;
    this.blurred = false;
  }

  /**
   * Starts a hold. Returns release(): null while other holds remain (or if already released),
   * otherwise whether a blur was absorbed and focus didn't come back.
   */
  acquire() {
    this.count++;
    this.returned = false; // a new prompt or sheet may take focus again
    let done = false;
    return () => {
      if (done) return null;
      done = true;
      this.count--;
      if (this.count > 0) return null;
      const blurred = this.blurred;
      this.blurred = false;
      this.returned = false;
      return blurred;
    };
  }
}

// System UI that's in front only briefly while a prompt closes: worth looking again shortly.
const TRANSIENT_IDS = new Set(["com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent"]);

/**
 * After a hold that absorbed a blur, decides what the window does:
 *  - this app is in front (macOS gave it back when the prompt closed): focus the window again;
 *  - the app in front is `behind`, the regular app that was just behind this one before the
 *    prompt. This app has no Dock icon, so when a prompt closes macOS may hand activation to
 *    that app instead. You were answering our prompt, so this app is activated again. That
 *    can't be told apart from you choosing that same app while the prompt was up, which
 *    lsappinfo can't see, so in that one case focus is taken back from it;
 *  - anything else (you moved to another app, the screen locked, or it can't be told): hide it,
 *    as the blur would have.
 * Gives up if focus came back on its own, or if a new hold started meanwhile (passing the blur
 * on to it through `stillBlurred`).
 * @param {object} o
 * @param {Promise<string|null>|null} [o.behind]  Only for holds that ran a prompt.
 * @param {() => void} [o.stillBlurred]  Called when giving way to a new hold while unfocused.
 * @returns {Promise<"kept" | "refocused" | "reactivated" | "hidden">}
 */
async function settleAfterHold({ blurred, isVisible, isFocused, isHeld = () => false, stillBlurred = () => {}, frontmost, ownIds = [], behind = null, focus, reactivate, hide, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retries = 3, retryMs = 200 }) {
  const settled = () => {
    if (!isVisible() || isFocused()) return true;
    if (!isHeld()) return false;
    stillBlurred();
    return true;
  };
  if (!blurred || settled()) return "kept";
  const read = () =>
    Promise.resolve()
      .then(frontmost)
      .catch(() => null);
  let front = await read();
  for (let i = 0; i < retries && TRANSIENT_IDS.has(front); i++) {
    if (settled()) return "kept";
    await sleep(retryMs);
    if (settled()) return "kept";
    front = await read();
  }
  const prior = behind ? await Promise.resolve(behind).catch(() => null) : null;
  if (settled()) return "kept";
  if (front && ownIds.includes(front)) {
    focus();
    return "refocused";
  }
  if (front && prior && front === prior && !ownIds.includes(prior)) {
    reactivate();
    return "reactivated";
  }
  hide();
  return "hidden";
}

module.exports = { FocusHold, settleAfterHold, TRANSIENT_IDS };
