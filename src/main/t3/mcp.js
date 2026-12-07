"use strict";
// A small MCP client for T3 Code's /mcp endpoint (Streamable HTTP, JSON or SSE responses).
//
// Resending is narrow. A call is sent again only when T3 answered HTTP 404 to our MCP session id,
// which the MCP spec defines as "session terminated": T3 rejects such requests before running
// anything (T3 Code 0.1.13, McpRuntime.selectHttpSession). Even then only read-only tools are
// resent automatically. A write (launching or messaging a thread) is resent only when the
// caller asks for it and passes T3's `clientRequestId`, so a second send can't start a second
// agent. Timeouts, network errors and malformed answers are reported, never resent, because the
// call may already have run.

const { fetchJson, T3Unavailable } = require("./server");

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const CALL_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Tools that only read, so sending one twice is harmless. */
const READ_ONLY_TOOLS = new Set(["t3_environment_read", "orchestrator_capabilities", "t3_project_list", "t3_project_read", "t3_thread_list", "t3_thread_read"]);

class McpAuthError extends Error {
  constructor(message = "T3 Code no longer accepts this sign-in.") {
    super(message);
    this.code = "unauthorized";
  }
}
class McpToolError extends Error {
  constructor(message, code = "tool_error") {
    super(message);
    this.code = code;
  }
}
/** T3 gave an answer that isn't valid MCP. The call may or may not have run. */
class McpProtocolError extends Error {
  constructor(message) {
    super(`T3 Code sent an invalid answer: ${message}`);
    this.code = "protocol_error";
  }
}
/** T3 confirmed it didn't run the call (its MCP session had ended). */
class McpNotExecutedError extends Error {
  constructor() {
    super("T3 Code restarted its connection before this arrived, so nothing was sent. Try again.");
    this.code = "not_executed";
  }
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks one JSON-RPC 2.0 response for request `id`. Returns it or throws McpProtocolError. */
function validateResponse(msg, id) {
  if (!isObject(msg)) throw new McpProtocolError("not a JSON-RPC object");
  if (msg.jsonrpc !== "2.0") throw new McpProtocolError("not JSON-RPC 2.0");
  if (msg.id !== id) throw new McpProtocolError(`answer for request ${JSON.stringify(msg.id)}, expected ${id}`);
  const hasResult = "result" in msg;
  const hasError = "error" in msg;
  if (hasResult === hasError) throw new McpProtocolError("needs exactly one of result or error");
  if (hasError && (!isObject(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== "string")) throw new McpProtocolError("malformed error");
  if (hasResult && !isObject(msg.result)) throw new McpProtocolError("result isn't an object");
  return msg;
}

/**
 * The JSON-RPC response to request `id` from a JSON or text/event-stream body.
 * Server requests and notifications in a stream are skipped; anything else is checked strictly.
 */
function pickResponse(contentType, text, id) {
  const type = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (type === "text/event-stream") {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        throw new McpProtocolError("unreadable event");
      }
      if (isObject(msg) && "method" in msg) continue; // a server request or notification
      return validateResponse(msg, id);
    }
    throw new McpProtocolError("the stream ended without an answer");
  }
  if (type !== "application/json") throw new McpProtocolError(`unexpected content type ${JSON.stringify(type)}`);
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    throw new McpProtocolError("unreadable JSON");
  }
  if (Array.isArray(msg)) throw new McpProtocolError("unexpected batch");
  return validateResponse(msg, id);
}

