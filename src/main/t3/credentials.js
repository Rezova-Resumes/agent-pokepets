"use strict";
// Keeps the T3 sign-in encrypted at rest. In the app, `cipher` is Electron's safeStorage, whose
// key sits in the login Keychain under this profile's app name, so the installed app, dev builds
// and throwaway profiles can't read each other's. The file is also tagged with the profile's
// credential service and T3's environment, and ignored if either differs.

const fs = require("node:fs");
const path = require("node:path");

class CredentialStore {
  /**
   * @param {{ file: string, service: string, cipher: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string, getSelectedStorageBackend?(): string }, platform?: string, now?: () => number }} opts
   */
  constructor({ file, service, cipher, platform = process.platform, now = Date.now }) {
    Object.assign(this, { file, service, cipher, platform, now });
  }

  // Electron can report encryption available even when Linux uses its fixed fallback key.
  canEncrypt() {
    if (!this.cipher.isEncryptionAvailable()) return false;
    if (this.platform !== "linux") return true;
    const backend = this.cipher.getSelectedStorageBackend?.();
    return ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(backend);
  }

  /** The stored sign-in for this T3, or null. Never throws. */
  load(opts) {
    return this.read(opts).cred;
  }

  /**
   * Reads the stored sign-in, saying why there isn't one. Never throws, and never deletes the
   * file: a Keychain that's locked, denied or briefly unavailable must not cost the sign-in.
   *
   * This is the only place that touches the Keychain on the way in, and Electron's safeStorage
   * is synchronous: while macOS asks whether the app may use its key, the calling thread waits.
   * So it's called only once the app's windows are up and something needs the sign-in.
   *
   * @returns {{ cred: object | null, reason: "ok" | "missing" | "unavailable" | "unreadable" | "invalid" }}
   *   `unavailable`: no Keychain key (denied, locked, or encryption off). `unreadable`: the key
   *   didn't decrypt the file (a reset Keychain, or a key the app wasn't allowed to use).
   *   `invalid`: decrypted, but for another profile, T3 install or format.
   */
  read({ environmentId } = {}) {
    let raw;
    try {
      raw = fs.readFileSync(this.file);
    } catch {
      return { cred: null, reason: "missing" };
    }
    let text;
    try {
      if (!this.canEncrypt()) return { cred: null, reason: "unavailable" };
    } catch {
      return { cred: null, reason: "unavailable" };
    }
    try {
      text = this.cipher.decryptString(raw);
    } catch {
      return { cred: null, reason: "unreadable" };
    }
    try {
      const c = JSON.parse(text);
      if (c.v !== 1 || c.service !== this.service || typeof c.token !== "string") return { cred: null, reason: "invalid" };
      if (!c.origin) return { cred: null, reason: "invalid" };
      if (environmentId && c.environmentId && c.environmentId !== environmentId) return { cred: null, reason: "invalid" };
      return { cred: { token: c.token, expiresAt: c.expiresAt, scope: c.scope ?? "", access: c.access ?? null, origin: c.origin, environmentId: c.environmentId ?? null, label: c.label ?? null }, reason: "ok" };
    } catch {
      return { cred: null, reason: "invalid" };
    }
  }

  save(cred) {
    if (!this.canEncrypt()) {
      const storage = this.platform === "darwin" ? "macOS Keychain" : "System keyring";
      throw new Error(storage + " encryption isn't available, so the sign-in can't be stored safely.");
    }
    const data = this.cipher.encryptString(JSON.stringify({ v: 1, service: this.service, savedAt: this.now(), ...cred }));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  clear() {
    fs.rmSync(this.file, { force: true });
  }

  exists() {
    return fs.existsSync(this.file);
  }
}

module.exports = { CredentialStore };
