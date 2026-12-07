#!/usr/bin/env node
// Checks which macOS permissions the signed dev app has, the way the app really runs: started by
// LaunchServices (`open`), so macOS attributes its helper to the app. Uses a throwaway data folder
// and invisible windows, and quits by itself. Never touches the installed app.
//
//   npm run package:dev && node scripts/probe-dev-permissions.mjs [--request]
//
// --request also asks for Input Monitoring and Screen Recording, which shows macOS's prompts; turn
// both on in System Settings → Privacy & Security, then probe again. Prints what the helper
// reported and the app's and helper's code identities, so runs before and after a rebuild can be
// compared.
//
// --live[=seconds] then tries the real thing: it turns Appshots and Command+Command on (in the
// throwaway profile), waits for you to press both Command keys over a window, and takes the ⌃⌥A
// path too. It reports what reached Quick Chat (app, image size), never sends anything, and keeps
// the pictures only with --keep-shots=<folder>.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.resolve(process.argv.find((a, i) => i > 1 && !a.startsWith("--")) ?? path.join(ROOT, "dist/Agent PokePets Dev-darwin-arm64/Agent PokePets Dev.app"));
const request = process.argv.includes("--request");
const liveArg = process.argv.find((a) => a === "--live" || a.startsWith("--live="));
const live = liveArg ? Number(liveArg.split("=")[1] ?? 120) : 0;
const keepShots = process.argv.find((a) => a.startsWith("--keep-shots="))?.slice("--keep-shots=".length) ?? null;
if (liveArg && !(live > 0 && live <= 600)) {
  console.error("✖ --live takes 1–600 seconds.");
  process.exit(1);
}

const bundleId = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", path.join(APP, "Contents/Info.plist")], { encoding: "utf8" }).trim();
if (bundleId !== "com.osirispatience.agent-pokepets.dev") {
  console.error(`✖ ${APP} isn't the dev app (${bundleId}).`);
  process.exit(1);
}

/** The cdhash and designated requirement (codesign prints them on stderr). */
const codeInfo = (p) => {
  const r = spawnSync("codesign", ["-d", "-vvv", "-r-", p], { encoding: "utf8" });
  const text = `${r.stdout}${r.stderr}`;
  return { cdhash: /CDHash=(\w+)/.exec(text)?.[1] ?? null, requirement: /designated => (.*)/.exec(text)?.[1] ?? null };
};

const data = fs.mkdtempSync(path.join(os.tmpdir(), "pp-probe-"));
const out = path.join(data, "probe.json");
// `open` passes its own environment to the app: drop what would change how Electron starts.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "ELECTRON_RUN_AS_NODE" && !k.startsWith("T3_") && !k.startsWith("POKEPETS_")));
const vars = { POKEPETS_HEADLESS: "1", POKEPETS_DEBUG: "1", POKEPETS_DATA_DIR: path.join(data, "profile"), POKEPETS_HELPER_PROBE: out, POKEPETS_HELPER_PROBE_QUIT: "1" };
if (request) vars.POKEPETS_HELPER_PROBE_REQUEST = "1";
if (live) vars.POKEPETS_HELPER_PROBE_LIVE = String(live);
if (keepShots) {
  fs.mkdirSync(keepShots, { recursive: true });
  vars.POKEPETS_HELPER_PROBE_SHOTS = path.resolve(keepShots);
}
if (live) console.log(`Press both Command keys together over the window to capture (within ${live} s)…`);
try {
  execFileSync("open", ["-n", "-W", ...Object.entries(vars).flatMap(([k, v]) => ["--env", `${k}=${v}`]), APP], { env, stdio: "inherit", timeout: (request ? 300_000 : 60_000) + live * 1000 });
  if (!fs.existsSync(out)) throw new Error("The app quit without writing a result.");
  const result = JSON.parse(fs.readFileSync(out, "utf8"));
  console.log(JSON.stringify({ appCode: codeInfo(APP), helperCode: codeInfo(path.join(APP, "Contents/Resources/pokepets-helper")), ...result }, null, 2));
} finally {
  fs.rmSync(data, { recursive: true, force: true });
}
