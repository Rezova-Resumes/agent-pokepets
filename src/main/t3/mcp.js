"use strict";
// A small MCP client for T3 Code's /mcp endpoint (Streamable HTTP, JSON or SSE responses).
//
// Retries are deliberately narrow: a call is repeated only when T3 says the MCP session is
// unknown (HTTP 404), which means the call never ran. Timeouts and network errors are reported,
// not retried, because a tool like t3_thread_launch may already have run.

const { fetchJson, T3Unavailable } = require("./server");

const PROTOCOL_VERSION = "2025-06-18";
const CALL_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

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

/** The JSON-RPC message with `id` from a JSON or text/event-stream body. */
function pickResponse(contentType, text, id) {
  if (/^text\/event-stream/i.test(contentType ?? "")) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        if (msg?.id === id) return msg;
      } catch {}
    }
    return null;
  }
  try {
    const msg = JSON.parse(text);
    return Array.isArray(msg) ? msg.find((m) => m?.id === id) ?? null : msg;
  } catch {
    return null;
  }
}

/** A tool result's data: structuredContent, else the JSON in its first text block. */
function toolValue(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = result?.content?.find?.((c) => c?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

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
      "mcp-protocol-version": PROTOCOL_VERSION,
    };
    if (session && this.sessionId) headers["mcp-session-id"] = this.sessionId;
    const res = await fetchJson(this.fetch, this.server.origin, this.server.resource, { method: "POST", headers, body: JSON.stringify(message) }, { timeoutMs: this.timeoutMs, maxBytes: MAX_RESPONSE_BYTES });
    if (res.status === 401 || res.status === 403) throw new McpAuthError();
    return res;
  }

  async #initialize() {
    this.sessionId = null;
    const id = this.nextId++;
    const res = await this.#post(
      { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: this.clientInfo } },
      { session: false },
    );
    const msg = pickResponse(res.headers.get("content-type"), res.text, id);
    if (res.status !== 200 || !msg?.result) throw new T3Unavailable(`T3 Code's MCP endpoint didn't start a session (${res.status}).`);
    this.sessionId = res.headers.get("mcp-session-id");
    await this.#post({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async #ensureSession() {
    if (this.sessionId) return;
    this.initializing ??= this.#initialize().finally(() => (this.initializing = null));
    await this.initializing;
  }

  /** Calls a tool and returns its data. Throws McpAuthError, McpToolError or T3Unavailable. */
  async callTool(name, args = {}) {
    for (let attempt = 0; ; attempt++) {
      await this.#ensureSession();
      const id = this.nextId++;
      const res = await this.#post({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      // Unknown session: the call wasn't run, so starting a new session and sending it again is safe.
      if (res.status === 404 && attempt === 0) {
        this.sessionId = null;
        continue;
      }
      const msg = pickResponse(res.headers.get("content-type"), res.text, id);
      if (!msg) throw new T3Unavailable(`T3 Code returned an unreadable answer (${res.status}).`);
      if (msg.error) throw new McpToolError(String(msg.error.message ?? "T3 Code refused the request."), "rpc_error");
      if (msg.result?.isError) {
        const v = toolValue(msg.result);
        throw new McpToolError(typeof v === "string" ? v : v?.message ?? "T3 Code refused the request.", v?.code ?? "tool_error");
      }
      return toolValue(msg.result);
    }
  }

  /** Ends the MCP session. Best effort. */
  async close() {
    if (!this.sessionId) return;
    try {
      await this.fetch(this.server.resource, { method: "DELETE", redirect: "error", headers: { authorization: `Bearer ${this.token}`, "mcp-session-id": this.sessionId, "mcp-protocol-version": PROTOCOL_VERSION }, signal: AbortSignal.timeout(2000) });
    } catch {}
    this.sessionId = null;
  }
}

module.exports = { McpClient, McpAuthError, McpToolError, pickResponse, toolValue, PROTOCOL_VERSION };