/** A tool result's data: structuredContent, else the JSON in its first text block. */
function toolValue(result) {
  if (result.content !== undefined && !Array.isArray(result.content)) throw new McpProtocolError("tool content isn't a list");
  if (result.isError !== undefined && typeof result.isError !== "boolean") throw new McpProtocolError("isError isn't a boolean");
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find((c) => isObject(c) && c.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** MCP session ids are visible ASCII (spec: 0x21–0x7E). */
const validSessionId = (s) => typeof s === "string" && s.length > 0 && s.length <= 256 && /^[\x21-\x7e]+$/.test(s);

class McpClient {
  /**
   * @param {{ server: { origin: string, resource: string }, token: string, clientInfo: { name: string, version: string }, fetch?: typeof fetch, timeoutMs?: number }} opts
   */
  constructor({ server, token, clientInfo, fetch: fetchImpl = fetch, timeoutMs = CALL_TIMEOUT_MS }) {
    this.server = server;
    this.clientInfo = clientInfo;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.protocolVersion = PROTOCOL_VERSION;
    this.nextId = 1;
    this.initializing = null;
    // Not enumerable, so it can't end up in a log or an IPC payload by accident.
    Object.defineProperty(this, "token", { value: token, enumerable: false });
  }

  async #post(message, { session = true } = {}) {
    const headers = {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": this.protocolVersion,
    };
    if (session && this.sessionId) headers["mcp-session-id"] = this.sessionId;
    const res = await fetchJson(this.fetch, this.server.origin, this.server.resource, { method: "POST", headers, body: JSON.stringify(message) }, { timeoutMs: this.timeoutMs, maxBytes: MAX_RESPONSE_BYTES });
    if (res.status === 401 || res.status === 403) throw new McpAuthError();
    return res;
  }

  async #initialize() {
    this.sessionId = null;
    this.protocolVersion = PROTOCOL_VERSION;
    const id = this.nextId++;
    const res = await this.#post({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: this.clientInfo } }, { session: false });
    if (res.status !== 200) throw new T3Unavailable(`T3 Code's MCP endpoint didn't start a session (${res.status}).`);
    const msg = pickResponse(res.headers.get("content-type"), res.text, id);
    if (msg.error) throw new T3Unavailable(`T3 Code refused the MCP session: ${msg.error.message}`);
    const version = msg.result.protocolVersion;
    if (!SUPPORTED_VERSIONS.has(version)) throw new McpProtocolError(`unsupported MCP version ${JSON.stringify(version)}`);
    const sid = res.headers.get("mcp-session-id");
    if (sid !== null && !validSessionId(sid)) throw new McpProtocolError("invalid session id");
    this.protocolVersion = version;
    this.sessionId = sid;
    const ack = await this.#post({ jsonrpc: "2.0", method: "notifications/initialized" });
    if (ack.status !== 202 && ack.status !== 200) throw new T3Unavailable(`T3 Code didn't accept the MCP session (${ack.status}).`);
  }

  async #ensureSession() {
    if (this.sessionId) return;
    this.initializing ??= this.#initialize().finally(() => (this.initializing = null));
    await this.initializing;
  }

  /**
   * Calls a tool and returns its data.
   * @param {object} [opts]
   * @param {boolean} [opts.resendIfNotExecuted]  Resend once if T3 confirms the call didn't run.
   *   Defaults to true for read-only tools only. Pass true for a write only with a clientRequestId.
   * Throws McpAuthError, McpToolError, McpProtocolError, McpNotExecutedError or T3Unavailable.
   */
  async callTool(name, args = {}, { resendIfNotExecuted = READ_ONLY_TOOLS.has(name) } = {}) {
    if (resendIfNotExecuted && !READ_ONLY_TOOLS.has(name) && !args.clientRequestId) throw new Error(`${name} may only be resent with a clientRequestId`);
    for (let attempt = 0; ; attempt++) {
      await this.#ensureSession();
      const sentWithSession = Boolean(this.sessionId);
      const id = this.nextId++;
      const res = await this.#post({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      // 404 to a request carrying our session id: the session ended and the call didn't run.
      if (res.status === 404 && sentWithSession) {
        this.sessionId = null;
        if (!resendIfNotExecuted || attempt > 0) throw new McpNotExecutedError();
        continue;
      }
      if (res.status !== 200) throw new McpProtocolError(`HTTP ${res.status}`);
      const msg = pickResponse(res.headers.get("content-type"), res.text, id);
      if (msg.error) throw new McpToolError(msg.error.message || "T3 Code refused the request.", "rpc_error");
      const value = toolValue(msg.result);
      if (msg.result.isError) throw new McpToolError(typeof value === "string" ? value : value?.message ?? "T3 Code refused the request.", value?.code ?? "tool_error");
      return value;
    }
  }

  /** Ends the MCP session. Best effort. */
  async close() {
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = null;
    try {
      await this.fetch(this.server.resource, { method: "DELETE", redirect: "error", headers: { authorization: `Bearer ${this.token}`, "mcp-session-id": sessionId, "mcp-protocol-version": this.protocolVersion }, signal: AbortSignal.timeout(2000) });
    } catch {}
  }
}

module.exports = { McpClient, McpAuthError, McpToolError, McpProtocolError, McpNotExecutedError, pickResponse, validateResponse, toolValue, PROTOCOL_VERSION, READ_ONLY_TOOLS };
