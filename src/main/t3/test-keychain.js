"use strict";
// A stand-in Keychain for tests: wraps a cipher and makes it slow, denied, unavailable or unable
// to decrypt, the ways the real macOS Keychain can behave, and records every call so a test can
// check when (and whether) the Keychain was touched. Only test profiles use it (see main.js).

/** Blocks the calling thread, like safeStorage does while macOS shows its Keychain prompt. */
function blockFor(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * @param {{ isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string }} base
 * @param {string} spec  Comma-separated: `block:<ms>` (each Keychain read waits that long, like an
 *   unanswered prompt), `deny` (the prompt is refused: no key), `unavailable` (no key, no prompt),
 *   `unreadable` (the key doesn't decrypt the file).
 * @param {{ now?: () => number }} [o]
 */
function simulatedKeychain(base, spec, { now = Date.now } = {}) {
  const modes = new Map(
    String(spec ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const [k, v] = s.split(":");
        return [k, v ?? true];
      }),
  );
  const calls = [];
  const touch = (op) => {
    calls.push({ op, at: now() });
    const ms = Number(modes.get("block"));
    if (Number.isFinite(ms) && ms > 0) blockFor(ms);
  };
  const noKey = () => modes.has("deny") || modes.has("unavailable");
  return {
    calls,
    getSelectedStorageBackend: () => base.getSelectedStorageBackend?.(),
    isEncryptionAvailable() {
      touch("isEncryptionAvailable");
      return noKey() ? false : base.isEncryptionAvailable();
    },
    encryptString(text) {
      touch("encryptString");
      if (noKey()) throw new Error("Encryption is not available.");
      return base.encryptString(text);
    },
    decryptString(buf) {
      touch("decryptString");
      if (noKey() || modes.has("unreadable")) throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
      return base.decryptString(buf);
    },
  };
}

module.exports = { simulatedKeychain, blockFor };
