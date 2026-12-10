#!/usr/bin/env node
// Local releases. No CI: everything runs on this Mac. The steps and their safety checks are in
// lib/release-core.mjs; this file supplies the real build, GitHub (through gh) and prompts.
//
//   npm run release -- prepare <patch|minor|major|x.y.z> [--beta] [--dry-run]
//       On a clean, up-to-date main: bump the version, run unit and e2e tests, package with only
//       allowlisted files, sign with the local release identity, validate the app, smoke-test it
//       in a throwaway profile,
//       build the macOS .zip and .dmg and the Windows x64 and arm64 .zips (packaged here,
//       unsigned, checked like the app), write SHA256SUMS and notes, then commit "Release vX" and tag it
//       locally. Nothing leaves this Mac. --dry-run does the same from any clean branch and
//       restores the version files, with no commit or tag.
//   npm run release -- publish <x.y.z> [--confirm <x.y.z>]
//       Asks you to type the version (or takes --confirm), then pushes the release commit and
//       tag in one atomic push, creates a draft GitHub release on the public repo, uploads the
//       files, downloads them to compare checksums, and only then publishes it (a prerelease
//       for betas). Re-run it after any failure; it picks up where it stopped.
//   npm run release -- abort <x.y.z>
//       Drops an unpublished prepared release after checking every piece is the one prepare made.
//
// The app is signed with this Mac's "Agent PokePets Release (Local)" identity (lib/local-signing.mjs;
// its certificate is recorded outside the repo), so macOS keeps its permissions across updates. No
// Developer ID, notarization or Gatekeeper changes. The app, the zip and the dmg are each checked
// for signing material (keychains, keys, the keychain password) before anything is committed. Releases never touch user data: the bundle id and app name, which locate saves and
// settings, are checked on every build.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import * as asar from "@electron/asar";
import { CHANNELS, designatedRequirement, findSigningMaterial, loadIdentity, requirementFor, signApp, signingSecrets } from "./lib/local-signing.mjs";
import { evalWhenReady } from "./lib/devtools.mjs";
import { createOwnership } from "./lib/owned-processes.mjs";
import { auditPackage, secretsIn } from "./lib/package-policy.mjs";
import { abort, prepare, publish, ReleaseError, run as runIn, sha256 } from "./lib/release-core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_NAME = "Agent PokePets";
const BUNDLE_ID = "com.osirispatience.agent-pokepets";
const APP = path.join(ROOT, `dist/${APP_NAME}-darwin-arm64/${APP_NAME}.app`);
const REPO = "Rezova-Resumes/agent-pokepets";
const WIN_ARCHES = ["x64", "arm64"];

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // set in T3 Code terminals; it breaks Electron and packaging

let interrupted = false;
const ctxBase = { root: ROOT, env, interrupted: () => interrupted };
const run = (cmd, args, { capture = false, allowFail = false } = {}) => runIn(ctxBase, cmd, args, { capture, allowFail });
const fail = (msg) => {
  throw new ReleaseError(msg);
};

// ---------- validation ----------

/** Fails if `root` holds signing material: key or keychain files, a private key, the keychain password. */
function checkNoSigningMaterial(root, what) {
  const found = findSigningMaterial(root, { secrets: signingSecrets(CHANNELS.release) });
  if (found.length) fail(`${what} contains signing material:\n  ${found.slice(0, 10).join("\n  ")}`);
}

