"use strict";
// Finds the local T3 Code server and checks its OAuth metadata before anything is sent to it.
//
// T3 writes its address to <T3 home>/userdata/server-runtime.json. We only talk to it over
// http on a loopback address (127.0.0.1, localhost or [::1]), and only if the server's OAuth
// metadata names that same origin for every endpoint. Requests never follow redirects.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const METADATA_TIMEOUT_MS = 3000;
const MAX_METADATA_BYTES = 64 * 1024;

class T3Unavailable extends Error {
  constructor(message) {
    super(message);
    this.code = "t3_unavailable";
  }
}
class T3Untrusted extends Error {
  constructor(message) {
    super(message);
    this.code = "t3_untrusted";
  }
}

/** T3 Code's home folder, as T3 itself resolves it. */
function t3Home(env = process.env, home = os.homedir()) {
  return env.T3CODE_HOME || path.join(home, ".t3");
}

/** The origin string if `value` is a plain http loopback origin, else null. */
function loopbackOrigin(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname) || url.username || url.password) return null;
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return url.origin;
}

/** True if `value` is exactly `origin` + `pathname`. */
function isEndpoint(value, origin, pathname) {
  try {
    const url = new URL(String(value));
    return url.origin === origin && url.pathname === pathname && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** fetch for T3: same origin only, no redirects, a timeout and a size cap on the body. */
async function fetchJson(fetchImpl, origin, url, init = {}, { timeoutMs = METADATA_TIMEOUT_MS, maxBytes = MAX_METADATA_BYTES } = {}) {
  if (new URL(url).origin !== origin) throw new T3Untrusted(`Refusing to contact ${new URL(url).origin}; T3 Code is at ${origin}.`);
  let res;
  try {
    res = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new T3Unavailable(err?.name === "TimeoutError" ? "T3 Code didn't answer in time." : "T3 Code isn't running.");
  }
  let text;
  try {
    text = await readCapped(res, maxBytes);
  } catch (err) {
    if (err instanceof T3Untrusted) throw err;
    throw new T3Unavailable("T3 Code's answer was cut off.");
  }
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, headers: res.headers, body, text };
}

/** Reads the body, stopping as soon as it passes `maxBytes`, so an oversized answer is never buffered. */
async function readCapped(res, maxBytes) {
  const tooBig = () => new T3Untrusted("T3 Code sent an unexpectedly large response.");
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooBig();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Reads where T3 runs and verifies its OAuth metadata.
 * @returns {Promise<{origin, issuer, resource, authorizationEndpoint, tokenEndpoint, registrationEndpoint, revocationEndpoint, serverVersion}>}
 */
async function discover({ home = t3Home(), fetch: fetchImpl = fetch, readFile = fs.readFileSync } = {}) {
  let runtime;
  try {
    runtime = JSON.parse(readFile(path.join(home, "userdata", "server-runtime.json"), "utf8"));
  } catch {
    throw new T3Unavailable("T3 Code isn't running.");
  }
  const origin = loopbackOrigin(runtime?.origin);
  if (!origin) throw new T3Untrusted("T3 Code's address isn't on this Mac (loopback http), so Agent PokePets won't connect to it.");

  const { status, body: meta } = await fetchJson(fetchImpl, origin, `${origin}/.well-known/oauth-authorization-server`, { headers: { accept: "application/json" } });
  if (status !== 200 || !meta) throw new T3Unavailable("This T3 Code version doesn't offer app sign-in.");
  const checks = [
    [meta.issuer === origin, "issuer"],
    [isEndpoint(meta.authorization_endpoint, origin, "/oauth/mcp/authorize"), "authorization endpoint"],
    [isEndpoint(meta.token_endpoint, origin, "/oauth/mcp/token"), "token endpoint"],
    [isEndpoint(meta.registration_endpoint, origin, "/oauth/mcp/register"), "registration endpoint"],
    [isEndpoint(meta.revocation_endpoint, origin, "/oauth/mcp/revoke"), "revocation endpoint"],
    [Array.isArray(meta.code_challenge_methods_supported) && meta.code_challenge_methods_supported.includes("S256"), "PKCE S256"],
  ];
  const bad = checks.filter(([ok]) => !ok).map(([, what]) => what);
  if (bad.length) throw new T3Untrusted(`T3 Code's sign-in metadata doesn't match its address (${bad.join(", ")}).`);

  const { body: resource } = await fetchJson(fetchImpl, origin, `${origin}/.well-known/oauth-protected-resource/mcp`, { headers: { accept: "application/json" } });
  if (resource?.resource !== `${origin}/mcp` || !Array.isArray(resource.authorization_servers) || !resource.authorization_servers.includes(origin)) {
    throw new T3Untrusted("T3 Code's MCP endpoint doesn't match its address.");
  }
  return {
    origin,
    issuer: origin,
    resource: `${origin}/mcp`,
    authorizationEndpoint: meta.authorization_endpoint,
    tokenEndpoint: meta.token_endpoint,
    registrationEndpoint: meta.registration_endpoint,
    revocationEndpoint: meta.revocation_endpoint,
    serverVersion: typeof runtime.serverVersion === "string" ? runtime.serverVersion : null,
  };
}

/** T3's environment id, used to notice a different T3 install. Null if unreadable. */
function environmentId({ home = t3Home(), readFile = fs.readFileSync } = {}) {
  try {
    const id = readFile(path.join(home, "userdata", "environment-id"), "utf8").trim();
    return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

module.exports = { discover, environmentId, t3Home, loopbackOrigin, isEndpoint, fetchJson, T3Unavailable, T3Untrusted };
