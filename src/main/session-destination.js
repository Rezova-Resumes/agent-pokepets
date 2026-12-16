"use strict";
const { execFile } = require("node:child_process");
const { existsSync } = require("node:fs");
const { promisify } = require("node:util");
const { windowsPowerShellPath } = require("./hooks-install");

const run = promisify(execFile);
const launchApp = (bundleId) => run("/usr/bin/open", ["-b", bundleId]);
const T3_BUNDLE = "com.t3tools.t3code";
const WINDOWS_APPS = new Map([
  [T3_BUNDLE, ["T3 Code (Beta)", "T3 Code"]],
  ["com.openai.codex", ["Codex"]],
  ["com.google.antigravity", ["Antigravity"]],
  ["com.todesktop.230313mzl4w4u92", ["Cursor"]],
  ["com.exafunction.windsurf", ["Devin", "Windsurf"]],
]);

function focusWindowsApp(processNames) {
  const names = (Array.isArray(processNames) ? processNames : [processNames])
    .filter((name) => typeof name === "string" && /^[\w .()-]+$/.test(name));
  if (!names.length) return Promise.reject(new Error("No window to activate."));
  const script = [
    "$ws = New-Object -ComObject WScript.Shell",
    "foreach ($n in @(" + names.map((name) => "'" + name + "'").join(",") + ")) {",
    "  $p = Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    "  if ($p -and $ws.AppActivate($p.Id)) { exit 0 }",
    "}",
    "exit 1",
  ].join("\n");
  return run(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 8000 });
}

function activateT3({ platform = process.platform, openApp = launchApp, focusWindow = focusWindowsApp } = {}) {
  if (platform === "linux") return Promise.resolve(); // The registered URL handler raises T3.
  return platform === "win32" ? focusWindow(WINDOWS_APPS.get(T3_BUNDLE)) : openApp(T3_BUNDLE);
}

async function openSessionDestination(session, { shell, openApp = launchApp, platform = process.platform, focusWindow = focusWindowsApp }) {
  if (!session) throw new Error("This session is no longer available.");
  const target = session.open;

  if (target?.kind === "url") {
    try {
      await shell.openExternal(target.url, { activate: true });
    } catch {
      throw new Error("Couldn’t open the thread link.");
    }
    // T3 switches threads without always raising its window. Activation is best-effort.
    if (target.url.startsWith("t3code://")) activateT3({ platform, openApp, focusWindow }).catch(() => {});
    return;
  }

  if (platform === "win32") {
    const names = target?.kind === "win-app" ? target.winApp : WINDOWS_APPS.get(target?.bundleId);
    if (names) {
      try {
        await focusWindow(names);
        return;
      } catch {
        if (!session.cwd) throw new Error("Couldn?t open the session app.");
      }
    }
  } else if (platform === "darwin" && target?.kind === "app" && typeof target.bundleId === "string" && /^[\w.-]+$/.test(target.bundleId)) {
    try {
      await openApp(target.bundleId);
    } catch {
      throw new Error("Couldn’t open the session app.");
    }
    return;
  }

  if (!session.cwd) throw new Error("No session destination available.");
  try {
    if (existsSync(session.cwd) && !(await shell.openPath(session.cwd))) return;
  } catch {}
  throw new Error("Project folder unavailable.");
}

module.exports = { openSessionDestination, activateT3 };