/** Checks the packaged app. Returns facts for the manifest. */
function validateApp(version, identity) {
  const plist = (key) => run("/usr/libexec/PlistBuddy", ["-c", `Print ${key}`, path.join(APP, "Contents/Info.plist")], { capture: true });
  const facts = {
    version: plist("CFBundleShortVersionString"),
    bundleId: plist("CFBundleIdentifier"),
    name: plist("CFBundleName"),
    agent: plist("LSUIElement"),
  };
  if (facts.version !== version) fail(`Info.plist version ${facts.version}, expected ${version}`);
  // These locate the user's saves, settings and permissions. Changing them would orphan data.
  if (facts.bundleId !== BUNDLE_ID) fail(`bundle id ${facts.bundleId}, expected ${BUNDLE_ID}`);
  if (facts.name !== APP_NAME) fail(`bundle name ${facts.name}, expected ${APP_NAME}`);
  if (facts.agent !== "true") fail("LSUIElement isn't set; the app would show in the Dock");
  run("codesign", ["--verify", "--deep", "--strict", APP], { capture: true });
  // Signed with the release identity, never ad hoc or the dev one: the designated requirement is
  // what macOS ties permissions to, so it must be the same in every release.
  const release = CHANNELS.release;
  facts.requirement = designatedRequirement(APP);
  if (facts.requirement !== requirementFor(release, identity)) fail(`app signature is "${facts.requirement}", expected "${requirementFor(release, identity)}"`);

  // Outside app.asar, Resources holds only what Electron and packager put there, plus the native
  // helper. Never the dev channel marker, which would make the app use the dev app's profile.
  const resources = path.join(APP, "Contents/Resources");
  const stray = fs.readdirSync(resources).filter((f) => !/^(app\.asar|electron\.icns|pokepets-helper|[A-Za-z0-9_]+\.lproj)$/.test(f));
  if (stray.length) fail(`Contents/Resources has unexpected files: ${stray.join(", ")}`);
  // The helper must be the one built from this tree's source, validly signed.
  const helper = path.join(resources, "pokepets-helper");
  if (!fs.existsSync(helper)) fail("Contents/Resources/pokepets-helper is missing");
  if (!sameCode(helper, path.join(ROOT, "dist/helper/pokepets-helper"))) fail("pokepets-helper differs from dist/helper/pokepets-helper");
  run("codesign", ["--verify", "--strict", helper], { capture: true });
  const helperReq = designatedRequirement(helper);
  if (helperReq !== requirementFor(release, identity, release.helperId)) fail(`helper signature is "${helperReq}", expected "${requirementFor(release, identity, release.helperId)}"`);

  // app.asar must be exactly the tracked, allowlisted files, unchanged, with no credentials.
  const archive = path.join(resources, "app.asar");
  const entries = asar.listPackage(archive, { isPack: false });
  const packaged = entries.filter((f) => asar.statFile(archive, f.slice(1)).files === undefined);
  const tracked = run("git", ["ls-files"], { capture: true }).split("\n").filter(Boolean).map((f) => `/${f}`);
  const problems = auditPackage(packaged, tracked);
  for (const f of packaged) {
    const data = asar.extractFile(archive, f.slice(1));
    if (f !== "/package.json" && !data.equals(fs.readFileSync(path.join(ROOT, f)))) problems.push(`${f} differs from the working tree`);
    const found = secretsIn(data.toString("latin1"));
    if (found.length) problems.push(`${f} looks like it contains a credential (${found.join(", ")})`);
  }
  if (problems.length) fail(`The packaged app doesn't match what should ship:\n  ${problems.slice(0, 10).join("\n  ")}`);
  const asarPkg = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  if (asarPkg.version !== version) fail(`app.asar package.json is ${asarPkg.version}, expected ${version}`);
  checkNoSigningMaterial(APP, "The app");
  return { ...facts, files: packaged.length };
}

/**
 * Checks a packaged Windows build: the executable and app.asar are there, it's not a dev build,
 * and app.asar is exactly the tracked, allowlisted files at `version`, like the macOS app. Windows
 * builds aren't code-signed yet; the in-app updater trusts them through SHA256SUMS.
 */
function validateWinPackage(root, version, what) {
  const exe = path.join(root, `${APP_NAME}.exe`);
  if (!fs.existsSync(exe) || fs.statSync(exe).size === 0) fail(`${what} is missing ${APP_NAME}.exe`);
  const resources = path.join(root, "resources");
  const stray = fs.readdirSync(resources).filter((f) => f !== "app.asar");
  if (stray.length) fail(`${what}: resources has unexpected files: ${stray.join(", ")}`);
  const archive = path.join(resources, "app.asar");
  const entries = asar.listPackage(archive, { isPack: false });
  const packaged = entries.filter((f) => asar.statFile(archive, f.slice(1)).files === undefined);
  const tracked = run("git", ["ls-files"], { capture: true }).split("\n").filter(Boolean).map((f) => `/${f}`);
  const problems = auditPackage(packaged, tracked);
  for (const f of packaged) {
    const data = asar.extractFile(archive, f.slice(1));
    if (f !== "/package.json" && !data.equals(fs.readFileSync(path.join(ROOT, f)))) problems.push(`${f} differs from the working tree`);
    const found = secretsIn(data.toString("latin1"));
    if (found.length) problems.push(`${f} looks like it contains a credential (${found.join(", ")})`);
  }
  if (problems.length) fail(`${what} doesn't match what should ship:\n  ${problems.slice(0, 10).join("\n  ")}`);
  const pkg = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  if (pkg.version !== version) fail(`${what}: app.asar package.json is ${pkg.version}, expected ${version}`);
  checkNoSigningMaterial(root, what);
  return packaged.length;
}

