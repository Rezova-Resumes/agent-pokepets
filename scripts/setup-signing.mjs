#!/usr/bin/env node
// Creates this Mac's local self-signed code-signing identity for a channel, in its own keychain,
// and records it in that folder's identity.json (see lib/local-signing.mjs). One-time, per
// channel and per Mac; refuses if it already exists. Nothing in the repository changes: everyone
// who builds the app makes their own identities.
//
//   npm run setup:signing -- release           "Agent PokePets Release (Local)", for the installed app
//   npm run setup:signing -- dev               "Agent PokePets Local", for the signed dev app
//   npm run setup:signing -- <channel> --adopt record an identity made before identity.json existed
//   npm run setup:signing -- <channel> --show  print what this Mac signs the channel with
//
// The private key never leaves the keychain: don't export it, upload it or commit it. To remove
// an identity, delete its folder in ~/Library/Application Support (then grant the app's
// permissions again after the next build).

import { adoptIdentity, channel, loadIdentity, requirementFor, setupIdentity, signingPaths } from "./lib/local-signing.mjs";

try {
  const c = channel(process.argv[2]);
  const flags = process.argv.slice(3);
  const paths = signingPaths(c);
  if (flags.includes("--show")) {
    const id = loadIdentity(c, { paths });
    console.log(`${c.name}: "${id.commonName}" in ${paths.dir}`);
    console.log(`  certificate SHA-1: ${id.sha1}`);
    console.log(`  apps signed with it: ${requirementFor(c, id.sha1)}`);
  } else if (flags.includes("--adopt")) {
    const sha1 = adoptIdentity(c, { paths });
    console.log(`Recorded the existing "${c.commonName}" (${sha1}) in ${paths.identityFile}`);
  } else {
    const sha1 = setupIdentity(c, { paths });
    console.log(`Created "${c.commonName}" in ${paths.keychain}`);
    console.log(`  certificate SHA-1: ${sha1}, recorded in ${paths.identityFile}`);
  }
} catch (err) {
  console.error(`✖ ${(err.stderr || err.message).toString().trim()}`);
  process.exit(1);
}
