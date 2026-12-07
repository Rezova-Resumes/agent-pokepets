// Local code signing with self-signed certificates, so macOS keeps an app's permissions (Input
// Monitoring, Screen Recording) across rebuilds and updates: they're tied to the bundle id and the
// certificate, not to the binary's hash as with ad hoc signing.
//
// Two channels, kept apart:
//   dev      "Agent PokePets Dev" (com.osirispatience.agent-pokepets.dev), for testing permission
//            features. Identity "Agent PokePets Local".
//   release  "Agent PokePets" (com.osirispatience.agent-pokepets), the app that's released and
//            installed. Identity "Agent PokePets Release (Local)".
//
// Each identity lives in its own keychain in its own folder, never the login keychain:
//   ~/Library/Application Support/Agent PokePets <Dev|Release> Signing/signing.keychain-db
// with its random password in keychain-password next to it (both readable only by you). The
// private key is created non-extractable and is never exported. codesign only finds keys in
// keychains on the search list, so the keychain is added for the few seconds of signing and the
// exact previous list is put back afterwards, even on failure or Ctrl-C. Nothing else about the
// Keychain, trust settings or Gatekeeper is changed.
//
// A channel signs only its own bundle id, with only its own certificate (pinned by SHA-1), and
// the result is checked against the channel's exact designated requirement.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROD_ID = "com.osirispatience.agent-pokepets";
export const DEV_ID = "com.osirispatience.agent-pokepets.dev";
export const CHANNEL_FILE = "pokepets-channel.json";

export const CHANNELS = Object.freeze({
  dev: Object.freeze({
    name: "dev",
    appName: "Agent PokePets Dev",
    bundleId: DEV_ID,
    helperId: `${DEV_ID}.native-helper`,
    folder: "Agent PokePets Dev Signing",
    commonName: "Agent PokePets Local",
    organization: "Agent PokePets development (local, self-signed)",
    certFile: "agent-pokepets-local.cer",
    // SHA-1 of the certificate, so a same-named identity elsewhere can't be used.
    identity: "7B8BAB77786A8A823D960A4D1CA8CAA5F6573154",
    needsChannelMarker: true,
  }),
  release: Object.freeze({
    name: "release",
    appName: "Agent PokePets",
    bundleId: PROD_ID,
    helperId: `${PROD_ID}.native-helper`,
    folder: "Agent PokePets Release Signing",
    commonName: "Agent PokePets Release (Local)",
    organization: "Agent PokePets release (local, self-signed)",
    certFile: "agent-pokepets-release.cer",
    identity: "E030350D91DC20990863394E32CC6B0AA3A1408E",
    needsChannelMarker: false,
  }),
});

export function channel(name) {
  const c = CHANNELS[name];
  if (!c) throw new Error(`Unknown signing channel "${name}". Use dev or release.`);
  return c;
}

/** Where a channel's keychain and password live. Env overrides are for tests only. */
export function signingPaths(c, { home = os.homedir(), env = process.env } = {}) {
  const dir = path.join(home, "Library/Application Support", c.folder);
  const up = c.name.toUpperCase();
  return {
    dir,
    keychain: env[`POKEPETS_${up}_SIGN_KEYCHAIN`] ?? path.join(dir, "signing.keychain-db"),
    passwordFile: env[`POKEPETS_${up}_SIGN_PASSWORD_FILE`] ?? path.join(dir, "keychain-password"),
    certFile: path.join(dir, c.certFile),
  };
}

/** The designated requirement a correctly signed app (or its helper) has. */
export function requirementFor(c, identifier = c.bundleId) {
  return `identifier "${identifier}" and certificate root = H"${c.identity.toLowerCase()}"`;
}

/**
 * Why `c` must not sign this app, or [] if it may. Pure, so it's unit-tested.
 *   bundleId    the app's CFBundleIdentifier
 *   hasMarker   whether Contents/Resources has the dev channel marker
 *   hasHelper   whether Contents/Resources has the native helper
 *   identity    the certificate SHA-1 about to be used
 */
