// Agent PokePets — installed as ~/.config/opencode/plugins/agent-pokepets.js.
// V1 (1.18.29+) calls server(), V2 calls setup(). No package dependencies.
import { spawn } from "node:child_process";
import { request } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".agent-pokepets");
const usageDir = join(dir, "opencode-usage");

// The CLI can terminate child processes during shutdown. Post directly so
// the last update can finish before disposal, even for a one-shot run.
// After a failed send, skip status updates for a few seconds so a stalled app can't add a delay
// to every event. A new prompt still tries, so it can wake the app.
let offlineUntil = 0;

// Shutdown waits for queued updates, but never longer than this in total.
const settle = pending => Promise.race([pending, new Promise(resolve => setTimeout(resolve, 1500).unref?.())]);

async function send(payload) {
  if (Date.now() < offlineUntil && payload.hook_event_name !== "UserPromptSubmit") return;
  const token = readFileSync(join(dir, "token"), "utf8").trim();
  const port = Number(readFileSync(join(dir, "port"), "utf8"));
  if (!token || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const headers = { "Content-Type": "application/json", "X-PokePets-Token": token, "X-PokePets-Encoded": "1" };
  for (const [key, value] of Object.entries({
    "X-T3-Thread": process.env.T3CODE_THREAD_ID,
    "X-Bundle-Id": process.env.__CFBundleIdentifier,
    "X-Term-Program": process.env.TERM_PROGRAM,
    "X-Wt-Session": process.env.WT_SESSION,
  })) {
    if (value) headers[key] = encodeURIComponent(value);
  }
  try {
    await new Promise((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port, path: "/hook?agent=opencode", method: "POST",
        headers, agent: false, signal: AbortSignal.timeout(500),
      }, res => {
        res.resume();
        resolve();
      });
      req.on("error", reject);
      req.end(JSON.stringify(payload));
    });
  } catch (err) {
    offlineUntil = Date.now() + 5000;
    if (payload.hook_event_name === "UserPromptSubmit" && existsSync(join(dir, "wake")) &&
        (err.code === "ECONNREFUSED" || err.name === "AbortError")) await wake(payload);
  }
}

// Reuse the platform-specific launch logic only when the app is offline.
function wake(payload) {
  return new Promise(resolve => {
    const win = process.platform === "win32";
    const program = win ? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh";
    const args = win ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "hook.ps1")] : [join(dir, "hook.sh")];
    const child = spawn(program, [...args, "opencode"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 3000 });
    child.on("error", resolve);
    child.on("close", resolve);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

// One row per completed request, never session totals, text, tool input or results.
function usage(sessionId, id, timestampMs, tokens) {
  if (!id || !tokens || !Number.isSafeInteger(timestampMs)) return;
  const { input, output, reasoning, cache } = tokens;
  const row = { sessionId, id, timestampMs, input, output, reasoning, read: cache?.read, write: cache?.write };
  mkdirSync(usageDir, { recursive: true, mode: 0o700 });
  appendFileSync(join(usageDir, "requests.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 });
}

function listener(directory, v2) {
  const active = new Set();
  const children = new Set();
  let pending = Promise.resolve();
  function receive(event) {
    try {
      if (v2 && event.location?.directory && event.location.directory !== directory) return;
      const data = v2 ? event.data : event.properties;
      const id = data?.sessionID ?? data?.info?.sessionID ?? data?.info?.id ?? data?.form?.sessionID;
      if (typeof id !== "string" || !id) return;
      const report = (hook_event_name, extra) => {
        const payload = { session_id: id, cwd: directory, hook_event_name, ...extra };
        pending = pending.then(() => send(payload)).catch(() => {});
      };
      const type = event.type;
      if (type === "session.created") {
        if ((v2 ? data : data.info)?.parentID) children.add(id);
        return;
      }
      if (!v2 && type === "message.updated") {
        const m = data.info;
        if (m?.role === "assistant" && m.time?.completed) usage(id, m.id, m.time.completed, m.tokens);
        return;
      }
      if (v2 && ["session.step.ended", "session.step.failed", "session.compaction.ended", "session.compaction.failed"].includes(type)) {
        usage(id, event.id, event.created, data.tokens);
        return;
      }
      if (type === "session.deleted") {
        active.delete(id);
        if (!children.delete(id)) report("SessionEnd");
        return;
      }
      if (children.has(id)) return;
      if (type === "session.execution.started" || (!v2 && type === "session.status" && data.status?.type === "busy")) {
        if (!active.has(id)) report("UserPromptSubmit");
        active.add(id);
      } else if (type === "session.execution.failed" || type === "session.error" || type === "session.execution.interrupted") {
        active.delete(id);
        report(type === "session.execution.interrupted" || data.error?.name === "MessageAbortedError" ? "Interrupt" : "StopFailure");
      } else if (type === "session.execution.succeeded" || (!v2 && (type === "session.idle" || (type === "session.status" && data.status?.type === "idle")))) {
        if (active.delete(id)) report("Stop");
      } else if (type === "permission.asked" || type === "question.asked" || type === "form.created") {
        active.add(id);
        report("PermissionRequest", { tool_use_id: data.form?.id ?? data.id, tool_name: type === "permission.asked" ? "permission" : "ask_question" });
      } else if (["permission.replied", "question.replied", "question.rejected", "form.replied", "form.cancelled"].includes(type)) {
        report("PostToolUse", { tool_use_id: data.requestID ?? data.id });
      }
    } catch {
      // Monitoring must never interrupt the agent.
    }
  }
  return { receive, flush: () => settle(pending) };
}

export default {
  id: "agent-pokepets",
  async server({ directory }) {
    const { receive, flush } = listener(directory, false);
    return { event: async ({ event }) => receive(event), dispose: flush };
  },
  setup(ctx) {
    const controller = new AbortController();
    const { receive, flush } = listener(ctx.location.directory, true);
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) receive(event);
    })().catch(() => {});
    return () => {
      controller.abort();
      return flush();
    };
  },
};