/** Builds, zips and rechecks the Windows x64 and arm64 packages. Returns the zip names. */
function buildWindows(version, out) {
  const zips = [];
  for (const arch of WIN_ARCHES) {
    run("node", ["scripts/package.mjs", "--win", ...(arch === "arm64" ? ["--arm64"] : [])]);
    const dir = path.join(ROOT, `dist/${APP_NAME}-win32-${arch}`);
    const files = validateWinPackage(dir, version, `The Windows ${arch} build`);
    // The name the in-app updater looks for (src/main/update/policy.js assetName).
    const zip = `Agent-PokePets-${version}-win32-${arch}.zip`;
    run("ditto", ["-c", "-k", "--norsrc", "--keepParent", dir, path.join(out, zip)]);
    const check = fs.mkdtempSync(path.join(os.tmpdir(), "pp-unzip-win-"));
    try {
      run("ditto", ["-x", "-k", path.join(out, zip), check]);
      const top = fs.readdirSync(check).filter((f) => !f.startsWith("."));
      if (top.join(",") !== `${APP_NAME}-win32-${arch}`) fail(`${zip} holds unexpected files: ${top.join(", ")}`);
      validateWinPackage(path.join(check, top[0]), version, zip);
    } finally {
      fs.rmSync(check, { recursive: true, force: true });
    }
    console.log(`  ${zip}: ${files} files in app.asar`);
    zips.push(zip);
  }
  return zips;
}

/** Whether two signed binaries are the same code, ignoring their signatures (the app's copy is re-signed). */
function sameCode(a, b) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-helper-cmp-"));
  try {
    const strip = (src, name) => {
      const out = path.join(tmp, name);
      fs.copyFileSync(src, out);
      run("codesign", ["--remove-signature", out], { capture: true });
      return sha256(out);
    };
    return strip(a, "a") === strip(b, "b");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Files the installed app and the user's agents own; a smoke test must leave them unchanged.
const GUARDED = [
  ".agent-pokepets/hook.sh",
  ".agent-pokepets/port",
  ".agent-pokepets/token",
  ".claude/settings.json",
  ".codex/hooks.json",
  `Library/Preferences/${BUNDLE_ID}.plist`,
].map((f) => path.join(os.homedir(), f));
const fingerprint = () => GUARDED.map((f) => (fs.existsSync(f) ? sha256(f) : null)).join(",");

/** Starts the packaged app in a throwaway profile and checks it boots isolated from production. */
async function smokeTest() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-smoke-")));
  const dataDir = path.join(tmp, "data");
  const procs = createOwnership(`${APP}/`);
  const cleanup = () => {
    procs.killAllSync();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  process.on("exit", cleanup);
  const before = fingerprint();
  try {
    const child = spawn(path.join(APP, "Contents/MacOS", APP_NAME), ["--remote-debugging-port=0"], {
      // No T3 variables and an empty T3 home: the smoke test can't reach the real T3 Code.
      env: { ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^T3(CODE)?_/.test(k))), HOME: tmp, T3CODE_HOME: path.join(tmp, ".t3"), POKEPETS_DATA_DIR: dataDir, POKEPETS_HEADLESS: "1" },
      stdio: "ignore",
    });
    procs.add(child);
    const portFile = path.join(dataDir, "DevToolsActivePort");
    const port = await waitFor(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), 20_000, "app start");
    const target = await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      return list.find((t) => t.url.endsWith("/panel.html"));
    }, 10_000, "panel");
    const state = await evalWhenReady(target.webSocketDebuggerUrl, "new Promise(r => { const go = () => window.pokepets ? window.pokepets.state().then(r) : setTimeout(go, 100); go(); })");
    const p = state.profile;
    if (p.kind !== "custom" || p.dev !== false || p.appName !== "Agent PokePets Test" || p.dataDir !== dataDir || p.manageHooks || p.manageLoginItem) {
      fail(`throwaway profile isn't isolated: ${JSON.stringify(p)}`);
    }
    if (!Array.isArray(state.shortcuts) || state.shortcuts[0]?.id !== "togglePet") fail("shortcut state missing");
    if (state.t3Connection?.status !== "signed-out") fail(`a fresh profile isn't signed out of T3: ${state.t3Connection?.status}`);
    await procs.stop(child);
    if (fingerprint() !== before) fail("the smoke test changed production files");
    return { profile: p.kind, appName: p.appName };
  } finally {
    cleanup();
    process.off("exit", cleanup);
  }
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  fail(`timed out waiting for ${what}`);
}


