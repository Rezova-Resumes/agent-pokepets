"use strict";
// The app's connection to T3 Code: sign-in state, the MCP client and cached lookups.
//
// Nothing here polls. T3 is contacted when you sign in or out, and when something (later, Quick
// Chat) asks for projects, threads or models. Lookups are cached for 10 minutes.

const { EventEmitter } = require("node:events");
const server = require("./server");
const oauth = require("./oauth");
const { McpClient, McpAuthError } = require("./mcp");

const CACHE_MS = 10 * 60 * 1000;
const crypto = require("node:crypto");
const sessionKeys = new WeakMap(); // sign-in → random id, never derived from the token
const ACCESS_LEVELS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];
// CredentialStore.read() reasons that leave a stored sign-in unusable, as view().readIssue.
const READ_ISSUES = { unavailable: "unavailable", unreadable: "unreadable", invalid: "foreign" };

/** The access level T3 granted, from the token's scope and T3's runtime-mode ceiling. */
function accessFrom(scope, runtimeMode) {
  const scopes = new Set(String(scope ?? "").split(/\s+/).filter(Boolean));
  if (!scopes.has("orchestration:operate")) return "read-only";
  if (ACCESS_LEVELS.includes(runtimeMode)) return runtimeMode;
  return scopes.has("settings:write") ? "full-access" : null;
}

/** The sign-in a call was meant for isn't the current one. Thrown before anything is sent. */
class SessionChanged extends Error {
  constructor() {
    super("The T3 Code sign-in changed.");
    this.code = "session_changed";
  }
}

/** The stored sign-in couldn't be read from the Keychain. Nothing was sent. */
class KeychainLocked extends Error {
  constructor(message) {
    super(message ?? "Your T3 Code sign-in is locked in the macOS Keychain.");
    this.code = "keychain_locked";
  }
}

class T3Connection extends EventEmitter {
  /**
   * @param {object} o
   * @param {import("./credentials").CredentialStore} o.store
   * @param {string} o.clientName       Shown on T3's approval page.
   * @param {string} o.clientVersion
   * @param {(url: string) => Promise<void>} o.openExternal
   * @param {string} [o.home]           T3 home folder.
   * @param {typeof fetch} [o.fetch]
   * @param {() => number} [o.now]
   * @param {number} [o.signInTimeoutMs]
   */
  constructor({ store, clientName, clientVersion, openExternal, home = server.t3Home(), fetch: fetchImpl = fetch, now = Date.now, signInTimeoutMs }) {
    super();
    Object.assign(this, { store, clientName, clientVersion, openExternal, home, fetchImpl, now, signInTimeoutMs });
    this.status = "signed-out";
    this.error = null;
    this.cred = null;
    this.server = null;
    this.client = null;
    this.signIn = null;
    this.cache = new Map();
  }

