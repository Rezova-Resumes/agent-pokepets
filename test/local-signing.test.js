"use strict";
// Local signing: the guards that keep the dev and release identities apart, the machine-local
// identity record, and that passwords and keys never reach a command line, a log or an artifact.
// No real Keychain, codesign or openssl: tools are faked.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const load = () => import("../scripts/lib/local-signing.mjs");
const ROOT = path.join(__dirname, "..");
const DEV_SHA = "1111111111111111111111111111111111111111";
const REL_SHA = "2222222222222222222222222222222222222222";

function tmpdir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pp-sign-test-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A fake PEM certificate and its SHA-1 (over the decoded bytes, as for a real one). */
function fakeCert(seed) {
  const der = crypto.createHash("sha512").update(seed).digest();
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString("base64")}\n-----END CERTIFICATE-----\n`;
  return { pem, sha1: crypto.createHash("sha1").update(der).digest("hex").toUpperCase() };
}

test("no certificate fingerprints in tracked source: identities are machine-local", () => {
  const files = ["scripts/lib/local-signing.mjs", "scripts/setup-signing.mjs", "scripts/sign-dev.mjs", "scripts/sign-release.mjs", "scripts/release.mjs", "scripts/install-app.mjs", "package.json", "README.md"];
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.doesNotMatch(text, /\b[0-9A-Fa-f]{40}\b/, `${f} has a 40-hex-digit fingerprint`);
  }
});

test("dev and release use different keychains, bundle ids and helper ids; the root can move", async () => {
  const { CHANNELS, signingPaths } = await load();
  const { dev, release } = CHANNELS;
  assert.equal(dev.identity, undefined);
  assert.equal(release.identity, undefined);
  assert.notEqual(dev.bundleId, release.bundleId);
  assert.notEqual(dev.helperId, release.helperId);
  assert.notEqual(dev.commonName, release.commonName);
  const a = signingPaths(dev, { home: "/Users/x", env: {} });
  const b = signingPaths(release, { home: "/Users/x", env: {} });
  assert.notEqual(a.dir, b.dir);
  assert.notEqual(a.keychain, b.keychain);
  assert.equal(b.keychain, "/Users/x/Library/Application Support/Agent PokePets Release Signing/signing.keychain-db");
  assert.equal(b.identityFile, "/Users/x/Library/Application Support/Agent PokePets Release Signing/identity.json");
  assert.equal(signingPaths(release, { home: "/Users/x", env: { POKEPETS_SIGNING_ROOT: "/tmp/s" } }).dir, "/tmp/s/Agent PokePets Release Signing");
  // The release bundle id is the installed app's, which locates its saves and permissions.
  assert.equal(release.bundleId, "com.osirispatience.agent-pokepets");
  assert.equal(release.helperId, "com.osirispatience.agent-pokepets.native-helper");
});

test("each identity signs only its own app", async () => {
  const { CHANNELS, signingProblems } = await load();
  const { dev, release } = CHANNELS;
  const prodApp = { bundleId: release.bundleId, hasMarker: false, hasHelper: true };
  const devApp = { bundleId: dev.bundleId, hasMarker: true, hasHelper: true };
  assert.deepEqual(signingProblems(release, { ...prodApp, identity: REL_SHA }), []);
  assert.deepEqual(signingProblems(dev, { ...devApp, identity: DEV_SHA }), []);
  assert.match(signingProblems(release, devApp).join(" "), /not com\.osirispatience\.agent-pokepets;.*dev channel marker/);
  assert.match(signingProblems(dev, prodApp).join(" "), /not com\.osirispatience\.agent-pokepets\.dev;.*no dev channel marker/);
  assert.match(signingProblems(release, { ...prodApp, hasMarker: true }).join(" "), /dev channel marker/);
  assert.match(signingProblems(release, { ...prodApp, hasHelper: false }).join(" "), /no native helper/);
});

test("a channel refuses the other channel's certificate or a missing one", async () => {
  const { CHANNELS, signingProblems } = await load();
  const { dev, release } = CHANNELS;
  const prodApp = { bundleId: release.bundleId, hasMarker: false, hasHelper: true };
  const devApp = { bundleId: dev.bundleId, hasMarker: true, hasHelper: true };
  assert.match(signingProblems(release, { ...prodApp, identity: DEV_SHA.toLowerCase(), others: { dev: DEV_SHA } }).join(" "), /dev certificate/);
  assert.match(signingProblems(dev, { ...devApp, identity: REL_SHA, others: { release: REL_SHA } }).join(" "), /release certificate/);
  assert.match(signingProblems(release, { ...prodApp, identity: "PENDING" }).join(" "), /isn't set up/);
  assert.match(signingProblems(release, { ...prodApp, identity: null }).join(" "), /isn't set up/);
});

test("designated requirements pin the bundle id and this Mac's certificate", async () => {
  const { CHANNELS, requirementFor, channel } = await load();
  const { release, dev } = CHANNELS;
  assert.equal(requirementFor(release, REL_SHA), `identifier "com.osirispatience.agent-pokepets" and certificate root = H"${REL_SHA.toLowerCase()}"`);
  assert.equal(requirementFor(release, REL_SHA, release.helperId), `identifier "com.osirispatience.agent-pokepets.native-helper" and certificate root = H"${REL_SHA.toLowerCase()}"`);
  assert.equal(requirementFor(dev, DEV_SHA), `identifier "com.osirispatience.agent-pokepets.dev" and certificate root = H"${DEV_SHA.toLowerCase()}"`);
  assert.throws(() => requirementFor(release), /needs the release certificate/);
  assert.throws(() => channel("prod"), /Unknown signing channel/);
});

test("certSha1 matches the fingerprint of the certificate's DER bytes, from PEM or DER", async () => {
  const { certSha1 } = await load();
  const c = fakeCert("x");
  assert.equal(certSha1(Buffer.from(c.pem)), c.sha1);
  const der = Buffer.from(c.pem.split("\n")[1], "base64");
  assert.equal(certSha1(der), c.sha1);
});

test("identity.json must name this channel and match its certificate, and only you may change it", async () => {
  const { CHANNELS, identityProblems } = await load();
  const c = CHANNELS.release;
  const rec = { channel: "release", sha1: REL_SHA };
  const ok = { stat: { mode: 0o100600, uid: 501 }, myUid: 501, certSha1: REL_SHA };
  assert.deepEqual(identityProblems(c, rec, ok), []);
  assert.match(identityProblems(c, null, ok).join(), /valid JSON/);
  assert.match(identityProblems(c, { ...rec, channel: "dev" }, ok).join(), /"dev" channel/);
  assert.match(identityProblems(c, { ...rec, sha1: "abc" }, ok).join(), /no certificate SHA-1/);
  assert.match(identityProblems(c, rec, { ...ok, stat: { mode: 0o100666, uid: 501 } }).join(), /other users can change it/);
  assert.match(identityProblems(c, rec, { ...ok, stat: { mode: 0o100600, uid: 0 } }).join(), /another user/);
  assert.match(identityProblems(c, rec, { ...ok, certSha1: null }).join(), /certificate .* is missing/);
  assert.match(identityProblems(c, rec, { ...ok, certSha1: DEV_SHA }).join(), /names 2222.*but .* is 1111/);
});

test("loadIdentity reads the machine-local record and says what to run when it's missing", async (t) => {
  const { CHANNELS, loadIdentity, signingPaths, writeIdentity, otherIdentities } = await load();
  const root = tmpdir(t);
  const env = { POKEPETS_SIGNING_ROOT: root };
  const c = CHANNELS.release;
  const paths = signingPaths(c, { env });
  assert.throws(() => loadIdentity(c, { paths }), /isn't set up on this Mac.*npm run setup:signing -- release$/);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.keychain, "");
  assert.throws(() => loadIdentity(c, { paths }), /setup:signing -- release --adopt/);
  const cert = fakeCert("release");
  fs.writeFileSync(paths.certFile, cert.pem);
  writeIdentity(c, paths, cert.sha1);
  assert.equal(fs.statSync(paths.identityFile).mode & 0o777, 0o600);
  assert.equal(loadIdentity(c, { paths }).sha1, cert.sha1);
  assert.deepEqual(otherIdentities(CHANNELS.dev, { pathsFor: (o) => signingPaths(o, { env }) }), { release: cert.sha1 });
  // A swapped certificate file is caught.
  fs.writeFileSync(paths.certFile, fakeCert("other").pem);
  assert.throws(() => loadIdentity(c, { paths }), /names .* but agent-pokepets-release\.cer is/);
});

test("signApp refuses the wrong app before looking up the identity or touching the Keychain", async (t) => {
  const { CHANNELS, signApp } = await load();
  const app = tmpdir(t);
  fs.mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents/Resources/pokepets-helper"), "");
  fs.writeFileSync(path.join(app, "Contents/Resources/pokepets-channel.json"), "{}");
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "/usr/libexec/PlistBuddy") return `${CHANNELS.dev.bundleId}\n`;
    throw new Error(`unexpected ${cmd}`);
  };
  assert.throws(() => signApp(CHANNELS.release, app, { run, paths: { identityFile: "/nonexistent" } }), /Refusing to sign.*not com\.osirispatience\.agent-pokepets;/);
  assert.deepEqual(calls.map((c) => c[0]), ["/usr/libexec/PlistBuddy"]);
});

test("security -i scripts quote arguments and refuse ones that could break out", async () => {
  const { securityScript } = await load();
  assert.equal(securityScript(["unlock-keychain", "-p", "abc", "/a b/k.keychain-db"]), 'unlock-keychain -p "abc" "/a b/k.keychain-db"\n');
  assert.throws(() => securityScript(["unlock-keychain", "-p", 'x" ; delete-keychain "y']), /quote/);
  assert.throws(() => securityScript(["a", "x\ny"]), /newline/);
});

test("redact hides secrets in an error's message and output", async () => {
  const { redact, redacting } = await load();
  const err = Object.assign(new Error("Command failed: security unlock-keychain -p s3cr3tpassw0rd k"), { stderr: Buffer.from("bad s3cr3tpassw0rd"), status: 51 });
  const r = redact(err, ["s3cr3tpassw0rd"]);
  assert.equal(r.message, "Command failed: security unlock-keychain -p *** k");
  assert.equal(r.stderr, "bad ***");
  assert.equal(r.status, 51);
  const run = redacting(() => {
    throw err;
  }, ["s3cr3tpassw0rd"]);
  assert.throws(() => run("x", []), (e) => !String(e.message + e.stderr).includes("s3cr3tpassw0rd"));
});

/** A fake `security`/`openssl` that records every call, with any stdin. */
function fakeTools(list) {
  const calls = [];
  const run = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input, env: opts.env });
    if (cmd === "security" && args[0] === "list-keychains" && args[2] === "user" && args.length === 3) return list.map((k) => `    "${k}"`).join("\n");
    if (cmd === "security" && args[0] === "list-keychains") {
      list.splice(0, list.length, ...args.slice(4));
      return "";
    }
    if (cmd === "security" && args[0] === "default-keychain") return '    "/Users/x/Library/Keychains/login.keychain-db"';
    if (cmd === "security" && args[0] === "-i") {
      if (/^create-keychain/.test(opts.input)) {
        const kc = /"([^"]+)"\n$/.exec(opts.input)[1];
        fs.writeFileSync(kc, "kc");
        list.push(kc); // like the real one, it adds itself to the search list
      }
      return "";
    }
    if (cmd === "security") return "";
    if (cmd === "openssl" && args[0] === "req") {
      fs.writeFileSync(args[args.indexOf("-keyout") + 1], "-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n");
      fs.writeFileSync(args[args.indexOf("-out") + 1], fakeCert("new").pem);
      return "";
    }
    if (cmd === "openssl" && args[0] === "pkcs12") {
      fs.writeFileSync(args[args.indexOf("-out") + 1], "p12");
      return "";
    }
    if (cmd === "codesign") return "";
    throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
  };
  return { run, calls };
}

test("setupIdentity keeps passwords off command lines, deletes the private key and records the identity", async (t) => {
  const { CHANNELS, setupIdentity, signingPaths, loadIdentity } = await load();
  const root = tmpdir(t);
  const c = CHANNELS.release;
  const paths = signingPaths(c, { env: { POKEPETS_SIGNING_ROOT: root } });
  const list = ["/Users/x/Library/Keychains/login.keychain-db"];
  const { run, calls } = fakeTools(list);
  const sha1 = setupIdentity(c, { run, paths });
  assert.equal(sha1, fakeCert("new").sha1);
  const password = fs.readFileSync(paths.passwordFile, "utf8");
  assert.match(password, /^[0-9a-f]{64}$/);
  // No password on any command line; the keychain password reaches security only on stdin.
  const p12 = calls.find((x) => x.cmd === "openssl" && x.args[0] === "pkcs12").env.POKEPETS_P12_PASSWORD;
  for (const x of calls) for (const secret of [password, p12]) assert.ok(!x.args.join(" ").includes(secret), `${x.cmd} ${x.args[0]} has a secret in argv`);
  assert.ok(calls.filter((x) => x.input?.includes(password)).length >= 2);
  // The search list is back as it was; the temp folder with the key is gone.
  assert.deepEqual(list, ["/Users/x/Library/Keychains/login.keychain-db"]);
  assert.deepEqual(fs.readdirSync(paths.dir).filter((f) => f.startsWith("gen.")), []);
  for (const f of [paths.passwordFile, paths.certFile, paths.identityFile, paths.keychain]) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  assert.equal(fs.statSync(paths.dir).mode & 0o777, 0o700);
  assert.equal(loadIdentity(c, { paths }).sha1, sha1);
  assert.throws(() => setupIdentity(c, { run, paths }), /already exists/);
});

test("withKeychain unlocks over stdin, redacts failures and restores the search list", async (t) => {
  const { CHANNELS, withKeychain, signingPaths } = await load();
  const root = tmpdir(t);
  const c = CHANNELS.dev;
  const paths = signingPaths(c, { env: { POKEPETS_SIGNING_ROOT: root } });
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.keychain, "kc");
  fs.writeFileSync(paths.passwordFile, "0123456789abcdef0123456789abcdef");
  const list = ["/k/login.keychain-db"];
  const { run, calls } = fakeTools(list);
  const failing = (cmd, args, opts) => {
    if (cmd === "codesign") throw Object.assign(new Error(`Command failed: codesign 0123456789abcdef0123456789abcdef`), { stderr: "0123456789abcdef0123456789abcdef" });
    return run(cmd, args, opts);
  };
  assert.throws(
    () => withKeychain(c, (_p, krun) => krun("codesign", []), { run: failing, paths }),
    (e) => !`${e.message}${e.stderr}`.includes("0123456789abcdef0123456789abcdef"),
  );
  assert.deepEqual(list, ["/k/login.keychain-db"]);
  const unlock = calls.find((x) => x.input?.startsWith("unlock-keychain"));
  assert.ok(unlock && unlock.args.join(" ") === "-i");
  for (const x of calls) assert.ok(!x.args.join(" ").includes("0123456789abcdef0123456789abcdef"));
});

test("adoptIdentity records an existing identity only if its keychain holds that certificate", async (t) => {
  const { CHANNELS, adoptIdentity, signingPaths, loadIdentity } = await load();
  const root = tmpdir(t);
  const c = CHANNELS.release;
  const paths = signingPaths(c, { env: { POKEPETS_SIGNING_ROOT: root } });
  assert.throws(() => adoptIdentity(c, { paths, others: {} }), /nothing to adopt/);
  fs.mkdirSync(paths.dir, { recursive: true });
  const cert = fakeCert("old");
  for (const [f, v] of [[paths.keychain, "kc"], [paths.passwordFile, "pw"], [paths.certFile, cert.pem]]) fs.writeFileSync(f, v);
  const listing = (sha) => () => `  1) ${sha} "Agent PokePets Release (Local)" (CSSMERR_TP_NOT_TRUSTED)\n     1 identities found\n`;
  assert.throws(() => adoptIdentity(c, { paths, others: {}, run: listing(REL_SHA) }), /has no code-signing identity/);
  assert.throws(() => adoptIdentity(c, { paths, others: { dev: cert.sha1 }, run: listing(cert.sha1) }), /dev certificate/);
  assert.equal(adoptIdentity(c, { paths, others: {}, run: listing(cert.sha1) }), cert.sha1);
  assert.equal(loadIdentity(c, { paths }).sha1, cert.sha1);
  assert.throws(() => adoptIdentity(c, { paths, others: {}, run: listing(cert.sha1) }), /already exists/);
});

test("findSigningMaterial flags keychains, keys and passwords, not TLS library strings", async (t) => {
  const { findSigningMaterial } = await load();
  const root = tmpdir(t);
  const app = path.join(root, "A.app/Contents");
  fs.mkdirSync(path.join(app, "Resources"), { recursive: true });
  fs.writeFileSync(path.join(app, "Resources/app.asar"), "...-----BEGIN PRIVATE KEY-----\x00%s-----BEGIN RSA PRIVATE KEY-----\x00...");
  fs.symlinkSync("/etc/hosts", path.join(app, "link"));
  assert.deepEqual(findSigningMaterial(path.join(root, "A.app"), { secrets: ["topsecretpassword"] }), []);
  fs.writeFileSync(path.join(app, "Resources/notes.txt"), "pw=topsecretpassword");
  fs.writeFileSync(path.join(app, "Resources/id.pem"), `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\n-----END PRIVATE KEY-----\n`);
  fs.writeFileSync(path.join(app, "Resources/signing.keychain-db"), "");
  fs.writeFileSync(path.join(app, "Resources/keychain-password"), "");
  const found = findSigningMaterial(path.join(root, "A.app"), { secrets: ["topsecretpassword"] }).join("\n");
  assert.match(found, /notes\.txt: contains a signing keychain password/);
  assert.match(found, /id\.pem: contains a PEM private key/);
  assert.match(found, /signing\.keychain-db: looks like a key or keychain file/);
  assert.match(found, /keychain-password: looks like a key or keychain file/);
});
