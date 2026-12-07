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
// Everything about an identity is machine-local, in its own folder, never in the repository:
//   ~/Library/Application Support/Agent PokePets <Dev|Release> Signing/
//     signing.keychain-db   its own keychain (never the login keychain)
//     keychain-password     the keychain's random password
//     identity.json         which certificate this machine signs with (its SHA-1)
//     *.cer                 the certificate (public)
// The folder and files are readable only by you. Everyone who builds the app makes their own
// identities with `npm run setup:signing -- <dev|release>`; no code change is needed.
//
// The private key is created in a private temp folder, imported non-extractable and deleted; it is
// never exported. Passwords go to `security` on stdin, never on its command line, and are redacted
// from any error, so they don't show up in `ps` or logs. codesign only finds keys in keychains on
// the search list, so the keychain is added for the few seconds of signing and the exact previous
// list is put back afterwards, even on failure or Ctrl-C. Nothing else about the Keychain, trust
// settings or Gatekeeper is changed.
//
// A channel signs only its own bundle id, with only its own certificate, and the result is checked
// against the channel's exact designated requirement.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROD_ID = "com.osirispatience.agent-pokepets";
export const DEV_ID = "com.osirispatience.agent-pokepets.dev";
export const CHANNEL_FILE = "pokepets-channel.json";
export const IDENTITY_FILE = "identity.json";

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
    needsChannelMarker: false,
  }),
});

export function channel(name) {
  const c = CHANNELS[name];
  if (!c) throw new Error(`Unknown signing channel "${name}". Use dev or release.`);
  return c;
}

/**
 * Where a channel's identity lives. POKEPETS_SIGNING_ROOT moves every channel's folder (for
 * tests, or to keep identities somewhere else); by default it's ~/Library/Application Support.
 */
export function signingPaths(c, { home = os.homedir(), env = process.env } = {}) {
  const root = env.POKEPETS_SIGNING_ROOT || path.join(home, "Library/Application Support");
  const dir = path.join(root, c.folder);
  return {
    dir,
    keychain: path.join(dir, "signing.keychain-db"),
    passwordFile: path.join(dir, "keychain-password"),
    certFile: path.join(dir, c.certFile),
    identityFile: path.join(dir, IDENTITY_FILE),
  };
}

const SHA1 = /^[0-9A-F]{40}$/;

/** SHA-1 of a certificate (PEM or DER), uppercase hex: the fingerprint codesign and macOS use. */
export function certSha1(data) {
  const text = data.toString("latin1");
  const pem = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(text);
  const der = pem ? Buffer.from(pem[1].replace(/\s+/g, ""), "base64") : data;
  return crypto.createHash("sha1").update(der).digest("hex").toUpperCase();
}

/**
 * Why a channel's identity.json can't be trusted, or [] if it can. Pure, so it's unit-tested.
 *   record  the parsed file (or null if it isn't valid JSON)
 *   stat    { mode, uid } of the file; myUid the current user's uid
 *   certSha1  SHA-1 of the channel's certificate file, or null if it's missing
 */
export function identityProblems(c, record, { stat, myUid, certSha1: cert }) {
  const problems = [];
  if (!record || typeof record !== "object") return ["it isn't valid JSON"];
  if (record.channel !== c.name) problems.push(`it's for the "${record.channel}" channel, not "${c.name}"`);
  if (!SHA1.test(String(record.sha1 ?? ""))) problems.push("it has no certificate SHA-1 (40 uppercase hex digits)");
  if (stat && myUid !== undefined && stat.uid !== myUid) problems.push("it's owned by another user");
  if (stat && stat.mode & 0o022) problems.push("other users can change it (run: chmod 600 on it)");
  if (cert === null) problems.push(`the certificate ${c.certFile} is missing`);
  else if (cert && SHA1.test(String(record.sha1 ?? "")) && cert !== record.sha1) problems.push(`it names ${record.sha1}, but ${c.certFile} is ${cert}`);
  return problems;
}

/**
 * The certificate this machine signs `c` with, from its identity.json. Throws with what to run
 * when the identity isn't set up.
 */
