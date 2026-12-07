"use strict";
// The guards that keep the dev and release signing identities apart. Pure checks only: no
// Keychain, codesign or files.

const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../scripts/lib/local-signing.mjs");

test("dev and release use different certificates, keychains, bundle ids and helper ids", async () => {
  const { CHANNELS, signingPaths } = await load();
  const { dev, release } = CHANNELS;
  assert.notEqual(dev.identity, release.identity);
  assert.match(dev.identity, /^[0-9A-F]{40}$/);
  assert.match(release.identity, /^[0-9A-F]{40}$/);
  assert.notEqual(dev.bundleId, release.bundleId);
  assert.notEqual(dev.helperId, release.helperId);
  assert.notEqual(dev.commonName, release.commonName);
  const env = {};
  const a = signingPaths(dev, { home: "/Users/x", env });
  const b = signingPaths(release, { home: "/Users/x", env });
  assert.notEqual(a.dir, b.dir);
  assert.notEqual(a.keychain, b.keychain);
  assert.notEqual(a.passwordFile, b.passwordFile);
  assert.equal(b.keychain, "/Users/x/Library/Application Support/Agent PokePets Release Signing/signing.keychain-db");
  // The release bundle id is the installed app's, which locates its saves and permissions.
  assert.equal(release.bundleId, "com.osirispatience.agent-pokepets");
  assert.equal(release.helperId, "com.osirispatience.agent-pokepets.native-helper");
});

test("each identity signs only its own app", async () => {
  const { CHANNELS, signingProblems } = await load();
  const { dev, release } = CHANNELS;
  const prodApp = { bundleId: release.bundleId, hasMarker: false, hasHelper: true };
  const devApp = { bundleId: dev.bundleId, hasMarker: true, hasHelper: true };
  assert.deepEqual(signingProblems(release, prodApp), []);
  assert.deepEqual(signingProblems(dev, devApp), []);
  assert.match(signingProblems(release, devApp).join(" "), /not com\.osirispatience\.agent-pokepets;.*dev channel marker/);
  assert.match(signingProblems(dev, prodApp).join(" "), /not com\.osirispatience\.agent-pokepets\.dev;.*no dev channel marker/);
  // A release-id bundle carrying the dev marker would read the dev app's data.
  assert.match(signingProblems(release, { ...prodApp, hasMarker: true }).join(" "), /dev channel marker/);
  assert.match(signingProblems(release, { ...prodApp, hasHelper: false }).join(" "), /no native helper/);
});

test("a channel refuses the other channel's certificate or a missing one", async () => {
  const { CHANNELS, signingProblems } = await load();
  const { dev, release } = CHANNELS;
  const prodApp = { bundleId: release.bundleId, hasMarker: false, hasHelper: true };
  const devApp = { bundleId: dev.bundleId, hasMarker: true, hasHelper: true };
  assert.match(signingProblems(release, { ...prodApp, identity: dev.identity.toLowerCase() }).join(" "), /dev certificate/);
  assert.match(signingProblems(dev, { ...devApp, identity: release.identity }).join(" "), /release certificate/);
  assert.match(signingProblems(release, { ...prodApp, identity: "PENDING" }).join(" "), /isn't set up/);
});

test("designated requirements pin the bundle id and certificate", async () => {
  const { CHANNELS, requirementFor, channel } = await load();
  const { release, dev } = CHANNELS;
  assert.equal(requirementFor(release), `identifier "com.osirispatience.agent-pokepets" and certificate root = H"${release.identity.toLowerCase()}"`);
  assert.equal(requirementFor(release, release.helperId), `identifier "com.osirispatience.agent-pokepets.native-helper" and certificate root = H"${release.identity.toLowerCase()}"`);
  assert.equal(requirementFor(dev), 'identifier "com.osirispatience.agent-pokepets.dev" and certificate root = H"7b8bab77786a8a823d960a4d1ca8caa5f6573154"');
  assert.throws(() => channel("prod"), /Unknown signing channel/);
});

test("signApp refuses the wrong app before touching the Keychain", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { CHANNELS, signApp } = await load();
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "pp-sign-test-"));
  try {
    fs.mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
    fs.writeFileSync(path.join(app, "Contents/Resources/pokepets-helper"), "");
    fs.writeFileSync(path.join(app, "Contents/Resources/pokepets-channel.json"), "{}");
    const calls = [];
    const run = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "/usr/libexec/PlistBuddy") return `${CHANNELS.dev.bundleId}\n`;
      throw new Error(`unexpected ${cmd}`);
    };
    assert.throws(() => signApp(CHANNELS.release, app, { run }), /Refusing to sign.*not com\.osirispatience\.agent-pokepets;/);
    assert.deepEqual(calls.map((c) => c[0]), ["/usr/libexec/PlistBuddy"]);
  } finally {
    fs.rmSync(app, { recursive: true, force: true });
  }
});
