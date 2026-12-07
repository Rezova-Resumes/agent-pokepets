#!/usr/bin/env node
// Creates a local self-signed code-signing identity, in its own keychain (see
// lib/local-signing.mjs). One-time, per channel; refuses if it already exists.
//
//   node scripts/setup-signing.mjs release    "Agent PokePets Release (Local)", for the installed app
//   node scripts/setup-signing.mjs dev        "Agent PokePets Local", for the signed dev app
//
// Prints the certificate's SHA-1. Pin it as the channel's `identity` in lib/local-signing.mjs.
// The private key never leaves the keychain: don't export it, upload it or commit it. To remove
// an identity, delete its folder in ~/Library/Application Support.

import { channel, setupIdentity, signingPaths } from "./lib/local-signing.mjs";

try {
  const c = channel(process.argv[2]);
  const paths = signingPaths(c);
  const sha1 = setupIdentity(c, { paths });
  console.log(`Created "${c.commonName}" in ${paths.keychain}`);
  console.log(`  certificate SHA-1: ${sha1}`);
  console.log(`  pin it: CHANNELS.${c.name}.identity in scripts/lib/local-signing.mjs`);
} catch (err) {
  console.error(`✖ ${(err.stderr || err.message).toString().trim()}`);
  process.exit(1);
}
