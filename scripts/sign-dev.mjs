#!/usr/bin/env node
// Signs the dev app (npm run package -- --dev) with the local "Agent PokePets Local" identity, so
// macOS keeps its permissions (Input Monitoring, Screen Recording) across rebuilds. See
// lib/local-signing.mjs. It refuses any app but the dev one.
//
//   npm run package -- --dev && node scripts/sign-dev.mjs [path/to/Agent PokePets Dev.app]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHANNELS, signApp } from "./lib/local-signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.resolve(process.argv[2] ?? path.join(ROOT, "dist/Agent PokePets Dev-darwin-arm64/Agent PokePets Dev.app"));

try {
  const req = signApp(CHANNELS.dev, APP);
  console.log(`Signed ${path.relative(ROOT, APP)}`);
  console.log(`  app:    ${req.app}`);
  console.log(`  helper: ${req.helper}`);
} catch (err) {
  console.error(`✖ ${(err.stderr || err.message).toString().trim()}`);
  process.exit(1);
}
