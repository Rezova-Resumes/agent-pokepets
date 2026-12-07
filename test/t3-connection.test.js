"use strict";
// T3 Code sign-in, sign-out and MCP calls against a fake T3 server. No real T3, browser or Keychain.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const { startFakeT3, testCipher } = require("./fixtures/fake-t3");
const { T3Connection, accessFrom } = require("../src/main/t3/connection");
const { CredentialStore } = require("../src/main/t3/credentials");
const { discover, loopbackOrigin } = require("../src/main/t3/server");
const { startSignIn } = require("../src/main/t3/oauth");
const { pickResponse } = require("../src/main/t3/mcp");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-t3-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

async function setup(opts = {}) {
  const t3 = await startFakeT3(opts);
  const file = path.join(tmp, `cred-${n++}.bin`);
  const store = new CredentialStore({ file, service: "com.example.test", cipher: opts.cipher ?? testCipher() });
  const opened = [];
  const conn = new T3Connection({
    store,
    clientName: "Agent PokePets Test",
    clientVersion: "0.0.0",
    home: t3.home,
    openExternal: opts.openExternal ?? (async (url) => (opened.push(url), t3.browser(url))),
    signInTimeoutMs: opts.signInTimeoutMs,
    now: opts.now,
  });
  return { t3, store, file, conn, opened, done: () => t3.close() };
}

const listening = (port) =>
  new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

