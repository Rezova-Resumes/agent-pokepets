#!/usr/bin/env node
// Signs the dev app (npm run package -- --dev) with the local "Agent PokePets Local" identity, so
// macOS keeps its permissions (Input Monitoring, Screen Recording) across rebuilds: they're tied
// to the bundle id and the certificate, not to the binary's hash as with ad hoc signing.
//
//   npm run package -- --dev && node scripts/sign-dev.mjs
//
// The identity lives in its own keychain, never the login keychain:
//   ~/Library/Application Support/Agent PokePets Dev Signing/signing.keychain-db
// with its password in keychain-password next to it (both readable only by you). codesign finds
// keys only in keychains on the search list, so the keychain is added for the few seconds of
// signing and the exact previous list is put back afterwards, even on failure or Ctrl-C. Nothing
// else about the Keychain, trust settings or Gatekeeper is changed. This never signs the
// installed app or the release build: it refuses any bundle id but the dev one.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_ID = "com.osirispatience.agent-pokepets.dev";
const HELPER_ID = `${DEV_ID}.native-helper`;
const SIGN_DIR = path.join(os.homedir(), "Library/Application Support/Agent PokePets Dev Signing");
const KEYCHAIN = process.env.POKEPETS_SIGN_KEYCHAIN ?? path.join(SIGN_DIR, "signing.keychain-db");
const PASSWORD_FILE = process.env.POKEPETS_SIGN_PASSWORD_FILE ?? path.join(SIGN_DIR, "keychain-password");
// SHA-1 of the "Agent PokePets Local" certificate, so a same-named identity elsewhere can't be used.
const IDENTITY = process.env.POKEPETS_SIGN_IDENTITY ?? "7B8BAB77786A8A823D960A4D1CA8CAA5F6573154";
const APP = path.resolve(process.argv[2] ?? path.join(ROOT, "dist/Agent PokePets Dev-darwin-arm64/Agent PokePets Dev.app"));

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
const fail = (msg) => {
  console.error(`✖ ${msg}`);
  process.exit(1);
};

if (!fs.existsSync(APP)) fail(`No app at ${APP}. Run: npm run package -- --dev`);
const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", path.join(APP, "Contents/Info.plist")]).trim();
if (bundleId !== DEV_ID) fail(`${APP} is ${bundleId}, not the dev app (${DEV_ID}). Only the dev app is signed with this identity.`);
const helper = path.join(APP, "Contents/Resources/pokepets-helper");
if (!fs.existsSync(helper)) fail("The app has no native helper.");
if (!fs.existsSync(path.join(APP, "Contents/Resources/pokepets-channel.json"))) fail("The app has no dev channel marker.");
if (!fs.existsSync(KEYCHAIN) || !fs.existsSync(PASSWORD_FILE)) fail(`The signing keychain isn't set up (${SIGN_DIR}).`);

/** The user keychain search list, as paths. */
const searchList = () =>
  run("security", ["list-keychains", "-d", "user"])
    .split("\n")
    .map((l) => l.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

const original = searchList();
let restored = false;
function restore() {
  if (restored) return;
  restored = true;
  run("security", ["list-keychains", "-d", "user", "-s", ...original]);
  const now = searchList();
  if (JSON.stringify(now) !== JSON.stringify(original)) console.error(`⚠ The keychain search list differs from before:\n  before: ${original.join(", ")}\n  now:    ${now.join(", ")}`);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    restore();
    process.exit(130);
  });
}

try {
  if (!original.includes(KEYCHAIN)) run("security", ["list-keychains", "-d", "user", "-s", ...original, KEYCHAIN]);
  run("security", ["unlock-keychain", "-p", fs.readFileSync(PASSWORD_FILE, "utf8").trim(), KEYCHAIN]);
  const sign = (target, extra = []) => run("codesign", ["--force", "--keychain", KEYCHAIN, "--sign", IDENTITY, "--timestamp=none", ...extra, target]);
  // The helper first (it's in Resources, which --deep doesn't descend into), then everything else.
  sign(helper, ["--identifier", HELPER_ID]);
  sign(APP, ["--deep"]);
} catch (err) {
  restore();
  fail(`Signing failed: ${(err.stderr || err.message).trim()}`);
} finally {
  restore();
}

run("codesign", ["--verify", "--deep", "--strict", APP]);
run("codesign", ["--verify", "--strict", helper]);
const req = (p) => run("codesign", ["-d", "-r-", p], { stdio: ["ignore", "pipe", "pipe"] }).match(/designated => (.*)/)?.[1] ?? "?";
console.log(`Signed ${path.relative(ROOT, APP)}`);
console.log(`  app:    ${req(APP)}`);
console.log(`  helper: ${req(helper)}`);
