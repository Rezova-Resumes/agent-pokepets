"use strict";
// Keeps the T3 sign-in encrypted at rest. In the app, `cipher` is Electron's safeStorage, whose
// key sits in the login Keychain under this profile's app name, so the installed app, dev builds
// and throwaway profiles can't read each other's. The file is also tagged with the profile's
// credential service and T3's environment, and ignored if either differs.

const fs = require("node:fs");
const path = require("node:path");

class CredentialStore {
  /**
   * @param {{ file: string, service: string, cipher: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string }, now?: () => number }} opts
   */
  constructor({ file, service, cipher, now = Date.now }) {
    Object.assign(this, { file, service, cipher, now });
  }

  /** The stored sign-in for this T3, or null. Never throws. */
  load({ environmentId } = {}) {
    let raw;
    try {
      raw = fs.readFileSync(this.file);
    } catch {
      return null;
    }
    try {
      if (!this.cipher.isEncryptionAvailable()) return null;
      const c = JSON.parse(this.cipher.decryptString(raw));
      if (c.v !== 1 || c.service !== this.service || typeof c.token !== "string") return null;
      if (!c.origin) return null;
      if (environmentId && c.environmentId && c.environmentId !== environmentId) return null;
      return { token: c.token, expiresAt: c.expiresAt, scope: c.scope ?? "", access: c.access ?? null, origin: c.origin, environmentId: c.environmentId ?? null, label: c.label ?? null };
    } catch {
      return null; // unreadable, e.g. after a Keychain reset: treat as signed out
    }
  }

  save(cred) {
    if (!this.cipher.isEncryptionAvailable()) throw new Error("macOS Keychain encryption isn't available, so the sign-in can't be stored safely.");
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
