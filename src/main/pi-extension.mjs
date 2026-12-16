// Agent PokePets — installed as ~/.pi/agent/extensions/agent-pokepets.js.
// Observes Pi's lifecycle events and reports them to the running app. Every handler
// returns nothing and swallows errors, so it can't block, change or fail a run.
// Token XP comes from Pi's own session logs, not from this extension.
import { spawn } from "node:child_process";
import { request } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".agent-pokepets");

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
        hostname: "127.0.0.1", port, path: "/hook?agent=pi", method: "POST",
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
    const child = spawn(program, [...args, "pi"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 3000 });
    child.on("error", resolve);
    child.on("close", resolve);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export default function agentPokePets(pi) {
  let pending = Promise.resolve();
  let lastStop = null;
  const report = (ctx, hook_event_name, extra) => {
    try {
      const session_id = ctx?.sessionManager?.getSessionId?.();
      if (typeof session_id !== "string" || !session_id) return;
      const payload = { session_id, cwd: ctx.cwd, hook_event_name, ...extra };
      // Queue without awaiting, so Pi never waits on the app.
      pending = pending.then(() => send(payload)).catch(() => {});
    } catch {
      // Monitoring must never interrupt the agent.
    }
  };
  const on = (name, handler) => pi.on(name, (event, ctx) => {
    try {
      handler(event, ctx);
    } catch {
      // Ignored for the same reason.
    }
  });

  on("before_agent_start", (event, ctx) => {
    if (event?.messageType !== "user") return;
    lastStop = null;
    report(ctx, "UserPromptSubmit", { prompt: typeof event.prompt === "string" ? event.prompt : undefined });
  });
  on("tool_execution_start", (event, ctx) => {
    report(ctx, "PreToolUse", { tool_name: event?.toolName, tool_input: event?.args, tool_use_id: event?.toolCallId });
  });
  on("tool_execution_end", (event, ctx) => {
    report(ctx, "PostToolUse", { tool_use_id: event?.toolCallId });
  });
  on("message_end", event => {
    const m = event?.message;
    if (m?.role === "assistant") lastStop = { reason: m.stopReason, message: m.errorMessage };
  });
  on("ui_prompt_start", (_event, ctx) => {
    report(ctx, "PermissionRequest", { tool_name: "ask_question", tool_use_id: "ui-prompt" });
  });
  on("ui_prompt_end", (_event, ctx) => {
    report(ctx, "PostToolUse", { tool_use_id: "ui-prompt" });
  });
  // agent_settled is Pi's final signal: no retry, compaction or queued follow-up remains.
  on("agent_settled", (event, ctx) => {
    if (event?.aborted || lastStop?.reason === "aborted") report(ctx, "Interrupt");
    else if (lastStop?.reason === "error") report(ctx, "StopFailure", { message: typeof lastStop.message === "string" ? lastStop.message : undefined });
    else report(ctx, "Stop");
    lastStop = null;
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    report(ctx, "SessionEnd");
    // A one-shot run exits right after this, so let queued updates finish first.
    await settle(pending);
  });
}
