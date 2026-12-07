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
const ACCESS_LEVELS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];

/** The access level T3 granted, from the token's scope and T3's runtime-mode ceiling. */
function accessFrom(scope, runtimeMode) {
  const scopes = new Set(String(scope ?? "").split(/\s+/).filter(Boolean));
  if (!scopes.has("orchestration:operate")) return "read-only";
  if (ACCESS_LEVELS.includes(runtimeMode)) return runtimeMode;
  return scopes.has("settings:write") ? "full-access" : null;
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

  /** Loads a stored sign-in. No network: its address is checked against T3 when it's first used. */
  init() {
    const cred = this.store.load({ environmentId: server.environmentId({ home: this.home }) });
    if (!cred) return;
    if (cred.expiresAt <= this.now()) {
      this.store.clear();
      this.#set({ status: "expired", error: "Your T3 Code sign-in expired. Connect again to keep using Quick Chat." });
      return;
    }
    this.#set({ status: "connected", cred });
  }

  /** What Settings may see. Never includes the token. */
  view() {
    if (this.status === "connected" && this.cred && this.cred.expiresAt <= this.now()) this.#expire("Your T3 Code sign-in expired. Connect again to keep using Quick Chat.");
    return {
      status: this.status,
      error: this.error,
      access: this.cred?.access ?? null,
      expiresAt: this.cred?.expiresAt ?? null,
      label: this.cred?.label ?? null,
      origin: this.cred?.origin ?? null,
    };
  }

  /** Starts a sign-in, or returns the one in progress. Resolves when it ends. */
  connect() {
    if (this.signIn) return this.signIn.promise;
    const run = async () => {
      this.#set({ status: "connecting", error: null });
      const srv = await server.discover({ home: this.home, fetch: this.fetchImpl });
      if (this.signIn.cancelled) throw Object.assign(new Error("Sign-in cancelled."), { code: "cancelled" });
      const flow = oauth.startSignIn(srv, { clientName: this.clientName, openExternal: this.openExternal, fetch: this.fetchImpl, now: this.now, ...(this.signInTimeoutMs ? { timeoutMs: this.signInTimeoutMs } : {}) });
      this.signIn.cancel = flow.cancel;
      const issued = await flow.done;
      // Check the token works and learn what it allows before storing it.
      const client = new McpClient({ server: srv, token: issued.token, clientInfo: { name: this.clientName, version: this.clientVersion }, fetch: this.fetchImpl });
      let env, caps;
      try {
        env = await client.callTool("t3_environment_read", {});
        caps = await client.callTool("orchestrator_capabilities", {});
      } catch (err) {
        await oauth.revoke(srv, issued.token, { fetch: this.fetchImpl }).catch(() => {});
        throw err;
      }
      const expectedEnv = server.environmentId({ home: this.home });
      if (expectedEnv && env?.environmentId !== expectedEnv) {
        await oauth.revoke(srv, issued.token, { fetch: this.fetchImpl }).catch(() => {});
        throw new server.T3Untrusted("The server that answered isn't the T3 Code install on this Mac.");
      }
      const cred = { token: issued.token, expiresAt: issued.expiresAt, scope: issued.scope, access: accessFrom(issued.scope, caps?.runtimeMode), origin: srv.origin, environmentId: env?.environmentId ?? null, label: env?.label ?? null };
      this.store.save(cred);
      await this.client?.close();
      this.cache.clear();
      this.#set({ status: "connected", error: null, cred, server: srv, client });
    };
    const promise = run()
      .catch((err) => {
        // A failed or cancelled sign-in leaves an existing, valid one in place.
        const keep = Boolean(this.cred && this.cred.expiresAt > this.now());
        const cancelled = err.code === "cancelled";
        this.#set({ status: keep ? "connected" : cancelled ? "signed-out" : "error", error: cancelled ? null : err.message });
        if (!cancelled) throw err;
      })
      .finally(() => (this.signIn = null));
    this.signIn = { promise, cancelled: false };
    this.signIn.cancel = () => (this.signIn.cancelled = true);
    return promise;
  }

  cancelConnect() {
    this.signIn?.cancel();
  }

  /** Signs out: revokes the session on T3 (best effort) and deletes the stored sign-in. */
  async disconnect() {
    this.cancelConnect();
    const { cred } = this;
    let revoked = !cred;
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
    this.#set({ status: "signed-out", cred: null, client: null, error: revoked ? null : "Signed out here. T3 Code wasn't reachable, so the session ends when it expires, or remove it in T3's Settings → Sharing & access." });
    return { revoked };
  }

  #expire(message) {
    this.store.clear();
    this.cache.clear();
    this.#set({ status: "expired", cred: null, client: null, error: message });
  }

  async #client() {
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

  /** Calls a T3 tool. A rejected token ends the sign-in. */
  async call(name, args = {}) {
    const client = await this.#client();
    try {
      return await client.callTool(name, args);
    } catch (err) {
      if (err instanceof McpAuthError) this.#expire("T3 Code ended this sign-in. Connect again.");
      throw err;
    }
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

module.exports = { T3Connection, accessFrom, ACCESS_LEVELS, CACHE_MS };
