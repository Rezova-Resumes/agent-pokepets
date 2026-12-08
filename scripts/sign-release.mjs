#!/usr/bin/env node
// Signs the release app (npm run package) with the local "Agent PokePets Release (Local)"
// identity, so macOS keeps the installed app's permissions across updates. See
// lib/local-signing.mjs. It refuses the dev app and any other bundle. The release script calls
// the same code; this is for signing a package by hand.
//
//   npm run package && node scripts/sign-release.mjs [path/to/Agent PokePets.app]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHANNELS, signApp } from "./lib/local-signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.resolve(process.argv[2] ?? path.join(ROOT, "dist/Agent PokePets-darwin-arm64/Agent PokePets.app"));

try {
  const req = signApp(CHANNELS.release, APP);
  console.log(`Signed ${path.relative(ROOT, APP)}`);
  console.log(`  app:    ${req.app}`);
  console.log(`  helper: ${req.helper}`);
} catch (err) {
  console.error(`✖ ${(err.stderr || err.message).toString().trim()}`);
  process.exit(1);
}
