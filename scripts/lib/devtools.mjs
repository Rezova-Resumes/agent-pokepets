// One Runtime.evaluate over a page's DevTools websocket, for the scripts that check a packaged
// build in a throwaway profile (verify-upgrade and the release smoke test).
//
// A reply is { id, result } or, when DevTools itself can't evaluate (the page is still loading or
// navigating: "Cannot find context with specified id", "Execution context was destroyed"),
// { id, error }. Those are reported as DevToolsError with transient = true and evalWhenReady
// retries them; an exception thrown by the expression is a plain Error and isn't retried.
//
// Nothing here throws out of a socket callback: every outcome, including replies that aren't the
// shape above (null, arrays, strings, a null result, an error that isn't an object) and a send()
// that throws, settles the promise exactly once.

export class DevToolsError extends Error {
  constructor(message, { transient = false } = {}) {
    super(message);
    this.transient = transient;
  }
}

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const brief = (x) => {
  let s;
  try {
    s = JSON.stringify(x);
  } catch {
    s = String(x);
  }
  return s === undefined ? String(x) : s.length > 200 ? `${s.slice(0, 200)}…` : s;
};

/** What a reply to our request means: { value } or { error }. Pure; never throws. */
export function interpretReply(d) {
  if (d.error !== undefined && d.error !== null) {
    const e = d.error;
    const message = isObject(e) && typeof e.message === "string" ? e.message : `error ${brief(e)}`;
    const data = isObject(e) && e.data !== undefined && e.data !== null ? ` (${typeof e.data === "string" ? e.data : brief(e.data)})` : "";
    return { error: new DevToolsError(`DevTools: ${message}${data}`, { transient: true }) };
  }
  if (!isObject(d.result)) return { error: new DevToolsError("DevTools replied without a result", { transient: true }) };
  const ex = d.result.exceptionDetails;
  if (ex !== undefined && ex !== null) {
    const description = isObject(ex) && isObject(ex.exception) && typeof ex.exception.description === "string" ? ex.exception.description : null;
    const text = isObject(ex) && typeof ex.text === "string" ? ex.text : null;
    return { error: new Error(description ?? text ?? "the expression threw") };
  }
  if (!isObject(d.result.result)) return { error: new DevToolsError("DevTools replied without a result", { transient: true }) };
  return { value: d.result.result.value };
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
      } catch {
        // Already closed or never opened; the outcome is settled either way.
      }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new DevToolsError(timeoutMessage)), timeoutMs);
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (err) {
      finish(reject, new DevToolsError(`DevTools connection failed: ${err?.message ?? err}`, { transient: true }));
      return;
    }
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
      } catch (err) {
        finish(reject, new DevToolsError(`DevTools request couldn't be sent: ${err?.message ?? err}`, { transient: true }));
      }
    };
    ws.onmessage = (m) => {
      try {
        if (typeof m?.data !== "string") return finish(reject, new DevToolsError("DevTools sent a reply that isn't text"));
        let d;
        try {
          d = JSON.parse(m.data);
        } catch {
          return finish(reject, new DevToolsError("DevTools sent a reply that isn't JSON"));
        }
        if (!isObject(d)) return finish(reject, new DevToolsError(`DevTools sent a reply that isn't a JSON object: ${brief(d)}`));
        if (d.id !== 1) return; // an event or a reply to someone else
        const r = interpretReply(d);
        if (r.error) finish(reject, r.error);
        else finish(resolve, r.value);
      } catch (err) {
        finish(reject, new DevToolsError(`DevTools reply couldn't be read: ${err?.message ?? err}`));
      }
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
