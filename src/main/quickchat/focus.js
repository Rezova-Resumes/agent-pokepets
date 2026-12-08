"use strict";
// Remembers which app was in front when Quick Chat opened, and gives focus back to it.
// Uses lsappinfo and open, which need no permission (no Accessibility, no Apple Events).

const { execFile } = require("node:child_process");

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

function run(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 1500 }, (err, stdout) => resolve(err ? "" : String(stdout))));
}

// Not worth returning to: the lock screen, and system UI that takes focus briefly.
const SKIP = new Set(["com.apple.loginwindow", "com.apple.dock", "com.apple.notificationcenterui", "com.apple.Spotlight"]);

/** "ASN:0x0-3003:" (lsappinfo front) → "0x0-0x3003" (what lsappinfo info accepts). */
function asnArg(asn) {
  const m = /^ASN:(0x[0-9a-f]+)-(?:0x)?([0-9a-f]+):$/i.exec(String(asn).trim());
  return m ? `${m[1]}-0x${m[2]}` : null;
}

async function frontmostRaw() {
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
  const script = 'a=$(/usr/bin/lsappinfo visibleProcessList | /usr/bin/sed -nE "s/^ASN:(0x[0-9a-fA-F]+-0x[0-9a-fA-F]+)-.*/\\1/p"); [ -n "$a" ] && exec /usr/bin/lsappinfo info -only bundleid "$a"';
  return new Promise((resolve) =>
    execFile("/bin/sh", ["-c", script], { timeout: 1500 }, (err, stdout) => {
      const id = err ? null : (/"CFBundleIdentifier"="([^"]+)"/.exec(String(stdout))?.[1] ?? null);
      resolve(id && BUNDLE_ID.test(id) ? id : null);
    }),
  );
}

/** Brings an app back to the front. Ignores ids that don't look like bundle ids. */
function activate(bundleId) {
  if (!bundleId || !BUNDLE_ID.test(bundleId)) return Promise.resolve(false);
  return new Promise((resolve) => execFile("/usr/bin/open", ["-b", bundleId], { timeout: 3000 }, (err) => resolve(!err)));
}

module.exports = { frontmostBundleId, frontmostRaw, isFrontmost, appBehind, activate, asnArg, BUNDLE_ID };
