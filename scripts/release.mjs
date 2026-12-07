#!/usr/bin/env node
// Local releases. No CI: everything runs on this Mac.
//
//   npm run release -- prepare <patch|minor|major|x.y.z> [--beta]
//       On a clean, up-to-date main: bump the version, run unit and e2e tests, package, sign
//       ad hoc, validate the app, smoke-test it in a throwaway profile, build the .zip and .dmg,
//       write SHA256SUMS and notes, then commit "Release vX" and tag it locally. Nothing leaves
//       this Mac.
//   npm run release -- prepare <bump> --dry-run
//       The same build and checks from any clean branch, then restores the version files.
//       No commit, tag or publish; the artifacts land in dist/release/<x.y.z>-dry-run.
//   npm run release -- publish <x.y.z> [--confirm <x.y.z>]
//       Re-checks the prepared artifacts against their checksums, asks you to type the version
//       (or takes --confirm with the same version), then pushes main and the tag and creates the
//       GitHub release on the private repo, prerelease for betas. Downloads the uploaded assets
//       and compares checksums.
//   npm run release -- abort <x.y.z>
//       Drops an unpublished prepared release: its local tag and release commit (only if it's
//       still the latest, unpushed commit) and its dist/release folder.
//
// The app stays ad-hoc signed: no Developer ID, notarization or Gatekeeper changes. Releases
// never touch user data: the bundle id and app name, which locate saves and settings, are
// checked on every build.

import { spawnSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { next as nextVersion, parse as parseVersion } from "./lib/semver.mjs";
import { createOwnership } from "./lib/owned-processes.mjs";
import * as asar from "@electron/asar";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_NAME = "Agent PokePets";
const BUNDLE_ID = "com.osirispatience.agent-pokepets";
const APP = path.join(ROOT, `dist/${APP_NAME}-darwin-arm64/${APP_NAME}.app`);
const REPO = "Rezova-Resumes/agent-pokepets";

// ---------- helpers ----------

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // set in T3 Code terminals; it breaks Electron and packaging

function run(cmd, args, { cwd = ROOT, capture = false, allowFail = false, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", input, stdio: capture || input !== undefined ? ["pipe", "pipe", "pipe"] : "inherit", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) {
    const detail = capture ? `\n${(r.stderr || r.stdout || "").trim()}` : "";
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.status ?? r.signal})${detail}`);
  }
  return capture ? r.stdout.trim() : r.status;
}
const git = (...args) => run("git", args, { capture: true });
const step = (msg) => console.log(`\n▸ ${msg}`);
const fail = (msg) => {
  throw new Error(msg);
};
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const releaseDir = (v) => path.join(ROOT, "dist/release", v);
const artifactNames = (v) => ({ zip: `Agent-PokePets-${v}-arm64.zip`, dmg: `Agent-PokePets-${v}-arm64.dmg` });

function readPkg() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
}

function requireCleanMain({ upToDate = true, anyBranch = false } = {}) {
  if (!anyBranch && git("rev-parse", "--abbrev-ref", "HEAD") !== "main") fail("Run releases from main.");
  if (git("status", "--porcelain")) fail("The working tree has uncommitted changes.");
  if (upToDate) {
    run("git", ["fetch", "--quiet", "origin", "main", "--tags"]);
    if (!anyBranch && git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) fail("main isn't the same as origin/main. Pull or push first.");
  }
}

function requirePrivateRepo() {
  const vis = run("gh", ["repo", "view", REPO, "--json", "visibility", "-q", ".visibility"], { capture: true });
  if (vis !== "PRIVATE") fail(`${REPO} is ${vis}, not private. Releases are only published to a private repo.`);
}

// ---------- validation ----------

/** Checks the packaged app. Returns facts for the manifest. */
function validateApp(version) {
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

  // The archive must hold the app and nothing that shouldn't ship.
  const archive = path.join(APP, "Contents/Resources/app.asar");
  const files = asar.listPackage(archive, { isPack: false });
  for (const need of ["/package.json", "/src/main/main.js", "/src/main/profile.js", "/src/renderer/panel.html", "/data/pokedex.json", "/assets/hook.sh"]) {
    if (!files.includes(need)) fail(`app.asar is missing ${need}`);
  }
  const leaked = files.filter((f) => /^\/(test|scripts|dist|\.git)(\/|$)|\.env$|\.pem$|\.p12$/.test(f));
  if (leaked.length) fail(`app.asar contains files that shouldn't ship: ${leaked.slice(0, 5).join(", ")}`);
  const asarPkg = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  if (asarPkg.version !== version) fail(`app.asar package.json is ${asarPkg.version}, expected ${version}`);
  return { ...facts, files: files.length };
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
      env: { ...env, HOME: tmp, POKEPETS_DATA_DIR: dataDir },
      stdio: "ignore",
    });
    procs.add(child);
    const portFile = path.join(dataDir, "DevToolsActivePort");
    const port = await waitFor(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), 20_000, "app start");
    const target = await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      return list.find((t) => t.url.endsWith("/panel.html"));
    }, 10_000, "panel");
    const state = await evalIn(target.webSocketDebuggerUrl, "new Promise(r => { const go = () => window.pokepets ? window.pokepets.state().then(r) : setTimeout(go, 100); go(); })");
    const p = state.profile;
    if (p.kind !== "custom" || p.dev !== false || p.appName !== "Agent PokePets Test" || p.dataDir !== dataDir || p.manageHooks || p.manageLoginItem) {
      fail(`throwaway profile isn't isolated: ${JSON.stringify(p)}`);
    }
    if (!Array.isArray(state.shortcuts) || state.shortcuts[0]?.id !== "togglePet") fail("shortcut state missing");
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

