// One Runtime.evaluate over a page's DevTools websocket, for the scripts that check a packaged
// build in a throwaway profile (verify-upgrade and the release smoke test).
//
// A reply is { id, result } or, when DevTools itself can't evaluate (the page is still loading or
// navigating: "Cannot find context with specified id", "Execution context was destroyed"),
// { id, error }. Those are reported as DevToolsError with transient = true and evalWhenReady
// retries them; an exception thrown by the expression is a plain Error and isn't retried.

export class DevToolsError extends Error {
  constructor(message, { transient = false } = {}) {
    super(message);
    this.transient = transient;
  }
}

/** Evaluates `expression` in the page at `wsUrl` and resolves with its value. */
export function evalIn(wsUrl, expression, { timeoutMs = 10_000, timeoutMessage = "DevTools evaluate timed out", WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let ws;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {}
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new DevToolsError(timeoutMessage)), timeoutMs);
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (err) {
      finish(reject, new DevToolsError(`DevTools connection failed: ${err.message}`, { transient: true }));
      return;
    }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (m) => {
      let d;
      try {
        d = JSON.parse(m.data);
      } catch {
        return finish(reject, new DevToolsError("DevTools sent a reply that isn't JSON"));
      }
      if (d.id !== 1) return;
      if (d.error) return finish(reject, new DevToolsError(`DevTools: ${d.error.message ?? "error"}${d.error.data ? ` (${d.error.data})` : ""}`, { transient: true }));
      const ex = d.result?.exceptionDetails;
      if (ex) return finish(reject, new Error(ex.exception?.description ?? ex.text ?? "the expression threw"));
      if (!d.result?.result) return finish(reject, new DevToolsError("DevTools replied without a result", { transient: true }));
      finish(resolve, d.result.result.value);
    };
    ws.onerror = () => finish(reject, new DevToolsError("DevTools connection failed", { transient: true }));
    ws.onclose = () => finish(reject, new DevToolsError("DevTools connection closed before replying", { transient: true }));
  });
}

/** evalIn, retried while the page isn't ready (transient DevTools errors) for up to `attempts` tries. */
export async function evalWhenReady(wsUrl, expression, { attempts = 5, retryDelayMs = 500, ...opts } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await evalIn(wsUrl, expression, opts);
    } catch (err) {
      if (!(err instanceof DevToolsError && err.transient) || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
}