test("sign-in: registers, uses PKCE S256 and state, stores the token encrypted, never exposes it", async () => {
  const s = await setup();
  try {
    await s.conn.connect();
    const v = s.conn.view();
    assert.equal(v.status, "connected");
    assert.equal(v.access, "approval-required");
    assert.equal(v.label, "Fake Mac");
    assert.ok(v.expiresAt > Date.now() + 29 * 24 * 3600e3);
    assert.equal(JSON.stringify(v).includes("tok_"), false, "the view has no token");

    const [reg] = s.t3.state.registrations;
    assert.equal(reg.client_name, "Agent PokePets Test");
    assert.deepEqual(reg.redirect_uris, ["http://127.0.0.1/oauth/callback"]);
    const [auth] = s.t3.state.authorizeRequests;
    assert.equal(auth.code_challenge_method, "S256");
    assert.match(auth.code_challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.match(auth.state, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(auth.resource, `${s.t3.origin}/mcp`);
    assert.match(auth.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    assert.equal(auth.scope, undefined, "the app never asks for an access level");
    assert.equal(s.opened.length, 1);
    assert.ok(s.opened[0].startsWith(`${s.t3.origin}/oauth/mcp/authorize?`));

    const raw = fs.readFileSync(s.file);
    const token = [...s.t3.state.tokens.keys()][0];
    assert.equal(raw.includes(token), false, "the token isn't stored in plain text");
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);

    // The callback listener is gone once the sign-in is done.
    const port = Number(new URL(auth.redirect_uri).port);
    assert.equal(await listening(port), false);

    // A fresh start loads the stored sign-in without contacting T3.
    const before = s.t3.state.toolCalls.length;
    const again = new T3Connection({ store: s.store, clientName: "x", clientVersion: "0", home: s.t3.home, openExternal: async () => assert.fail("no sign-in") });
    again.init();
    assert.equal(again.view().status, "connected");
    assert.equal(s.t3.state.toolCalls.length, before);
  } finally {
    await s.done();
  }
});

test("the granted access level comes from T3, including read-only and full access", async () => {
  for (const access of ["read-only", "auto", "full-access"]) {
    const s = await setup({ access });
    try {
      s.t3.state.access = access;
      await s.conn.connect();
      assert.equal(s.conn.view().access, access);
    } finally {
      await s.done();
    }
  }
  assert.equal(accessFrom("orchestration:read", "auto"), "read-only");
  assert.equal(accessFrom("orchestration:read orchestration:operate", "auto-accept-edits"), "auto-accept-edits");
});

test("a declined sign-in stores nothing", async () => {
  const s = await setup();
  try {
    s.t3.state.approval = "deny";
    await assert.rejects(s.conn.connect(), /declined/);
    assert.equal(s.conn.view().status, "error");
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    await s.done();
  }
});

test("callbacks with the wrong state, issuer, path or host are refused and don't end the sign-in", async () => {
  const s = await setup({
    openExternal: async (url) => {
      const r = await fetch(url, { redirect: "manual" });
      const good = new URL(r.headers.get("location"));
      const port = good.port;
      const variant = (fn) => {
        const u = new URL(good);
        fn(u);
        return u;
      };
      const forged = [
        variant((u) => u.searchParams.set("state", "x".repeat(43))),
        variant((u) => u.searchParams.delete("state")),
        variant((u) => u.searchParams.set("iss", "http://127.0.0.1:1")),
        variant((u) => u.searchParams.delete("iss")),
        variant((u) => (u.pathname = "/other")),
      ];
      for (const u of forged) {
        const res = await fetch(u);
        assert.ok(res.status >= 400, `${u} → ${res.status}`);
      }
      // A different Host header (DNS rebinding) is refused too.
      const rebinding = await new Promise((resolve) => {
        const sock = net.connect(Number(port), "127.0.0.1", () => sock.write(`GET ${good.pathname}${good.search} HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`));
        let data = "";
        sock.on("data", (d) => (data += d));
        sock.on("end", () => resolve(data));
      });
      assert.match(rebinding, /^HTTP\/1\.1 404/);
      assert.equal(s.t3.state.tokenRequests.length, 0, "no code was exchanged for a forged callback");
      await fetch(good);
    },
  });
  try {
    await s.conn.connect();
    assert.equal(s.conn.view().status, "connected");
    assert.equal(s.t3.state.tokenRequests.length, 1);
  } finally {
    await s.done();
  }
});

test("sign-in can be cancelled or time out, and the listener closes", async () => {
  let port;
  const s = await setup({
    signInTimeoutMs: 300,
    openExternal: async (url) => {
      port = Number(new URL(new URL(url).searchParams.get("redirect_uri")).port);
    },
  });
  try {
    await assert.rejects(s.conn.connect(), /timed out/);
    assert.equal(await listening(port), false);
    const p = s.conn.connect();
    await new Promise((r) => setTimeout(r, 100));
    s.conn.cancelConnect();
    await p;
    assert.equal(s.conn.view().status, "signed-out");
    assert.equal(await listening(port), false);
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    await s.done();
  }
});

test("cancelling before the approval page opens never opens it", async () => {
  const s = await setup();
  try {
    const p = s.conn.connect();
    s.conn.cancelConnect();
    await p;
    assert.equal(s.opened.length, 0);
    assert.equal(s.conn.view().status, "signed-out");
  } finally {
    await s.done();
  }
});

test("only one sign-in runs at a time", async () => {
  const s = await setup();
  try {
    const a = s.conn.connect();
    const b = s.conn.connect();
    assert.equal(a, b);
    await a;
    assert.equal(s.opened.length, 1);
  } finally {
    await s.done();
  }
});

test("T3 must be on loopback http, and its metadata must match its address", async () => {
  for (const bad of ["http://0.0.0.0:3773", "http://192.168.1.5:3773", "https://127.0.0.1:3773", "http://user:pw@127.0.0.1:3773", "http://127.0.0.1:3773/x", "http://127.0.0.1", "http://example.com:3773"]) {
    assert.equal(loopbackOrigin(bad), null, bad);
  }
  for (const ok of ["http://127.0.0.1:3773", "http://localhost:3773", "http://[::1]:3773"]) assert.ok(loopbackOrigin(ok), ok);

  const t3 = await startFakeT3();
  try {
    t3.writeRuntime("http://10.0.0.2:3773");
    await assert.rejects(discover({ home: t3.home }), /isn't on this Mac/);
    t3.writeRuntime();
    const good = await discover({ home: t3.home });
    assert.equal(good.origin, t3.origin);
    for (const [key, value] of [
      ["issuer", "http://127.0.0.1:1"],
      ["token_endpoint", "https://evil.example/oauth/mcp/token"],
      ["authorization_endpoint", `${t3.origin}/elsewhere`],
      ["code_challenge_methods_supported", ["plain"]],
    ]) {
      const meta = { issuer: t3.origin, authorization_endpoint: `${t3.origin}/oauth/mcp/authorize`, token_endpoint: `${t3.origin}/oauth/mcp/token`, registration_endpoint: `${t3.origin}/oauth/mcp/register`, revocation_endpoint: `${t3.origin}/oauth/mcp/revoke`, code_challenge_methods_supported: ["S256"] };
      t3.state.metadata = { ...meta, [key]: value };
      await assert.rejects(discover({ home: t3.home }), /doesn't match/, key);
    }
  } finally {
    await t3.close();
  }
  await assert.rejects(discover({ home: path.join(tmp, "nowhere") }), /isn't running/);
});

test("a sign-in from a different T3 install is refused and revoked", async () => {
  const s = await setup();
  try {
    fs.writeFileSync(path.join(s.t3.home, "userdata", "environment-id"), "99999999-0000-0000-0000-000000000000\n");
    await assert.rejects(s.conn.connect(), /isn't the T3 Code install/);
    assert.equal(s.t3.state.revoked.size, 1);
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    await s.done();
  }
});

test("disconnect revokes the token on T3 and deletes it here", async () => {
  const s = await setup();
  try {
    await s.conn.connect();
    const token = [...s.t3.state.tokens.keys()][0];
    const r = await s.conn.disconnect();
    assert.deepEqual(r, { revoked: true });
    assert.ok(s.t3.state.revoked.has(token));
    assert.equal(fs.existsSync(s.file), false);
    assert.equal(s.conn.view().status, "signed-out");
    await assert.rejects(s.conn.projects(), /Connect T3 Code/);
  } finally {
    await s.done();
  }
});

test("disconnect still signs out here when T3 isn't reachable", async () => {
  const s = await setup();
  await s.conn.connect();
  await s.done();
  const r = await s.conn.disconnect();
  assert.deepEqual(r, { revoked: false });
  assert.equal(fs.existsSync(s.file), false);
  assert.equal(s.conn.view().status, "signed-out");
  assert.match(s.conn.view().error, /wasn't reachable/);
});

test("lookups are cached for 10 minutes; refresh bypasses the cache", async () => {
  let now = Date.now();
  const s = await setup({ now: () => now });
  try {
    await s.conn.connect();
    const calls = () => s.t3.state.toolCalls.filter((c) => c.name === "t3_project_list").length;
    assert.deepEqual((await s.conn.projects()).projects[0].title, "Demo");
    await s.conn.projects();
    assert.equal(calls(), 1);
    await s.conn.projects({ refresh: true });
    assert.equal(calls(), 2);
    now += 10 * 60 * 1000 + 1;
    await s.conn.projects();
    assert.equal(calls(), 3);
    assert.equal((await s.conn.threads({ projectId: "p9" })).threads[0].projectId, "p9");
    assert.equal((await s.conn.capabilities()).providers[0].providerInstanceId, "codex");
  } finally {
    await s.done();
  }
});

test("an unknown MCP session is re-initialized once; SSE answers are read", async () => {
  const s = await setup({ sse: true });
  try {
    await s.conn.connect();
    const inits = s.t3.state.initializeCount;
    s.t3.dropSessions();
    await s.conn.projects({ refresh: true });
    assert.equal(s.t3.state.initializeCount, inits + 1);
  } finally {
    await s.done();
  }
  assert.deepEqual(pickResponse("text/event-stream", ': ping\n\ndata: {"jsonrpc":"2.0","id":7,"result":{}}\n\n', 7), { jsonrpc: "2.0", id: 7, result: {} });
  assert.equal(pickResponse("text/event-stream", 'data: {"id":6}\n\n', 7), null);
});

test("a token T3 rejects ends the sign-in", async () => {
  const s = await setup();
  try {
    await s.conn.connect();
    for (const t of s.t3.state.tokens.keys()) s.t3.state.revoked.add(t);
    await assert.rejects(s.conn.projects({ refresh: true }), /no longer accepts/);
    assert.equal(s.conn.view().status, "expired");
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    await s.done();
  }
});

test("an expired sign-in is dropped without contacting T3", async () => {
  let now = Date.now();
  const s = await setup({ now: () => now });
  try {
    await s.conn.connect();
    now += 31 * 24 * 3600e3;
    assert.equal(s.conn.view().status, "expired");
    assert.equal(fs.existsSync(s.file), false);
    const calls = s.t3.state.toolCalls.length;
    await assert.rejects(s.conn.projects(), /Connect T3 Code/);
    assert.equal(s.t3.state.toolCalls.length, calls);
  } finally {
    await s.done();
  }
});

test("stored sign-ins are ignored by another profile, another T3 install, or without the Keychain", async () => {
  const s = await setup();
  try {
    await s.conn.connect();
    const envId = fs.readFileSync(path.join(s.t3.home, "userdata", "environment-id"), "utf8").trim();
    assert.ok(s.store.load({ environmentId: envId }));
    assert.equal(new CredentialStore({ file: s.file, service: "com.example.other", cipher: testCipher() }).load({ environmentId: envId }), null);
    assert.equal(s.store.load({ environmentId: "99999999-0000-0000-0000-000000000000" }), null);
    assert.equal(new CredentialStore({ file: s.file, service: "com.example.test", cipher: testCipher(false) }).load({ environmentId: envId }), null);
    assert.throws(() => new CredentialStore({ file: path.join(tmp, "x.bin"), service: "s", cipher: testCipher(false) }).save({ token: "t", origin: "o" }), /Keychain/);
  } finally {
    await s.done();
  }
});

test("a failed new sign-in keeps the existing one", async () => {
  const s = await setup();
  try {
    await s.conn.connect();
    s.t3.state.approval = "deny";
    await assert.rejects(s.conn.connect());
    assert.equal(s.conn.view().status, "connected");
    assert.ok(fs.existsSync(s.file));
  } finally {
    await s.done();
  }
});

test("startSignIn never contacts another origin", async () => {
  const srv = { origin: "http://127.0.0.1:9", issuer: "http://127.0.0.1:9", resource: "http://127.0.0.1:9/mcp", registrationEndpoint: "http://evil.example/register", authorizationEndpoint: "http://127.0.0.1:9/oauth/mcp/authorize", tokenEndpoint: "http://127.0.0.1:9/t", revocationEndpoint: "http://127.0.0.1:9/r" };
  const seen = [];
  const flow = startSignIn(srv, { clientName: "x", openExternal: async () => assert.fail("must not open"), fetch: async (u) => (seen.push(u), assert.fail("must not fetch")) });
  await assert.rejects(flow.done, /Refusing to contact http:\/\/evil\.example/);
  assert.deepEqual(seen, []);
});