export function loadIdentity(c, { paths = signingPaths(c) } = {}) {
  if (!fs.existsSync(paths.identityFile)) {
    const hint = fs.existsSync(paths.keychain) ? `npm run setup:signing -- ${c.name} --adopt` : `npm run setup:signing -- ${c.name}`;
    throw new Error(`The ${c.name} signing identity isn't set up on this Mac (no ${paths.identityFile}). Run: ${hint}`);
  }
  let record = null;
  try {
    record = JSON.parse(fs.readFileSync(paths.identityFile, "utf8"));
  } catch {}
  const stat = fs.statSync(paths.identityFile);
  const cert = fs.existsSync(paths.certFile) ? certSha1(fs.readFileSync(paths.certFile)) : null;
  const problems = identityProblems(c, record, { stat, myUid: process.getuid?.(), certSha1: cert });
  if (problems.length) throw new Error(`${paths.identityFile} can't be used: ${problems.join("; ")}.`);
  return { sha1: record.sha1, commonName: record.commonName ?? c.commonName };
}

/** The other channels' certificates on this Mac, by channel name, for keeping identities apart. */
export function otherIdentities(c, { pathsFor = (o) => signingPaths(o) } = {}) {
  const out = {};
  for (const o of Object.values(CHANNELS)) {
    if (o === c) continue;
    try {
      out[o.name] = loadIdentity(o, { paths: pathsFor(o) }).sha1;
    } catch {}
  }
  return out;
}

/** The designated requirement a correctly signed app (or its helper) has. */
export function requirementFor(c, identity, identifier = c.bundleId) {
  if (!SHA1.test(String(identity ?? "").toUpperCase())) throw new Error(`requirementFor needs the ${c.name} certificate SHA-1`);
  return `identifier "${identifier}" and certificate root = H"${identity.toLowerCase()}"`;
}

/**
 * Why `c` must not sign this app, or [] if it may. Pure, so it's unit-tested.
 *   bundleId    the app's CFBundleIdentifier
 *   hasMarker   whether Contents/Resources has the dev channel marker
 *   hasHelper   whether Contents/Resources has the native helper
 *   identity    the certificate SHA-1 about to be used (left out: check only the app)
 *   others      the other channels' certificate SHA-1s on this Mac, by channel name
 */
export function signingProblems(c, { bundleId, hasMarker, hasHelper, identity, others = {} }) {
  const problems = [];
  if (bundleId !== c.bundleId) problems.push(`the app is ${bundleId}, not ${c.bundleId}; the ${c.name} identity signs only ${c.appName}`);
  if (c.needsChannelMarker && !hasMarker) problems.push("the app has no dev channel marker, so it would use the installed app's data");
  if (!c.needsChannelMarker && hasMarker) problems.push("the app has the dev channel marker, so it would use the dev app's data");
  if (!hasHelper) problems.push("the app has no native helper");
  if (identity === undefined) return problems;
  if (!SHA1.test(String(identity ?? "").toUpperCase())) problems.push(`the ${c.name} identity isn't set up (no certificate SHA-1)`);
  for (const [name, sha1] of Object.entries(others)) {
    if (name !== c.name && sha1 && String(sha1).toUpperCase() === String(identity).toUpperCase()) {
      problems.push(`that's the ${name} certificate; ${c.name} and ${name} identities must stay separate`);
    }
  }
  return problems;
}

// ---------- running tools without leaking secrets ----------

const sh = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });

/**
 * A `security -i` script: one command per line, every argument quoted. Arguments that could break
 * the quoting are refused rather than escaped.
 */
