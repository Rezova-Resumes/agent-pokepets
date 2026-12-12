#!/usr/bin/env node
// Packages the app into dist/. Only the allowlisted files in lib/package-policy.mjs go into
// app.asar; the release script then checks the result against the files git tracks. The native
// helper goes next to it in Contents/Resources.
//
//   npm run package            the app as released: "Agent PokePets". release.mjs (or
//                              scripts/sign-release.mjs) signs it with the release identity.
//   npm run package -- --dev   "Agent PokePets Dev": its own bundle id, name, data, port and
//                              macOS permissions, for testing features that need permissions.
//                              Sign it with scripts/sign-dev.mjs. Never installed over the app.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";
import { shouldIgnore } from "./lib/package-policy.mjs";
import { buildHelper } from "./build-helper.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dev = process.argv.includes("--dev");
const win = process.argv.includes("--win");
const linux = process.argv.includes("--linux");
if (win && linux) throw new Error("Choose one target platform");
const mac = !win && !linux;
if (!mac && dev) throw new Error("--dev is for signed macOS development builds");

export const PROD_ID = "com.osirispatience.agent-pokepets";
export const DEV_ID = "com.osirispatience.agent-pokepets.dev";
export const CHANNEL_FILE = "pokepets-channel.json";

const extraResource = mac ? [buildHelper()] : [];
if (dev) {
  // The marker that makes profile.js pick the "devapp" profile instead of the installed app's.
  const dir = path.join(ROOT, "dist/dev-channel");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, CHANNEL_FILE), `${JSON.stringify({ channel: "devapp" })}\n`);
  extraResource.push(path.join(dir, CHANNEL_FILE));
}

const [appPath] = await packager({
  dir: ROOT,
  name: dev ? "Agent PokePets Dev" : "Agent PokePets",
  platform: win ? "win32" : linux ? "linux" : "darwin",
  arch: !mac && !process.argv.includes("--arm64") ? "x64" : "arm64",
  out: path.join(ROOT, "dist"),
  overwrite: true,
  ...(linux ? {} : win ? {
    icon: path.join(ROOT, "assets/icon.ico"),
    win32metadata: { CompanyName: "Agent PokePets", FileDescription: "Agent PokePets" },
  } : {
    icon: path.join(ROOT, "assets/icon.icns"),
    // The production plist pins the bundle id, so the dev build gets its own.
    extendInfo: dev ? { LSUIElement: true, CFBundleIdentifier: DEV_ID } : path.join(ROOT, "assets/extend-info.plist"),
    appBundleId: dev ? DEV_ID : PROD_ID,
  }),
  asar: true,
  prune: true,
  ignore: shouldIgnore,
  extraResource,
});
console.log(`Wrote ${path.relative(ROOT, appPath)}`);