// ---------- the real pieces ----------

async function install() {
  run("npm", ["ci", "--no-audit", "--no-fund"]);
  // Electron 45 fetches its binary on first use rather than at install; get it now, through its
  // own installer, which checks the download against the package's checksums.
  run("node", ["node_modules/electron/install.js"]);
}

async function build({ version, out }) {
  const log = (m) => console.log(`\n▸ ${m}`);
  // Fail now rather than after the tests if this Mac's release identity isn't set up.
  let identity;
  try {
    identity = loadIdentity(CHANNELS.release).sha1;
  } catch (err) {
    fail(err.message);
  }
  log("Unit tests");
  run("npm", ["test"]);
  log("End-to-end tests");
  run("node", ["scripts/e2e-shortcuts.mjs"]);

  log("Packaging");
  run("node", ["scripts/build-helper.mjs", "--force"]);
  run("npm", ["run", "package"]);
  // Sign with the release identity (electron-packager leaves only a linker signature).
  log("Signing with the release identity");
  try {
    signApp(CHANNELS.release, APP, { identity });
  } catch (err) {
    fail(`Signing failed: ${String(err.stderr || err.message).trim()}`);
  }

  log("Validating the app");
  const facts = validateApp(version, identity);
  console.log(`  ${facts.name} ${facts.version}, ${facts.bundleId}, ${facts.files} files in app.asar (all tracked and allowlisted)`);
  console.log(`  signed: ${facts.requirement}`);
  log("Smoke test in a throwaway profile");
  const smoke = await smokeTest();
  console.log(`  started as "${smoke.appName}" with its own data; production files unchanged`);

  log("Building artifacts");
  const zip = `Agent-PokePets-${version}-arm64.zip`;
  const dmg = `Agent-PokePets-${version}-arm64.dmg`;
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", APP, path.join(out, zip)]);
  run("sh", ["scripts/make-dmg.sh"]);
  fs.renameSync(path.join(ROOT, `dist/${APP_NAME}.dmg`), path.join(out, dmg));
  run("hdiutil", ["verify", path.join(out, dmg)], { capture: true });
  // The zip must unpack to an app with the same valid signature.
  const check = fs.mkdtempSync(path.join(os.tmpdir(), "pp-unzip-"));
  try {
    run("ditto", ["-x", "-k", path.join(out, zip), check]);
    run("codesign", ["--verify", "--deep", "--strict", path.join(check, `${APP_NAME}.app`)], { capture: true });
    if (designatedRequirement(path.join(check, `${APP_NAME}.app`)) !== facts.requirement) fail("the zipped app's signature differs from the built app's");
    checkNoSigningMaterial(check, zip);
  } finally {
    fs.rmSync(check, { recursive: true, force: true });
  }
  // So must the dmg, and it must hold nothing but the app and the Applications shortcut.
  const mount = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dmg-"));
  run("hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, path.join(out, dmg)], { capture: true });
  try {
    const top = fs.readdirSync(mount).filter((f) => !f.startsWith("."));
    if (top.sort().join(",") !== `${APP_NAME}.app,Applications`) fail(`the dmg holds unexpected files: ${top.join(", ")}`);
    if (designatedRequirement(path.join(mount, `${APP_NAME}.app`)) !== facts.requirement) fail("the dmg's app signature differs from the built app's");
    checkNoSigningMaterial(mount, dmg);
  } finally {
    run("hdiutil", ["detach", mount, "-quiet"], { capture: true, allowFail: true });
    try {
      fs.rmdirSync(mount); // only once it's an empty folder again; never recursive over a mounted image
    } catch {}
  }
  log("Windows builds");
  const winZips = buildWindows(version, out);
  return { facts, artifacts: [zip, dmg, ...winZips] };
}

/** GitHub through the gh CLI. Releases are looked up by listing, which includes drafts, so a re-run finds the draft it made. */
const github = {
  name: REPO,
  async requireAccess() {
    run("gh", ["auth", "status"], { capture: true });
    // The app's updater reads releases without signing in, so they must be on the public repo.
    const vis = run("gh", ["repo", "view", REPO, "--json", "visibility", "-q", ".visibility"], { capture: true });
    if (vis !== "PUBLIC") fail(`${REPO} is ${vis}, not public. In-app updates read releases without signing in, so releases go to the public repo.`);
  },
  async findRelease(tag) {
    const jq = `.[] | select(.tag_name == ${JSON.stringify(tag)}) | {id, tag: .tag_name, draft, url: .html_url, assets: [.assets[] | {id, name, size, state}]}`;
    const found = run("gh", ["api", "--paginate", `repos/${REPO}/releases?per_page=100`, "--jq", jq], { capture: true })
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    if (found.length > 1) fail(`GitHub has ${found.length} releases for ${tag}. Delete the extra drafts, then publish again.`);
    return found[0] ?? null;
  },
  async createDraft({ tag, title, notesFile, prerelease }) {
    const r = run("gh", ["api", "-X", "POST", `repos/${REPO}/releases`, "-f", `tag_name=${tag}`, "-f", `name=${title}`, "-F", `body=@${notesFile}`, "-F", "draft=true", "-F", `prerelease=${prerelease}`, "-F", "generate_release_notes=false"], { capture: true });
    const j = JSON.parse(r);
    return { id: j.id, tag, draft: j.draft, url: j.html_url, assets: [] };
  },
  async deleteAsset(_release, asset) {
    run("gh", ["api", "-X", "DELETE", `repos/${REPO}/releases/assets/${asset.id}`], { capture: true });
  },
  async upload(release, file) {
    // gh finds drafts by tag; findRelease already made sure there's only one.
    run("gh", ["release", "upload", release.tag, file, "--repo", REPO], { capture: true });
  },
  async download(_release, asset, dest) {
    const fd = fs.openSync(dest, "w");
    try {
      const r = spawnSync("gh", ["api", "-H", "Accept: application/octet-stream", `repos/${REPO}/releases/assets/${asset.id}`], { env, stdio: ["ignore", fd, "pipe"] });
      if (r.status !== 0) fail(`downloading ${asset.name} failed: ${String(r.stderr).trim()}`);
    } finally {
      fs.closeSync(fd);
    }
  },
  async publishDraft(release, { prerelease }) {
    run("gh", ["api", "-X", "PATCH", `repos/${REPO}/releases/${release.id}`, "-F", "draft=false", "-F", `prerelease=${prerelease}`, "-f", `make_latest=${prerelease ? "false" : "true"}`], { capture: true });
  },
};

// ---------- main ----------

const [cmd, arg, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};
const confirmFlag = flag("--confirm");

async function confirm(question, expected) {
  if (confirmFlag !== undefined) return confirmFlag === expected;
  if (!process.stdin.isTTY) fail("Publishing needs approval: run it in a terminal, or pass --confirm <version>.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim() === expected;
  } finally {
    rl.close();
  }
}

// Ctrl-C reaches the running child too; the step then fails and prepare undoes its changes.
// A second Ctrl-C quits at once, and the next prepare says to run abort.
process.on("SIGINT", () => {
  if (interrupted) process.exit(130);
  interrupted = true;
  console.error("\nStopping after the current step. Press Ctrl-C again to quit now.");
});

const ctx = { ...ctxBase, github, install, build, confirm };
try {
  if (process.platform !== "darwin") fail("Releases are built on macOS.");
  if (cmd === "prepare") await prepare(ctx, arg, { beta: rest.includes("--beta"), dryRun: rest.includes("--dry-run") });
  else if (cmd === "publish") await publish(ctx, arg);
  else if (cmd === "abort") await abort(ctx, arg);
  else fail("Usage: npm run release -- prepare <patch|minor|major|x.y.z> [--beta] [--dry-run] | publish <x.y.z> [--confirm <x.y.z>] | abort <x.y.z>");
} catch (err) {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
}