  #set(patch) {
    Object.assign(this, patch);
    this.emit("change");
  }

  /**
   * Notes whether a sign-in is stored, without reading it. Never touches the Keychain, so it's
   * safe at launch: a stored sign-in shows as "locked" until something needs it (Quick Chat,
   * a T3 call, Unlock in Settings), and only then does unlock() ask the Keychain for it.
   */
  init() {
    if (this.status === "signed-out" && this.store.exists()) this.#set({ status: "locked", error: null });
  }

  /**
   * Reads the stored sign-in from the Keychain. Synchronous (Electron's safeStorage is), and may
   * wait on a macOS prompt, so call it only when the sign-in is needed, never during startup.
   *
   * Tried once per launch: if the Keychain is denied or unavailable the status becomes
   * "unavailable" and stays there, so nothing keeps re-prompting, until `retry` is passed
   * (Try again in Settings or Quick Chat). The stored file is never deleted for that.
   * @returns {boolean} whether a sign-in is now connected
   */
  unlock({ retry = false } = {}) {
    if (this.status === "connected") return true;
    if (this.status !== "locked" && !(retry && this.status === "unavailable")) return false;
    const again = this.status === "unavailable";
    const { cred, reason } = this.store.read({ environmentId: server.environmentId({ home: this.home }) });
    this.lastRead = reason;
    if (reason === "unavailable" || reason === "unreadable") {
      // macOS may not ask again in the same launch once access was refused, so a second failure
      // says how to get asked again rather than repeating itself.
      this.#set({
        status: "unavailable",
        error:
          reason === "unreadable"
            ? "Your T3 Code sign-in couldn't be decrypted with this Mac's Keychain. Connect again to sign in fresh."
            : again
              ? "Still locked. If macOS didn't ask, quit and reopen Agent PokePets, then try again. Or connect again in Settings."
              : "macOS didn't let Agent PokePets use its Keychain key, so your T3 Code sign-in stays locked. Try again and choose Allow when macOS asks.",
      });
      return false;
    }
    if (reason === "invalid") {
      // Decrypted fine, so the Keychain isn't the problem: it's for another T3 Code install or
      // an old format. The file is left for Connect again to replace.
      this.#set({ status: "signed-out", error: "Your saved T3 Code sign-in is for a different T3 Code install or an older version. Connect again to use Quick Chat." });
      return false;
    }
    if (!cred) {
      this.#set({ status: "signed-out", error: null });
      return false;
    }
    if (cred.expiresAt <= this.now()) {
      this.store.clear();
      this.#set({ status: "expired", error: "Your T3 Code sign-in expired. Connect again to keep using Quick Chat." });
      return false;
    }
    this.#set({ status: "connected", error: null, cred });
    return true;
  }

  /** What Settings may see. Never includes the token. Never touches the Keychain. */
  view() {
    if (this.status === "connected" && this.cred && this.cred.expiresAt <= this.now()) this.#expire("Your T3 Code sign-in expired. Connect again to keep using Quick Chat.");
    return {
      status: this.status,
      error: this.error,
      // Why the stored sign-in couldn't be used, so windows can offer the right action:
      // "unavailable" (Try again), "unreadable" or "foreign" (only Connect again helps).
      readIssue: READ_ISSUES[this.lastRead] ?? null,
      access: this.cred?.access ?? null,
      expiresAt: this.cred?.expiresAt ?? null,
      label: this.cred?.label ?? null,
      origin: this.cred?.origin ?? null,
    };
  }

  /**
   * Starts a sign-in, or returns the one in progress. Resolves when it ends.
   *
   * Cancel or Disconnect can arrive at any point, including while T3 is exchanging the code or
   * while the new token is being checked. Every step re-checks, and a token issued for a
   * sign-in that was cancelled, failed a check or couldn't be stored is revoked on T3 at once,
   * so no usable session is left behind.
   */
  connect() {
    if (this.signIn) return this.signIn.promise;
    const attempt = { cancelled: false, cancelFlow: () => {} };
    const cancelledError = () => Object.assign(new Error("Sign-in cancelled."), { code: "cancelled" });
    // A stored sign-in that's still locked (or unreadable) stays put if this one fails.
    const before = this.status === "locked" || this.status === "unavailable" ? this.status : null;
    const beforeError = this.error;
    const run = async () => {
      this.#set({ status: "connecting", error: null });
      const srv = await server.discover({ home: this.home, fetch: this.fetchImpl });
      if (attempt.cancelled) throw cancelledError();
      const flow = oauth.startSignIn(srv, { clientName: this.clientName, openExternal: this.openExternal, fetch: this.fetchImpl, now: this.now, ...(this.signInTimeoutMs ? { timeoutMs: this.signInTimeoutMs } : {}) });
      attempt.cancelFlow = flow.cancel;
      if (attempt.cancelled) flow.cancel();
      const issued = await flow.done;

      // From here a token exists. Anything short of storing it means revoking it.
      const client = new McpClient({ server: srv, token: issued.token, clientInfo: { name: this.clientName, version: this.clientVersion }, fetch: this.fetchImpl });
      try {
        if (attempt.cancelled) throw cancelledError();
        // Check the token works and learn what it allows before storing it.
        const env = await client.callTool("t3_environment_read", {});
        if (attempt.cancelled) throw cancelledError();
        const expectedEnv = server.environmentId({ home: this.home });
        if (!env || typeof env.environmentId !== "string" || (expectedEnv && env.environmentId !== expectedEnv)) {
          throw new server.T3Untrusted("The server that answered isn't the T3 Code install on this Mac.");
        }
        const caps = await client.callTool("orchestrator_capabilities", {});
        if (attempt.cancelled) throw cancelledError();
        const cred = { token: issued.token, expiresAt: issued.expiresAt, scope: issued.scope, access: accessFrom(issued.scope, caps?.runtimeMode), origin: srv.origin, environmentId: env.environmentId, label: typeof env.label === "string" ? env.label : null };
        // No await between the last check, storing and switching over, so a cancel can't slip in.
        this.store.save(cred);
        this.lastRead = null;
        const old = this.client;
        this.cache.clear();
        this.#set({ status: "connected", error: null, cred, server: srv, client });
        if (old && old !== client) old.close();
      } catch (err) {
        await client.close();
        const ended = await oauth.revoke(srv, issued.token, { fetch: this.fetchImpl }).then(
          () => true,
          () => false,
        );
        if (!ended) err.message += ` T3 Code couldn't be told to end the new session; remove "${this.clientName}" in T3's Settings → Sharing & access.`;
        throw err;
      }
    };
    const promise = run()
      .catch((err) => {
        // A failed or cancelled sign-in leaves an existing, valid one in place, unless
        // Disconnect cancelled it, which has already signed out.
        const keep = !attempt.disconnected && Boolean(this.cred && this.cred.expiresAt > this.now());
        const cancelled = err.code === "cancelled";
        const locked = before && this.store.exists() ? before : null;
        if (!attempt.disconnected) this.#set({ status: keep ? "connected" : locked ?? (cancelled ? "signed-out" : "error"), error: cancelled ? (locked === "unavailable" ? beforeError : null) : err.message });
        if (!cancelled) throw err;
      })
      .finally(() => {
        if (this.signIn?.attempt === attempt) this.signIn = null;
      });
    this.signIn = {
      promise,
      attempt,
      cancel: ({ disconnected = false } = {}) => {
        attempt.cancelled = true;
        attempt.disconnected ||= disconnected;
        attempt.cancelFlow();
      },
    };
    return promise;
  }

  cancelConnect() {
    this.signIn?.cancel();
  }

  /** Signs out: revokes the session on T3 (best effort) and deletes the stored sign-in. */
  async disconnect() {
    // A sign-in in progress is cancelled first; if it already got a token, it revokes it.
    const pending = this.signIn;
    pending?.cancel({ disconnected: true });
    // Signing out is a reason to read a locked sign-in: it's needed to end the session on T3.
    if (this.status === "locked") this.unlock();
    const { cred } = this;
    // A stored sign-in that wasn't read (the Keychain refused, or a Connect again from a locked
    // one is in flight), or was read but belongs to another T3 Code install, can't be revoked
    // from here.
    const stored = !cred && this.store.exists();
    const foreign = stored && this.lastRead === "invalid";
    const unread = stored && !foreign;
    let revoked = !cred && !stored;
    if (cred) {
      try {
        await this.client?.close();
        const srv = await server.discover({ home: this.home, fetch: this.fetchImpl });
        if (srv.origin !== cred.origin) throw new server.T3Untrusted("T3 Code moved.");
        await oauth.revoke(srv, cred.token, { fetch: this.fetchImpl });
        revoked = true;
      } catch {}
    }
    this.store.clear();
    this.cache.clear();
    const notRevoked = foreign
      ? "Signed out here. Your saved sign-in was for a different T3 Code install or an older version, so it couldn't be ended from here. It ends when it expires, or remove it in that T3 Code's Settings → Sharing & access."
      : unread
        ? "Signed out here. Your saved sign-in couldn't be read from the Keychain to end it on T3 Code, so it ends when it expires, or remove it in T3's Settings → Sharing & access."
        : "Signed out here. T3 Code wasn't reachable, so the session ends when it expires, or remove it in T3's Settings → Sharing & access.";
    this.lastRead = null;
    this.#set({ status: "signed-out", cred: null, client: null, error: revoked ? null : notRevoked });
    await pending?.promise.catch(() => {});
    return { revoked };
  }

  #expire(message) {
    this.store.clear();
    this.cache.clear();
    this.#set({ status: "expired", cred: null, client: null, error: message });
  }

  /**
   * A random id for the current sign-in and T3 address, or null when signed out. It changes
   * whenever the sign-in does (a new connect, expiry, disconnect), so anything tied to one
   * sign-in, like uploaded attachment ids, can't be used with another. Not derived from the token.
   */
  sessionKey() {
    if (this.status !== "connected" || !this.cred) return null;
    if (!sessionKeys.has(this.cred)) sessionKeys.set(this.cred, crypto.randomUUID());
    return `${this.cred.origin}|${this.cred.environmentId}|${sessionKeys.get(this.cred)}`;
  }

  async #client() {
    if (this.status === "locked") this.unlock();
    if (this.status === "unavailable") throw new KeychainLocked(this.error);
    if (this.status !== "connected" || !this.cred) throw new McpAuthError("Connect T3 Code in Settings first.");
    if (this.cred.expiresAt <= this.now()) {
      this.#expire("Your T3 Code sign-in expired. Connect again to keep using Quick Chat.");
      throw new McpAuthError("Your T3 Code sign-in expired.");
    }
    if (!this.client) {
      const srv = await server.discover({ home: this.home, fetch: this.fetchImpl });
      if (srv.origin !== this.cred.origin) throw new server.T3Untrusted("T3 Code moved to a different address. Connect again.");
      this.server = srv;
      this.client = new McpClient({ server: srv, token: this.cred.token, clientInfo: { name: this.clientName, version: this.clientVersion }, fetch: this.fetchImpl });
    }
    return this.client;
  }

  /**
   * Calls a T3 tool. A rejected token ends the sign-in.
   * With `opts.sessionKey`, the call is made only on that sign-in (checked once a client is ready,
   * with no await before the request), for arguments that belong to it, like uploaded attachments.
   */
  async call(name, args = {}, { sessionKey, ...opts } = {}) {
    if (sessionKey !== undefined && this.sessionKey() !== sessionKey) throw new SessionChanged();
    const client = await this.#client();
    if (sessionKey !== undefined && (this.sessionKey() !== sessionKey || client !== this.client)) throw new SessionChanged();
    try {
      return await client.callTool(name, args, opts);
    } catch (err) {
      if (err instanceof McpAuthError) this.#expire("T3 Code ended this sign-in. Connect again.");
      throw err;
    }
  }

  /**
   * Uploads one image for a pending attachment: prepares it with T3, then sends the exact bytes
   * to the signed upload path T3 returned, on T3's own address. Returns T3's attachment reference.
   * Nothing is resent: a failed upload is reported, and the composer can try again.
   */
  async uploadImage({ name, mimeType, bytes }) {
    const session = this.sessionKey();
    const prepared = await this.call("t3_attachment_prepare_upload", { upload: { type: "image", name, mimeType, sizeBytes: bytes.length } }, { resendIfNotExecuted: false, sessionKey: session });
    // The bytes go to the server that prepared the upload, on the same sign-in.
    const srv = this.server;
    if (this.sessionKey() !== session || !srv) throw new SessionChanged();
    const id = prepared?.attachmentId;
    const rel = prepared?.relativeUrl;
    // The upload goes to T3's own origin, never to a host T3's answer names.
    if (typeof id !== "string" || !/^[\w.:-]{1,256}$/.test(id) || typeof rel !== "string" || !/^\/api\/attachments\/upload\/(?!\.{1,2}$)[\w.-]+$/.test(rel)) {
      throw new server.T3Untrusted("T3 Code returned an unexpected upload address.");
    }
    const { status, text } = await server.fetchJson(this.fetchImpl, srv.origin, `${srv.origin}${rel}`, { method: "POST", headers: { "content-type": mimeType }, body: bytes }, { timeoutMs: 60_000, maxBytes: 64 * 1024 });
    if (status !== 204 && status !== 200) throw new server.T3Unavailable(`T3 Code didn't accept ${name} (${status}${text ? `: ${text.slice(0, 120)}` : ""}).`);
    return { type: "image", id, name, mimeType, sizeBytes: bytes.length };
  }

  async #cached(key, fn, { refresh = false } = {}) {
    const hit = this.cache.get(key);
    if (!refresh && hit && hit.at + CACHE_MS > this.now()) return hit.value;
    const value = await fn();
    this.cache.set(key, { at: this.now(), value });
    return value;
  }

  projects(opts) {
    return this.#cached("projects", () => this.call("t3_project_list", { limit: 100 }), opts);
  }

  threads({ projectId, ...opts } = {}) {
    return this.#cached(`threads:${projectId ?? ""}`, () => this.call("t3_thread_list", { ...(projectId ? { projectId } : {}), limit: 50 }), opts);
  }

  capabilities(opts) {
    return this.#cached("capabilities", () => this.call("orchestrator_capabilities", {}), opts);
  }
}

module.exports = { T3Connection, SessionChanged, KeychainLocked, accessFrom, ACCESS_LEVELS, CACHE_MS };
