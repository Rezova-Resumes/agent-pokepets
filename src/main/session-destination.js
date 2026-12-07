"use strict";
const { execFile } = require("node:child_process");
const { existsSync } = require("node:fs");
const { promisify } = require("node:util");

const run = promisify(execFile);
const launchApp = (bundleId) => run("/usr/bin/open", ["-b", bundleId]);

async function openSessionDestination(session, { shell, openApp = launchApp }) {
  if (!session) throw new Error("This session is no longer available.");
  const target = session.open;

  if (target?.kind === "url") {
    try {
      await shell.openExternal(target.url, { activate: true });
    } catch {
      throw new Error("Couldn’t open the thread link.");
    }
    // T3 switches threads without always raising its window. Activation is best-effort.
    if (target.url.startsWith("t3code://")) openApp("com.t3tools.t3code").catch(() => {});
    return;
  }

  if (target?.kind === "app" && typeof target.bundleId === "string" && /^[\w.-]+$/.test(target.bundleId)) {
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

module.exports = { openSessionDestination };