export function securityScript([command, ...args]) {
  if (!/^[a-z][a-z-]*$/.test(command)) throw new Error(`Not a security command: ${command}`);
  for (const a of args) if (/["\\\n\r]/.test(String(a))) throw new Error("A security argument contains a quote, backslash or newline.");
  return `${[command, ...args.map((a) => (/^-[A-Za-z]$/.test(a) ? a : `"${a}"`))].join(" ")}\n`;
}

/** Runs one `security` command with its arguments on stdin, so secrets in them aren't on any command line. */
export function securityStdin(run, args) {
  return run("security", ["-i"], { input: securityScript(args) });
}

/** A copy of `err` with every secret replaced by ***, in its message and output. */
export function redact(err, secrets) {
  const hide = (v) => {
    if (v === undefined || v === null) return v;
    let s = Buffer.isBuffer(v) ? v.toString("utf8") : String(v);
    for (const x of secrets) if (x) s = s.split(x).join("***");
    return s;
  };
  const out = new Error(hide(err?.message ?? err));
  for (const k of ["stderr", "stdout", "status", "code", "signal"]) if (err?.[k] !== undefined) out[k] = k === "stderr" || k === "stdout" ? hide(err[k]) : err[k];
  return out;
}

/** `run`, but any error it throws has `secrets` redacted. */
export function redacting(run, secrets) {
  return (cmd, args, opts) => {
    try {
      return run(cmd, args, opts);
    } catch (err) {
      throw redact(err, secrets);
    }
  };
}

/** The secrets that must never appear in an artifact or a log: the channel keychain's password. */
export function signingSecrets(c, { paths = signingPaths(c) } = {}) {
  return fs.existsSync(paths.passwordFile) ? [fs.readFileSync(paths.passwordFile, "utf8").trim()].filter(Boolean) : [];
}

const MATERIAL_NAMES = [/\.(keychain(-db)?|p12|pfx|p8)$/i, /^keychain-password$/i, /^key\.pem$/i, /^private[-_.]?key/i];
const KEY_HEADER = Buffer.from("PRIVATE KEY-----");

/**
 * Signing material under `root` (a folder or file): key and keychain files by name, and in any
 * file's bytes a PEM private key block or one of `secrets`. Symlinks aren't followed. Returns
 * problems, [] if clean.
 */
export function findSigningMaterial(root, { secrets = [] } = {}) {
  const problems = [];
  const needles = secrets.filter((s) => s && s.length >= 8).map((s) => Buffer.from(s));
  const visit = (p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p)) visit(path.join(p, e));
      return;
    }
    if (!st.isFile()) return;
    const rel = path.relative(root, p) || path.basename(p);
    if (MATERIAL_NAMES.some((re) => re.test(path.basename(p)))) problems.push(`${rel}: looks like a key or keychain file`);
    const data = fs.readFileSync(p);
    if (needles.some((n) => data.includes(n))) problems.push(`${rel}: contains a signing keychain password`);
    for (let i = data.indexOf(KEY_HEADER); i !== -1; i = data.indexOf(KEY_HEADER, i + 1)) {
      // "-----BEGIN ... PRIVATE KEY-----" followed by base64 is a key; the bare header is a string in TLS libraries.
      const start = data.lastIndexOf("-----BEGIN ", i);
      const body = data.subarray(i + KEY_HEADER.length, i + KEY_HEADER.length + 80).toString("latin1");
      if (start !== -1 && i - start < 40 && /^\s*[A-Za-z0-9+/=]{60,}/.test(body.replace(/\r?\n/g, ""))) {
        problems.push(`${rel}: contains a PEM private key`);
        break;
      }
    }
  };
  visit(root);
  return problems;
}

