#!/usr/bin/env node
// Builds the native helper: dist/helper/pokepets-helper, from native/helper/main.swift.
// Needs the Xcode command line tools (swiftc). No packages. Skips the build when the binary is
// newer than the source, unless --force.
//
//   npm run build:helper

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HELPER_SRC = path.join(ROOT, "native/helper/main.swift");
export const HELPER_OUT = path.join(ROOT, "dist/helper/pokepets-helper");
export const HELPER_ID = "com.osirispatience.agent-pokepets.native-helper";

function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}

export function buildHelper({ force = false } = {}) {
  const fresh = fs.existsSync(HELPER_OUT) && fs.statSync(HELPER_OUT).mtimeMs > fs.statSync(HELPER_SRC).mtimeMs;
  if (fresh && !force) return HELPER_OUT;
  fs.mkdirSync(path.dirname(HELPER_OUT), { recursive: true });
  const tmp = `${HELPER_OUT}.tmp`;
  // A build id the helper reports in "hello", so you can tell which build is running. It also
  // makes every build a distinct binary, which the permission check relies on.
  const stamp = path.join(path.dirname(HELPER_OUT), "build-info.swift");
  fs.writeFileSync(stamp, `let BUILD = ${JSON.stringify(`${gitHead()}-${new Date().toISOString()}`)}\n`);
  execFileSync("xcrun", ["swiftc", "-O", "-target", "arm64-apple-macos14.0", HELPER_SRC, stamp, "-o", tmp], { stdio: "inherit" });
  // Ad hoc, with a stable identifier. scripts/sign-dev.mjs re-signs it for the signed dev app.
  execFileSync("codesign", ["--force", "--sign", "-", "--identifier", HELPER_ID, tmp], { stdio: "inherit" });
  fs.renameSync(tmp, HELPER_OUT);
  return HELPER_OUT;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = buildHelper({ force: process.argv.includes("--force") });
  console.log(`Wrote ${path.relative(ROOT, out)}`);
}
