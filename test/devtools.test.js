// The DevTools evaluate helper used by verify-upgrade and the release smoke test.
// A fake WebSocket stands in for the page, so each DevTools reply shape is tested directly.
import test from "node:test";
import assert from "node:assert/strict";
import { DevToolsError, evalIn, evalWhenReady } from "../scripts/lib/devtools.mjs";

/** A WebSocket double: `script` maps the request to what the "page" does, one call per connection. */
function fakeSocket(scripts) {
  const opened = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.closed = false;
      opened.push(this);
      const script = scripts[Math.min(opened.length - 1, scripts.length - 1)];
      if (script === "throw") throw new Error("ECONNREFUSED");
      setTimeout(() => (script === "error" ? this.onerror?.({}) : this.onopen?.()), 0);
      this.script = script;
    }
    send(raw) {
      this.sent = JSON.parse(raw);
      const reply = this.script;
      setTimeout(() => {
        if (reply === "silent") return;
        if (reply === "close") return this.onclose?.({});
        for (const r of [].concat(reply)) this.onmessage?.({ data: typeof r === "string" ? r : JSON.stringify(r) });
      }, 0);
    }
    close() {
      this.closed = true;
    }
  }
  return { WebSocketImpl: FakeWS, opened };
}

const value = (v) => ({ id: 1, result: { result: { type: typeof v, value: v } } });
const cdpError = (message) => ({ id: 1, error: { code: -32000, message } });

test("evalIn sends one Runtime.evaluate and resolves with the value", async () => {
  const ws = fakeSocket([value({ ok: 1 })]);
  assert.deepEqual(await evalIn("ws://x", "1+1", { WebSocketImpl: ws.WebSocketImpl }), { ok: 1 });
  assert.equal(ws.opened[0].sent.method, "Runtime.evaluate");
  assert.deepEqual(ws.opened[0].sent.params, { expression: "1+1", awaitPromise: true, returnByValue: true });
  assert.equal(ws.opened[0].closed, true);
});

test("evalIn ignores replies to other ids and events", async () => {
  const ws = fakeSocket([[{ method: "Runtime.consoleAPICalled", params: {} }, { id: 7, result: {} }, value(3)]]);
  assert.equal(await evalIn("ws://x", "3", { WebSocketImpl: ws.WebSocketImpl }), 3);
});

test("a DevTools protocol error rejects (transient) instead of crashing the script", async () => {
  // The intermittent verify-upgrade failure: a reply with `error` and no `result` used to throw a
  // TypeError inside onmessage, which nothing caught.
  const ws = fakeSocket([cdpError("Cannot find context with specified id")]);
  const err = await evalIn("ws://x", "1", { WebSocketImpl: ws.WebSocketImpl }).catch((e) => e);
  assert.ok(err instanceof DevToolsError);
  assert.equal(err.transient, true);
  assert.match(err.message, /Cannot find context/);
});

test("an exception in the expression rejects with its description and isn't transient", async () => {
  const ws = fakeSocket([{ id: 1, result: { result: { type: "object" }, exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom" } } } }]);
  const err = await evalIn("ws://x", "boom()", { WebSocketImpl: ws.WebSocketImpl }).catch((e) => e);
  assert.equal(err.message, "Error: boom");
  assert.equal(err instanceof DevToolsError, false);
});

test("bad JSON, a missing result, a closed or failed connection all reject", async () => {
  for (const [script, re] of [
    ["not json", /isn't JSON/],
    [{ id: 1 }, /without a result/],
    ["close", /closed before replying/],
    ["error", /connection failed/],
    ["throw", /connection failed: ECONNREFUSED/],
  ]) {
    const ws = fakeSocket([script]);
    await assert.rejects(evalIn("ws://x", "1", { WebSocketImpl: ws.WebSocketImpl }), re);
  }
});

test("evalIn times out with the caller's message and closes the socket", async () => {
  const ws = fakeSocket(["silent"]);
  const err = await evalIn("ws://x", "1", { WebSocketImpl: ws.WebSocketImpl, timeoutMs: 20, timeoutMessage: "a Keychain prompt may be open" }).catch((e) => e);
  assert.equal(err.message, "a Keychain prompt may be open");
  assert.equal(err.transient, false);
  assert.equal(ws.opened[0].closed, true);
});

test("evalWhenReady retries while the page is loading, then returns the value", async () => {
  const ws = fakeSocket([cdpError("Execution context was destroyed."), "close", value("ready")]);
  assert.equal(await evalWhenReady("ws://x", "1", { WebSocketImpl: ws.WebSocketImpl, retryDelayMs: 1 }), "ready");
  assert.equal(ws.opened.length, 3);
});

test("evalWhenReady gives up after `attempts` and doesn't retry script errors or timeouts", async () => {
  const flaky = fakeSocket([cdpError("Cannot find context with specified id")]);
  await assert.rejects(evalWhenReady("ws://x", "1", { WebSocketImpl: flaky.WebSocketImpl, attempts: 3, retryDelayMs: 1 }), /Cannot find context/);
  assert.equal(flaky.opened.length, 3);

  const thrown = fakeSocket([{ id: 1, result: { exceptionDetails: { text: "Uncaught ReferenceError" } } }]);
  await assert.rejects(evalWhenReady("ws://x", "x", { WebSocketImpl: thrown.WebSocketImpl, retryDelayMs: 1 }), /ReferenceError/);
  assert.equal(thrown.opened.length, 1);

  const slow = fakeSocket(["silent"]);
  await assert.rejects(evalWhenReady("ws://x", "1", { WebSocketImpl: slow.WebSocketImpl, timeoutMs: 10, retryDelayMs: 1 }), /timed out/);
  assert.equal(slow.opened.length, 1);
});

test("the build-checking scripts share this helper instead of their own copies", async () => {
  const fs = await import("node:fs");
  for (const f of ["scripts/verify-upgrade.mjs", "scripts/release.mjs"]) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /function evalIn\(/, `${f} has its own evalIn`);
    assert.match(src, /from "\.\/lib\/devtools\.mjs"/, `${f} doesn't use lib/devtools.mjs`);
  }
});