// ---------- the Keychain ----------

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
export function withKeychain(c, fn, { run: rawRun = sh, paths = signingPaths(c) } = {}) {
  if (!fs.existsSync(paths.keychain) || !fs.existsSync(paths.passwordFile)) {
    throw new Error(`The ${c.name} signing keychain isn't set up (${paths.dir}). Run: npm run setup:signing -- ${c.name}`);
  }
  const password = fs.readFileSync(paths.passwordFile, "utf8").trim();
  const run = redacting(rawRun, [password]);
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
    securityStdin(run, ["unlock-keychain", "-p", password, paths.keychain]);
    return fn(paths, run);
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
 * Signs `app` (and its native helper) for channel `c` with this Mac's identity for it, then
 * verifies both signatures and their designated requirements. Returns the requirements.
 */
export function signApp(c, app, { run = sh, paths = signingPaths(c), identity, others } = {}) {
  if (!fs.existsSync(app)) throw new Error(`No app at ${app}`);
  const resources = path.join(app, "Contents/Resources");
  const helper = path.join(resources, "pokepets-helper");
  const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", path.join(app, "Contents/Info.plist")]).trim();
  const app0 = { bundleId, hasMarker: fs.existsSync(path.join(resources, CHANNEL_FILE)), hasHelper: fs.existsSync(helper) };
  // The app first, so the wrong app is refused before the identity is even looked up.
  let problems = signingProblems(c, app0);
  if (problems.length) throw new Error(`Refusing to sign ${path.basename(app)}: ${problems.join("; ")}.`);
  const sha1 = identity ?? loadIdentity(c, { paths }).sha1;
  problems = signingProblems(c, { ...app0, identity: sha1, others: others ?? otherIdentities(c) });
  if (problems.length) throw new Error(`Refusing to sign ${path.basename(app)}: ${problems.join("; ")}.`);

  withKeychain(
    c,
    ({ keychain }, krun) => {
      const sign = (target, extra = []) => krun("codesign", ["--force", "--keychain", keychain, "--sign", sha1, "--timestamp=none", ...extra, target]);
      // The helper first (it's in Resources, which --deep doesn't descend into), then everything else.
      sign(helper, ["--identifier", c.helperId]);
      sign(app, ["--deep"]);
    },
    { run, paths },
  );

  run("codesign", ["--verify", "--deep", "--strict", app]);
  run("codesign", ["--verify", "--strict", helper]);
  const result = { app: designatedRequirement(app, run), helper: designatedRequirement(helper, run), identity: sha1 };
  if (result.app !== requirementFor(c, sha1)) throw new Error(`Unexpected app signature: ${result.app}`);
  if (result.helper !== requirementFor(c, sha1, c.helperId)) throw new Error(`Unexpected helper signature: ${result.helper}`);
  return result;
}

/** Records which certificate this Mac signs `c` with, readable only by you. */
export function writeIdentity(c, paths, sha1) {
  const record = { channel: c.name, commonName: c.commonName, sha1, keychain: path.basename(paths.keychain), recordedAt: new Date().toISOString() };
  const tmp = `${paths.identityFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, paths.identityFile);
  return record;
}

/**
 * Creates the channel's identity: a self-signed code-signing certificate whose private key is
 * generated in a private temp folder, imported non-extractable into a new keychain of its own,
 * and then deleted. Records the certificate in identity.json. Refuses if the keychain already
 * exists. Leaves the search list and default keychain as they were. Returns the SHA-1.
 */
export function setupIdentity(c, { run: rawRun = sh, paths = signingPaths(c) } = {}) {
  if (fs.existsSync(paths.keychain)) throw new Error(`${paths.keychain} already exists; leaving it alone. To record it, run: npm run setup:signing -- ${c.name} --adopt`);
  const secrets = [];
  const run = redacting(rawRun, secrets);
  const before = { list: searchList(run), def: run("security", ["default-keychain", "-d", "user"]).trim() };
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.dir, 0o700);
  const password = crypto.randomBytes(32).toString("hex");
  const p12Password = crypto.randomBytes(16).toString("hex");
  secrets.push(password, p12Password);
  fs.writeFileSync(paths.passwordFile, password, { mode: 0o600 });
  const tmp = fs.mkdtempSync(path.join(paths.dir, "gen."));
  fs.chmodSync(tmp, 0o700);
  try {
    securityStdin(run, ["create-keychain", "-p", password, paths.keychain]);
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
    // The p12 password goes through the environment, not the command line.
    run("openssl", ["pkcs12", "-export", "-inkey", key, "-in", cert, "-name", c.commonName, "-out", p12, "-passout", "env:POKEPETS_P12_PASSWORD"], {
      env: { ...process.env, POKEPETS_P12_PASSWORD: p12Password },
    });
    fs.rmSync(key, { force: true });
    // -x: the private key can never be exported. -T: only codesign may use it without asking.
    securityStdin(run, ["import", p12, "-k", paths.keychain, "-P", p12Password, "-x", "-T", "/usr/bin/codesign"]);
    securityStdin(run, ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, paths.keychain]);
    const sha1 = certSha1(fs.readFileSync(cert));
    fs.copyFileSync(cert, paths.certFile);
    fs.chmodSync(paths.certFile, 0o600);
    writeIdentity(c, paths, sha1);
    return sha1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    const after = { list: searchList(run), def: run("security", ["default-keychain", "-d", "user"]).trim() };
    if (JSON.stringify(after.list) !== JSON.stringify(before.list)) run("security", ["list-keychains", "-d", "user", "-s", ...before.list]);
    if (after.def !== before.def) console.error(`⚠ The default keychain changed: ${before.def} → ${after.def}`);
  }
}

/**
 * Records an identity made before identity.json existed: takes the SHA-1 of the certificate file
 * in the channel folder and checks the keychain holds that certificate with its private key. Reads
 * the keychain only. Returns the SHA-1.
 */
export function adoptIdentity(c, { run = sh, paths = signingPaths(c), others = otherIdentities(c) } = {}) {
  if (fs.existsSync(paths.identityFile)) throw new Error(`${paths.identityFile} already exists; leaving it alone.`);
  for (const f of [paths.keychain, paths.passwordFile, paths.certFile]) if (!fs.existsSync(f)) throw new Error(`No ${f}; nothing to adopt. Run: npm run setup:signing -- ${c.name}`);
  const sha1 = certSha1(fs.readFileSync(paths.certFile));
  const listed = run("security", ["find-identity", "-p", "codesigning", paths.keychain]);
  if (!new RegExp(`\\b${sha1}\\b`).test(listed)) throw new Error(`${paths.keychain} has no code-signing identity for ${c.certFile} (${sha1}).`);
  for (const [name, other] of Object.entries(others)) if (other === sha1) throw new Error(`That's the ${name} certificate; ${c.name} and ${name} identities must stay separate.`);
  writeIdentity(c, paths, sha1);
  return sha1;
}