function evalIn(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => (ws.close(), reject(new Error("DevTools evaluate timed out"))), 10_000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id !== 1) return;
      clearTimeout(t);
      ws.close();
      d.result?.exceptionDetails ? reject(new Error(d.result.exceptionDetails.text)) : resolve(d.result.result.value);
    };
    ws.onerror = () => (clearTimeout(t), reject(new Error("DevTools connection failed")));
  });
}

// ---------- commands ----------

async function prepare(bump, { beta, dryRun }) {
  if (!bump) fail("Usage: npm run release -- prepare <patch|minor|major|x.y.z> [--beta] [--dry-run]");
  step(`Checking the repository${dryRun ? " (dry run)" : ""}`);
  requireCleanMain({ anyBranch: dryRun });
  run("gh", ["auth", "status"], { capture: true });
  requirePrivateRepo();
  const current = readPkg().version;
  const version = nextVersion(current, bump, { beta });
  const tag = `v${version}`;
  if (git("tag", "--list", tag)) fail(`Tag ${tag} already exists.`);
  if (run("git", ["ls-remote", "--tags", "origin", tag], { capture: true })) fail(`Tag ${tag} already exists on GitHub.`);
  const out = releaseDir(dryRun ? `${version}-dry-run` : version);
  if (dryRun) fs.rmSync(out, { recursive: true, force: true });
  if (fs.existsSync(out)) fail(`${path.relative(ROOT, out)} exists. Run: npm run release -- abort ${version}`);
  console.log(`  ${current} → ${version}${beta ? " (beta)" : ""}`);

  step("Installing exact dependencies (npm ci)");
  run("npm", ["ci", "--no-audit", "--no-fund"]);
  // Electron 45 fetches its binary on first use rather than at install; get it now, through its
  // own installer, which checks the download against the package's checksums.
  run("node", ["node_modules/electron/install.js"]);

  step("Setting the version");
  run("npm", ["version", version, "--no-git-tag-version", "--allow-same-version"], { capture: true });

  try {
    step("Unit tests");
    run("npm", ["test"]);
    step("End-to-end tests");
    run("node", ["scripts/e2e-shortcuts.mjs"]);

    step("Packaging");
    run("npm", ["run", "package"]);
    // electron-packager leaves a linker signature that fails strict verification; re-sign ad hoc.
    run("codesign", ["--force", "--deep", "--sign", "-", APP], { capture: true });

    step("Validating the app");
    const facts = validateApp(version);
    console.log(`  ${facts.name} ${facts.version}, ${facts.bundleId}, ${facts.files} files in app.asar, signature valid`);
    step("Smoke test in a throwaway profile");
    const smoke = await smokeTest();
    console.log(`  started as "${smoke.appName}" with its own data; production files unchanged`);

    step("Building artifacts");
    fs.mkdirSync(out, { recursive: true });
    const names = artifactNames(version);
    run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", APP, path.join(out, names.zip)]);
    run("sh", ["scripts/make-dmg.sh"]);
    fs.renameSync(path.join(ROOT, `dist/${APP_NAME}.dmg`), path.join(out, names.dmg));
    run("hdiutil", ["verify", path.join(out, names.dmg)], { capture: true });
    // The zip must unpack to an app with the same valid signature.
    const check = fs.mkdtempSync(path.join(os.tmpdir(), "pp-unzip-"));
    run("ditto", ["-x", "-k", path.join(out, names.zip), check]);
    run("codesign", ["--verify", "--deep", "--strict", path.join(check, `${APP_NAME}.app`)], { capture: true });
    fs.rmSync(check, { recursive: true, force: true });

    const sums = Object.values(names).map((n) => `${sha256(path.join(out, n))}  ${n}`);
    fs.writeFileSync(path.join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
    const prev = lastTag();
    const log = git("log", "--format=- %s", prev ? `${prev}..HEAD` : "HEAD");
    const notes = [
      `Agent PokePets ${version}${beta ? " (beta)" : ""}`,
      "",
      log || "- Maintenance release",
      "",
      "Install: open the .dmg and drag the app to Applications, replacing the old one. Saves and settings stay where they are.",
      "This build is ad-hoc signed, not notarized. macOS may ask you to confirm the first launch in System Settings → Privacy & Security.",
    ].join("\n");
    fs.writeFileSync(path.join(out, "NOTES.md"), `${notes}\n`);

    if (dryRun) {
      run("git", ["checkout", "--", "package.json", "package-lock.json"]);
      console.log(`\n✔ Dry run of ${tag} passed. Artifacts in ${path.relative(ROOT, out)}/; nothing committed, tagged or published.`);
      for (const l of sums) console.log(`  ${l}`);
      return;
    }
    step("Committing and tagging locally");
    run("git", ["add", "package.json", "package-lock.json"]);
    run("git", ["commit", "--quiet", "-m", `Release ${tag}`]);
    run("git", ["tag", "-a", tag, "-m", `Agent PokePets ${version}`]);
    const manifest = { version, tag, beta, commit: git("rev-parse", "HEAD"), app: facts, artifacts: Object.fromEntries(Object.values(names).map((n) => [n, sha256(path.join(out, n))])) };
    fs.writeFileSync(path.join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    console.log(`\n✔ Prepared ${tag} in ${path.relative(ROOT, out)}/`);
    for (const l of sums) console.log(`  ${l}`);
    console.log(`\nNothing was published. Try the app from the .dmg, then:\n  npm run release -- publish ${version}\nor drop it:\n  npm run release -- abort ${version}`);
  } catch (err) {
    // Leave no half-made release: restore the version files; keep dist for inspection.
    if (dryRun || git("rev-parse", "HEAD") === git("rev-parse", "origin/main")) run("git", ["checkout", "--", "package.json", "package-lock.json"], { allowFail: true });
    throw err;
  }
}

function lastTag() {
  return run("git", ["describe", "--tags", "--abbrev=0", "--match", "v*"], { capture: true, allowFail: true }) || null;
}

async function publish(version, { confirm }) {
  if (!parseVersion(version)) fail("Usage: npm run release -- publish <x.y.z> [--confirm <x.y.z>]");
  const out = releaseDir(version);
  const tag = `v${version}`;
  step("Checking the prepared release");
  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  if (manifest.version !== version) fail("manifest.json doesn't match the version");
  requireCleanMain({ upToDate: false });
  if (git("rev-parse", "HEAD") !== manifest.commit) fail(`HEAD isn't the release commit ${manifest.commit.slice(0, 7)}.`);
  if (git("rev-list", "-n", "1", tag) !== manifest.commit) fail(`${tag} doesn't point at the release commit.`);
  run("git", ["fetch", "--quiet", "origin", "main"]);
  if (git("rev-parse", "HEAD~1") !== git("rev-parse", "origin/main")) fail("origin/main moved since this release was prepared. Abort and prepare again.");
  if (run("git", ["ls-remote", "--tags", "origin", tag], { capture: true })) fail(`${tag} is already on GitHub.`);
  for (const [name, sum] of Object.entries(manifest.artifacts)) if (sha256(path.join(out, name)) !== sum) fail(`${name} changed since it was prepared.`);
  requirePrivateRepo();

  console.log(`\n  ${tag}${manifest.beta ? " (beta, published as a prerelease)" : ""} → ${REPO} (private)`);
  for (const [name, sum] of Object.entries(manifest.artifacts)) console.log(`  ${sum.slice(0, 16)}…  ${name}`);
  let answer = confirm;
  if (answer === undefined) {
    if (!process.stdin.isTTY) fail("Publishing needs approval: run it in a terminal, or pass --confirm <version>.");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    answer = (await rl.question(`\nType ${version} to publish: `)).trim();
    rl.close();
  }
  if (answer !== version) fail("Not confirmed; nothing was published.");

  step("Pushing main and the tag");
  run("git", ["push", "--quiet", "origin", "main", tag]);
  step("Creating the GitHub release");
  const files = [...Object.keys(manifest.artifacts), "SHA256SUMS"].map((n) => path.join(out, n));
  run("gh", ["release", "create", tag, ...files, "--repo", REPO, "--verify-tag", "--title", `Agent PokePets ${version}`, "--notes-file", path.join(out, "NOTES.md"), ...(manifest.beta ? ["--prerelease"] : ["--latest"])]);

  step("Verifying the uploaded files");
  const dl = fs.mkdtempSync(path.join(os.tmpdir(), "pp-release-"));
  run("gh", ["release", "download", tag, "--repo", REPO, "--dir", dl]);
  for (const [name, sum] of Object.entries(manifest.artifacts)) if (sha256(path.join(dl, name)) !== sum) fail(`uploaded ${name} doesn't match its checksum`);
  fs.rmSync(dl, { recursive: true, force: true });
  console.log(`\n✔ Published ${tag}: ${run("gh", ["release", "view", tag, "--repo", REPO, "--json", "url", "-q", ".url"], { capture: true })}`);
}

function abort(version) {
  if (!parseVersion(version)) fail("Usage: npm run release -- abort <x.y.z>");
  const tag = `v${version}`;
  if (run("git", ["ls-remote", "--tags", "origin", tag], { capture: true })) fail(`${tag} is on GitHub already; it can't be aborted locally.`);
  const head = git("log", "-1", "--format=%s");
  if (git("tag", "--list", tag)) run("git", ["tag", "-d", tag], { capture: true });
  if (head === `Release ${tag}`) {
    run("git", ["fetch", "--quiet", "origin", "main"]);
    if (git("rev-parse", "HEAD~1") !== git("rev-parse", "origin/main")) fail("The release commit isn't directly on top of origin/main; remove it by hand.");
    run("git", ["reset", "--keep", "HEAD~1"]); // refuses if it would lose local changes
  }
  fs.rmSync(releaseDir(version), { recursive: true, force: true });
  console.log(`✔ Dropped the unpublished ${tag}.`);
}

// ---------- main ----------

const [cmd, arg, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};
try {
  if (process.platform !== "darwin") fail("Releases are built on macOS.");
  if (cmd === "prepare") await prepare(arg, { beta: rest.includes("--beta"), dryRun: rest.includes("--dry-run") });
  else if (cmd === "publish") await publish(arg, { confirm: flag("--confirm") });
  else if (cmd === "abort") abort(arg);
  else fail("Usage: npm run release -- prepare <patch|minor|major|x.y.z> [--beta] | publish <x.y.z> | abort <x.y.z>");
} catch (err) {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
}
