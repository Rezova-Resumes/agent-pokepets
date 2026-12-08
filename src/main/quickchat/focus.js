"use strict";
// Remembers which app was in front when Quick Chat opened, and gives focus back to it.
// Uses lsappinfo and open, which need no permission (no Accessibility, no Apple Events).

const { execFile, spawn } = require("node:child_process");

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

/**
 * Runs a short command and resolves with its stdout ("" on failure or timeout).
 * The timeout doesn't act the moment its timer fires. If the main thread was blocked past it
 * (a Keychain prompt), timers run before pending I/O, so a command that finished long ago would
 * be killed and its output thrown away (execFile's `timeout` does that). Waiting one more turn
 * lets that output be read first. Only a command that's really still running is killed.
 */
function run(cmd, args, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child;
    try {
      // In its own process group, so stopping it also stops anything it started.
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch {
      return finish("");
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      if (out.length < 65536) out += d;
    });
    child.on("error", () => finish(""));
    child.on("close", (code) => finish(code === 0 ? out : ""));
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
    };
    timer = setTimeout(
      () =>
        setImmediate(() => {
          if (done) return;
          if (child.exitCode !== null || child.signalCode !== null) {
            // Exited: its output is being read. Don't wait forever if something keeps the pipe open.
            timer = setTimeout(() => {
              const ok = child.exitCode === 0;
              stop();
              finish(ok ? out : "");
            }, 250);
            return;
          }
          stop();
          finish("");
        }),
      timeoutMs,
    );
  });
}

// Not worth returning to: the lock screen, and system UI that takes focus briefly.
const SKIP = new Set(["com.apple.loginwindow", "com.apple.dock", "com.apple.notificationcenterui", "com.apple.Spotlight"]);

/**
 * "ASN:0x0-3003:" (lsappinfo front) → "ASN:0x0-0x3003:", the form lsappinfo info accepts.
 * (It prints nothing for "0x0-0x3003" or "ASN:0x0-3003:".)
 */
function asnArg(asn) {
  const m = /^ASN:(0x[0-9a-f]+)-(?:0x)?([0-9a-f]+):$/i.exec(String(asn).trim());
  return m ? `ASN:${m[1]}-0x${m[2]}:` : null;
}

// lsappinfo and open are macOS tools: elsewhere these report nothing instead of trying them.
const IS_MAC = process.platform === "darwin";

async function frontmostRaw() {
  if (!IS_MAC) return null;
  const asn = asnArg(await run("/usr/bin/lsappinfo", ["front"]));
  if (!asn) return null;
  const info = await run("/usr/bin/lsappinfo", ["info", "-only", "bundleid", asn]);
  return /"CFBundleIdentifier"="([^"]+)"/.exec(info)?.[1] ?? null;
}

/** The frontmost app's bundle id, or null. `ownIds` are this app's ids, which are skipped. */
async function frontmostBundleId({ ownIds = [] } = {}) {
  const id = await frontmostRaw();
  return id && BUNDLE_ID.test(id) && !SKIP.has(id) && !ownIds.includes(id) ? id : null;
}

/** Whether one of `ownIds` (this app) is the frontmost app. False if that can't be told. */
async function isFrontmost(ownIds = []) {
  const id = await frontmostRaw();
  return Boolean(id && ownIds.includes(id));
}

/**
 * The regular app just behind this one: the first of lsappinfo's visible process list, which
 * leaves out menu bar (UIElement) apps like this one. That's the app macOS activates when a
 * system prompt over this app closes. The lsappinfo process starts at once, so calling this
 * right before a synchronous Keychain read captures the order from before any prompt.
 */
function appBehind() {
  if (!IS_MAC) return Promise.resolve(null);
  const script = 'a=$(/usr/bin/lsappinfo visibleProcessList | /usr/bin/sed -nE "1s/^ASN:(0x[0-9a-fA-F]+)-(0x)?([0-9a-fA-F]+)-.*/ASN:\\1-0x\\3:/p"); [ -n "$a" ] && exec /usr/bin/lsappinfo info -only bundleid "$a"';
  return run("/bin/sh", ["-c", script]).then((stdout) => {
    const id = /"CFBundleIdentifier"="([^"]+)"/.exec(stdout)?.[1] ?? null;
    return id && BUNDLE_ID.test(id) ? id : null;
  });
}

/** Brings an app back to the front. Ignores ids that don't look like bundle ids. */
function activate(bundleId) {
  if (!IS_MAC || !bundleId || !BUNDLE_ID.test(bundleId)) return Promise.resolve(false);
  return new Promise((resolve) => execFile("/usr/bin/open", ["-b", bundleId], { timeout: 3000 }, (err) => resolve(!err)));
}

module.exports = { frontmostBundleId, frontmostRaw, isFrontmost, appBehind, activate, asnArg, run, BUNDLE_ID };
