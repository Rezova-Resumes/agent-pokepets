#!/usr/bin/env node
// Packages the app into dist/. Only the allowlisted files in lib/package-policy.mjs go into
// app.asar; the release script then checks the result against the files git tracks.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";
import { shouldIgnore } from "./lib/package-policy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const [appPath] = await packager({
  dir: ROOT,
  name: "Agent PokePets",
  platform: "darwin",
  arch: "arm64",
  out: path.join(ROOT, "dist"),
  overwrite: true,
  icon: path.join(ROOT, "assets/icon.icns"),
  extendInfo: path.join(ROOT, "assets/extend-info.plist"),
  appBundleId: "com.osirispatience.agent-pokepets",
  asar: true,
  prune: true,
  ignore: shouldIgnore,
});
console.log(`Wrote ${path.relative(ROOT, appPath)}`);