export function signingProblems(c, { bundleId, hasMarker, hasHelper, identity = c.identity }) {
  const problems = [];
  if (bundleId !== c.bundleId) problems.push(`the app is ${bundleId}, not ${c.bundleId}; the ${c.name} identity signs only ${c.appName}`);
  if (c.needsChannelMarker && !hasMarker) problems.push("the app has no dev channel marker, so it would use the installed app's data");
  if (!c.needsChannelMarker && hasMarker) problems.push("the app has the dev channel marker, so it would use the dev app's data");
  if (!hasHelper) problems.push("the app has no native helper");
  if (!/^[0-9A-F]{40}$/i.test(identity)) problems.push(`the ${c.name} identity isn't set up (no certificate SHA-1)`);
  for (const other of Object.values(CHANNELS)) {
    if (other !== c && other.identity.toUpperCase() === String(identity).toUpperCase()) {
      problems.push(`that's the ${other.name} certificate; ${c.name} and ${other.name} identities must stay separate`);
    }
  }
  return problems;
}

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

/** The user keychain search list, as paths. */
export function searchList(run = sh) {
  return run("security", ["list-keychains", "-d", "user"])
    .split("\n")
    .map((l) => l.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

/**
 * Runs `fn` with the channel's keychain unlocked and on the search list, then puts the exact
 * previous search list back, also on failure or a signal.
 */
export function withKeychain(c, fn, { run = sh, paths = signingPaths(c) } = {}) {
  if (!fs.existsSync(paths.keychain) || !fs.existsSync(paths.passwordFile)) {
    throw new Error(`The ${c.name} signing keychain isn't set up (${paths.dir}). Run: node scripts/setup-signing.mjs ${c.name}`);
  }
  const original = searchList(run);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    run("security", ["list-keychains", "-d", "user", "-s", ...original]);
    const now = searchList(run);
    if (JSON.stringify(now) !== JSON.stringify(original)) {
      console.error(`⚠ The keychain search list differs from before:\n  before: ${original.join(", ")}\n  now:    ${now.join(", ")}`);
    }
  };
  const onSignal = () => {
    restore();
    process.exit(130);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, onSignal);
  try {
    if (!original.includes(paths.keychain)) run("security", ["list-keychains", "-d", "user", "-s", ...original, paths.keychain]);
    run("security", ["unlock-keychain", "-p", fs.readFileSync(paths.passwordFile, "utf8").trim(), paths.keychain]);
    return fn(paths);
  } finally {
    restore();
    for (const s of signals) process.off(s, onSignal);
  }
}

/** The designated requirement of signed code, from codesign. */
export function designatedRequirement(target, run = sh) {
  const out = run("codesign", ["-d", "-r-", target]);
  return out.match(/designated => (.*)/)?.[1] ?? null;
}

/**
 * Signs `app` (and its native helper) for channel `c`, then verifies both signatures and their
 * designated requirements. Returns the requirements.
 */
export function signApp(c, app, { run = sh, paths = signingPaths(c) } = {}) {
  if (!fs.existsSync(app)) throw new Error(`No app at ${app}`);
  const resources = path.join(app, "Contents/Resources");
  const helper = path.join(resources, "pokepets-helper");
  const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", path.join(app, "Contents/Info.plist")]).trim();
  const problems = signingProblems(c, {
    bundleId,
    hasMarker: fs.existsSync(path.join(resources, CHANNEL_FILE)),
    hasHelper: fs.existsSync(helper),
  });
  if (problems.length) throw new Error(`Refusing to sign ${path.basename(app)}: ${problems.join("; ")}.`);

  withKeychain(
    c,
    ({ keychain }) => {
      const sign = (target, extra = []) => run("codesign", ["--force", "--keychain", keychain, "--sign", c.identity, "--timestamp=none", ...extra, target]);
      // The helper first (it's in Resources, which --deep doesn't descend into), then everything else.
      sign(helper, ["--identifier", c.helperId]);
      sign(app, ["--deep"]);
    },
    { run, paths },
  );

  run("codesign", ["--verify", "--deep", "--strict", app]);
  run("codesign", ["--verify", "--strict", helper]);
  const result = { app: designatedRequirement(app, run), helper: designatedRequirement(helper, run) };
  if (result.app !== requirementFor(c)) throw new Error(`Unexpected app signature: ${result.app}`);
  if (result.helper !== requirementFor(c, c.helperId)) throw new Error(`Unexpected helper signature: ${result.helper}`);
  return result;
}

/**
 * Creates the channel's identity: a self-signed code-signing certificate whose private key is
 * generated in a private temp folder, imported non-extractable into a new keychain of its own,
 * and then deleted. Refuses if the keychain already exists. Leaves the search list and default
 * keychain as they were. Returns the certificate's SHA-1, to pin in CHANNELS.
 */
export function setupIdentity(c, { run = sh, paths = signingPaths(c) } = {}) {
  if (fs.existsSync(paths.keychain)) throw new Error(`${paths.keychain} already exists; leaving it alone.`);
  const before = { list: searchList(run), def: run("security", ["default-keychain", "-d", "user"]).trim() };
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.dir, 0o700);
  const password = run("openssl", ["rand", "-hex", "32"]).trim();
  fs.writeFileSync(paths.passwordFile, password, { mode: 0o600 });
  const tmp = fs.mkdtempSync(path.join(paths.dir, "gen."));
  fs.chmodSync(tmp, 0o700);
  try {
    run("security", ["create-keychain", "-p", password, paths.keychain]);
    fs.chmodSync(paths.keychain, 0o600);
    // create-keychain appends the new keychain to the search list; put the old list back.
    run("security", ["list-keychains", "-d", "user", "-s", ...before.list]);
    run("security", ["set-keychain-settings", "-l", "-u", "-t", "3600", paths.keychain]);
    const cnf = path.join(tmp, "ext.cnf");
    fs.writeFileSync(
      cnf,
      [
        "[req]",
        "distinguished_name = dn",
        "prompt = no",
        "x509_extensions = ext",
        "[dn]",
        `CN = ${c.commonName}`,
        `O = ${c.organization}`,
        "[ext]",
        "basicConstraints = critical,CA:false",
        "keyUsage = critical,digitalSignature",
        "extendedKeyUsage = critical,codeSigning",
        "subjectKeyIdentifier = hash",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const key = path.join(tmp, "key.pem");
    const cert = path.join(tmp, "cert.pem");
    const p12 = path.join(tmp, "id.p12");
    run("openssl", ["req", "-x509", "-newkey", "rsa:3072", "-nodes", "-sha256", "-days", "3650", "-config", cnf, "-keyout", key, "-out", cert]);
    const p12Password = run("openssl", ["rand", "-hex", "16"]).trim();
    run("openssl", ["pkcs12", "-export", "-inkey", key, "-in", cert, "-name", c.commonName, "-out", p12, "-passout", `pass:${p12Password}`]);
    // -x: the private key can never be exported. -T: only codesign may use it without asking.
    run("security", ["import", p12, "-k", paths.keychain, "-P", p12Password, "-x", "-T", "/usr/bin/codesign"]);
    run("security", ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, paths.keychain]);
    const sha1 = run("openssl", ["x509", "-in", cert, "-noout", "-fingerprint", "-sha1"]).trim().split("=")[1].replace(/:/g, "");
    fs.copyFileSync(cert, paths.certFile);
    fs.chmodSync(paths.certFile, 0o600);
    return sha1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    const after = { list: searchList(run), def: run("security", ["default-keychain", "-d", "user"]).trim() };
    if (JSON.stringify(after.list) !== JSON.stringify(before.list)) run("security", ["list-keychains", "-d", "user", "-s", ...before.list]);
    if (after.def !== before.def) console.error(`⚠ The default keychain changed: ${before.def} → ${after.def}`);
  }
}
