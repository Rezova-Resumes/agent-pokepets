"use strict";
// Signs in to T3 Code with OAuth 2.1: dynamic client registration, PKCE (S256), a state check,
// the RFC 9207 issuer check and a one-time loopback redirect (RFC 8252).
//
// The access level is chosen by you on T3's approval page; this app never asks for one, so it
// can't escalate itself. The token lives only in the main process and is never logged.

const crypto = require("node:crypto");
const http = require("node:http");
const { fetchJson, T3Untrusted } = require("./server");

const CALLBACK_PATH = "/oauth/callback";
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

class SignInError extends Error {
  constructor(message, code = "sign_in_failed") {
    super(message);
    this.code = code;
  }
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** A PKCE verifier (43 chars, 256 bits) and its S256 challenge. */
function pkcePair(random = crypto.randomBytes) {
  const verifier = b64url(random(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const PAGE = (title, text) =>
  `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${title}</title>` +
  `<body style="font:15px -apple-system,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0">` +
  `<main style="max-width:420px;text-align:center"><h1 style="font-size:20px">${title}</h1><p>${text}</p></main>`;

/** Registers this app with T3. Client ids are signed by T3 and carry no secret. */
async function register(server, { clientName, fetch: fetchImpl }) {
  const { status, body } = await fetchJson(fetchImpl, server.origin, server.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    // T3 ignores the port of loopback redirects, so one registration fits any callback port.
    body: JSON.stringify({ client_name: clientName, redirect_uris: [`http://127.0.0.1${CALLBACK_PATH}`], token_endpoint_auth_method: "none" }),
  });
  if (status !== 201 && status !== 200) throw new SignInError(body?.error_description || `T3 Code refused the app registration (${status}).`);
  if (typeof body?.client_id !== "string" || !body.client_id) throw new SignInError("T3 Code didn't return a client id.");
  return body.client_id;
}

/**
 * Starts a sign-in. Opens T3's approval page with `openExternal` and waits for the redirect.
 * @returns {{ done: Promise<{ token, expiresAt, scope }>, cancel(): void, port: Promise<number> }}
 */
function startSignIn(server, { clientName, openExternal, fetch: fetchImpl = fetch, timeoutMs = SIGN_IN_TIMEOUT_MS, random = crypto.randomBytes, now = Date.now }) {
  const { verifier, challenge } = pkcePair(random);
  const state = b64url(random(32));
  let finish;
  const done = new Promise((resolve, reject) => (finish = { resolve, reject }));
  let settled = false;
  let timer = null;
  let redirectUri = null;
  let clientId = null;

  const srv = http.createServer((req, res) => {
    const send = (status, title, text) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
      res.end(PAGE(title, text));
    };
    const url = new URL(req.url, "http://127.0.0.1");
    // Only our exact callback on our exact host:port. Anything else gets a 404 and is ignored,
    // so a stray or forged request can't end the sign-in.
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH || req.headers.host !== `127.0.0.1:${srv.address()?.port}` || settled) {
      return send(404, "Not found", "");
    }
    const p = url.searchParams;
    if (!sameSecret(p.get("state"), state)) return send(400, "Sign-in link expired", "Start the sign-in again from Agent PokePets.");
    if (p.get("iss") !== server.issuer) return send(400, "Sign-in failed", "The approval came from a different server.");
    if (p.get("error")) {
      const denied = p.get("error") === "access_denied";
      send(200, denied ? "Sign-in cancelled" : "Sign-in failed", "You can close this tab.");
      return fail(new SignInError(denied ? "You declined the sign-in in T3 Code." : `T3 Code: ${p.get("error_description") || p.get("error")}`, denied ? "access_denied" : "sign_in_failed"));
    }
    const code = p.get("code");
    if (!code) return send(400, "Sign-in failed", "The approval had no code.");
    settled = true;
    send(200, "Agent PokePets is connected", "You can close this tab and go back to your desktop pet.");
    exchange(code).then(succeed, fail);
  });
  srv.on("clientError", (_err, sock) => sock.destroy());

  const close = () => {
    clearTimeout(timer);
    srv.closeAllConnections?.();
    srv.close();
  };
  const succeed = (v) => {
    settled = true;
    close();
    finish.resolve(v);
  };
  const fail = (err) => {
    settled = true;
    close();
    finish.reject(err);
  };

  async function exchange(code) {
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: server.resource });
    const { status, body } = await fetchJson(fetchImpl, server.origin, server.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    if (status !== 200) throw new SignInError(body?.error_description || `T3 Code refused the sign-in (${status}).`);
    if (body?.token_type !== "Bearer" || typeof body.access_token !== "string" || !body.access_token || !Number.isFinite(body.expires_in)) {
      throw new SignInError("T3 Code returned an unexpected token.");
    }
    return { token: body.access_token, expiresAt: now() + body.expires_in * 1000, scope: typeof body.scope === "string" ? body.scope : "" };
  }

  const port = new Promise((resolve, reject) => {
    srv.once("error", (err) => {
      reject(err);
      fail(new SignInError(`Couldn't start the sign-in listener: ${err.message}`));
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv.address().port));
  });

  port
    .then(async (p) => {
      redirectUri = `http://127.0.0.1:${p}${CALLBACK_PATH}`;
      clientId = await register(server, { clientName, fetch: fetchImpl });
      if (settled) return;
      const url = new URL(server.authorizationEndpoint);
      for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state, resource: server.resource })) url.searchParams.set(k, v);
      if (url.origin !== server.origin) throw new T3Untrusted("The approval page isn't on T3 Code's address.");
      timer = setTimeout(() => fail(new SignInError("The sign-in timed out. Start it again when you're ready.", "timeout")), timeoutMs);
      await openExternal(url.toString());
    })
    .catch((err) => !settled && fail(err instanceof SignInError || err?.code ? err : new SignInError(err.message)));

  return {
    done,
    port,
    cancel: () => !settled && fail(new SignInError("Sign-in cancelled.", "cancelled")),
  };
}

/** Ends the session on T3's side (RFC 7009). */
async function revoke(server, token, { fetch: fetchImpl = fetch } = {}) {
  const { status } = await fetchJson(fetchImpl, server.origin, server.revocationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
  });
  if (status !== 200) throw new SignInError(`T3 Code didn't confirm the sign-out (${status}).`);
}

module.exports = { startSignIn, revoke, register, pkcePair, CALLBACK_PATH, SignInError };
