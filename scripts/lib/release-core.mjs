// Release logic: prepare, publish and abort, with git used directly and everything else
// (installing, building, GitHub, confirmation) passed in, so tests can run it against a
// throwaway repository and a fake GitHub. scripts/release.mjs wires in the real pieces.
//
// State lives in files and refs, so every command can be re-run after a failure:
//   dist/release/.preparing.json   a prepare that hasn't finished (removed on success or error)
//   dist/release/<v>/manifest.json  a finished prepare: commit, tag object and file checksums
//   local tag v<v> + "Release v<v>" commit, then the same on origin, then a GitHub release

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { next as nextVersion, parse as parseVersion } from "./semver.mjs";

export const VERSION_FILES = ["package.json", "package-lock.json"];
export const README = "README.md";
/** Files a release commit may change: the version files, and README's generated download links. */
export const RELEASE_FILES = [...VERSION_FILES, README];
export const SUMS = "SHA256SUMS";

// ---------- artifact names and download links ----------

const RELEASES = "https://github.com/Rezova-Resumes/agent-pokepets/releases";

/**
 * Release file names. The ZIPs the in-app updater downloads keep the version in their names
 * (src/main/update/policy.js assetName). What people download by hand has a stable name, so
 * README can link to releases/latest/download/<name> and the links follow each new release.
 * Local previews (`npm run downloads`) put "<version>-local" in every name instead.
 */
export function artifactName(kind, version, { arch = "arm64", local = false } = {}) {
  const v = local ? `${version}-local` : version;
  const stable = (rest) => (local ? `Agent-PokePets-${v}-${rest}` : `Agent-PokePets-${rest}`);
  if (kind === "mac-zip") return `Agent-PokePets-${v}-arm64.zip`;
  if (kind === "win-zip") return `Agent-PokePets-${v}-win32-${arch}.zip`;
  if (kind === "mac-dmg") return stable("mac-arm64.dmg");
  if (kind === "win-setup") return stable(`Setup-win-${arch}.exe`);
  if (kind === "linux") return stable(`linux-${arch}.tar.gz`);
  throw new Error(`Unknown artifact kind ${kind}`);
}

/** What a release file is, from its name; null for files people don't download (SHA256SUMS). */
export function describeArtifact(name) {
  const arch = (name.match(/-(x64|arm64)(?:\.[a-z.]+)$/) ?? [])[1];
  const cpu = { x64: "x64", arm64: "ARM64" }[arch];
  if (/-Setup-win-(x64|arm64)\.exe$/.test(name)) return { platform: "win", arch, label: `Windows · ${cpu} · installer`, short: `Windows · ${cpu}` };
  if (/-win32-(x64|arm64)\.zip$/.test(name)) return { platform: "win", arch, label: `Windows · ${cpu} · portable ZIP` };
  if (/-linux-(x64|arm64)\.tar\.gz$/.test(name)) return { platform: "linux", arch, label: `Linux (experimental) · ${cpu} · tar.gz`, short: `Linux · ${cpu}` };
  if (/-arm64\.dmg$/.test(name)) return { platform: "mac", arch: "arm64", label: "Mac · Apple silicon · DMG", short: "Mac · Apple silicon" };
  if (/-arm64\.zip$/.test(name)) return { platform: "mac", arch: "arm64", label: "Mac · Apple silicon · ZIP" };
  return null;
}

/** Release notes: every file this build made, plus SHA256SUMS, linked at this tag (works for betas too). */
export function downloadLinks(tag, artifacts) {
  return [...artifacts, SUMS].map((name) => {
    const label = describeArtifact(name)?.label ?? (name === SUMS ? "SHA256SUMS (checksums)" : name);
    return `- [${label}](${RELEASES}/download/${tag}/${encodeURIComponent(name)})`;
  });
}

export const DOWNLOADS_START = "<!-- downloads:start";
export const DOWNLOADS_END = "<!-- downloads:end -->";
const PLATFORM_ORDER = ["mac", "win", "linux"];
const ARCH_ORDER = ["x64", "arm64"];

/**
 * README's download line for a stable release with these files. Only files the release has are
 * linked, so README never points at something that doesn't exist yet. Stable-named files link to
 * releases/latest/download, which keeps working (and stays current) across releases; files with a
 * version in their name (releases before stable names) link to their tag.
 */
export function readmeDownloads(tag, artifacts) {
  const picks = artifacts
    .map((name) => ({ name, d: describeArtifact(name) }))
    .filter(({ d }) => d?.short)
    .sort((a, b) => PLATFORM_ORDER.indexOf(a.d.platform) - PLATFORM_ORDER.indexOf(b.d.platform) || ARCH_ORDER.indexOf(a.d.arch) - ARCH_ORDER.indexOf(b.d.arch));
  const pinned = (name) => /^Agent-PokePets-\d/.test(name);
  const links = picks.map(({ name, d }) =>
    pinned(name)
      ? `[${d.short} (${tag})](${RELEASES}/download/${tag}/${encodeURIComponent(name)})`
      : `[${d.short}](${RELEASES}/latest/download/${encodeURIComponent(name)})`,
  );
  const have = new Set(picks.map(({ d }) => d.platform));
  const missing = [
    !have.has("win") && "[Windows](#windows-1011)",
    !have.has("linux") && "[Linux](#linux-experimental)",
  ].filter(Boolean);
  const lines = [
    `${DOWNLOADS_START} · written by npm run release; edit readmeDownloads in scripts/lib/release-core.mjs -->`,
    `**Download:** ${links.join(" · ")}`,
    "",
    `All files and checksums: [latest release](${RELEASES}/latest).${missing.length ? ` The latest release has no ${missing.join(" or ")} download yet. Use the source install in that section.` : ""}`,
    DOWNLOADS_END,
  ];
  return lines.join("\n");
}

/** `text` with its download block replaced by `block`, or null if it doesn't have exactly one. */
export function replaceDownloads(text, block) {
  const start = text.indexOf(DOWNLOADS_START);
  const end = text.indexOf(DOWNLOADS_END);
  if (start < 0 || end < start || text.indexOf(DOWNLOADS_START, start + 1) >= 0 || text.indexOf(DOWNLOADS_END, end + 1) >= 0) return null;
  return text.slice(0, start) + block + text.slice(end + DOWNLOADS_END.length);
}

export class ReleaseError extends Error {}
const fail = (msg) => {
  throw new ReleaseError(msg);
};

export const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const shaOf = (text) => crypto.createHash("sha256").update(text).digest("hex");

/**
 * @typedef {object} Ctx
 * @property {string} root                 Repository root.
 * @property {object} github               See scripts/release.mjs for the real one.
 * @property {() => Promise<void>} install
 * @property {(o: {version: string, out: string}) => Promise<{facts: object, artifacts: string[]}>} build
 *           Writes the artifacts into `out` and returns their file names.
 * @property {(question: string, expected: string) => Promise<boolean>} confirm
 * @property {NodeJS.ProcessEnv} [env]
 * @property {(msg: string) => void} [log]
 * @property {(stage: string) => void} [checkpoint]  Called between stages; tests use it to fail or stop there.
 * @property {() => boolean} [interrupted]           True after Ctrl-C.
 */

// ---------- process helpers ----------

export function run(ctx, cmd, args, { capture = true, allowFail = false } = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ctx.root,
    env: ctx.env ?? process.env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ctx.interrupted?.()) fail("Interrupted.");
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) {
    const detail = capture ? `\n${(r.stderr || r.stdout || "").trim()}` : "";
    fail(`${cmd} ${args.join(" ")} failed (${r.status ?? r.signal})${detail}`);
  }
  if (!capture) return r.status;
  return allowFail && r.status !== 0 ? null : r.stdout.trim();
}
const git = (ctx, ...args) => run(ctx, "git", args);
const gitMaybe = (ctx, ...args) => run(ctx, "git", args, { allowFail: true });
const log = (ctx, msg) => (ctx.log ?? console.log)(msg);
const step = (ctx, msg) => log(ctx, `\n▸ ${msg}`);
const checkpoint = (ctx, stage) => ctx.checkpoint?.(stage);

// ---------- paths and state ----------

const releaseRoot = (ctx) => path.join(ctx.root, "dist/release");
const markerPath = (ctx) => path.join(releaseRoot(ctx), ".preparing.json");
export const releaseDir = (ctx, v, dryRun = false) => path.join(releaseRoot(ctx), dryRun ? `${v}-dry-run` : v);
const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);
};
const readMarker = (ctx) => readJson(markerPath(ctx));
const tagExists = (ctx, tag) => gitMaybe(ctx, "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`);
const remoteRef = (ctx, ref) => (git(ctx, "ls-remote", "origin", ref).split("\n").find((l) => l.endsWith(`\t${ref}`)) || "").split("\t")[0] || null;
const isAncestor = (ctx, a, b) => run(ctx, "git", ["merge-base", "--is-ancestor", a, b], { allowFail: true }) !== null;

function requireVersion(version, usage) {
  if (!parseVersion(version) || version.startsWith("v")) fail(`Usage: ${usage}`);
}

// ---------- version files ----------

/** package.json and package-lock.json with the version changed, as npm version writes them. */
function bumpedVersionFiles(ctx, version) {
  const out = {};
  for (const f of VERSION_FILES) {
    const file = path.join(ctx.root, f);
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.version = version;
    if (f === "package-lock.json" && json.packages?.[""]) json.packages[""].version = version;
    out[f] = `${JSON.stringify(json, null, 2)}\n`;
  }
  return out;
}

/** The two versions of a release file are equal apart from what a release changes in it. */
function sameExceptVersion(file, a, b) {
  if (file === README) {
    const [x, y] = [a, b].map((t) => replaceDownloads(t, ""));
    return x !== null && x === y;
  }
  const strip = (text) => {
    const j = JSON.parse(text);
    delete j.version;
    if (file === "package-lock.json" && j.packages?.[""]) delete j.packages[""].version;
    return j;
  };
  return isDeepStrictEqual(strip(a), strip(b));
}

/**
 * Release files (version bump, README download links) that a prepare changed and that can be put
 * back. Fails if one has any other change, since that isn't ours to discard.
 */
function versionFilesToRestore(ctx, marker) {
  const restore = [];
  for (const f of RELEASE_FILES) {
    const file = path.join(ctx.root, f);
    if (!fs.existsSync(file)) continue;
    const committed = gitMaybe(ctx, "show", `HEAD:${f}`);
    if (committed === null) continue; // not tracked, so a prepare never wrote it
    const current = fs.readFileSync(file, "utf8");
    if (current.trim() === committed) continue;
    if (marker?.bumped?.[f] !== shaOf(current)) fail(`${f} has changes that aren't this release's version bump. Restore it by hand.`);
    restore.push(f);
  }
  return restore;
}

/** README with its download block regenerated for this release, or null if nothing changes. */
function readmeForRelease(ctx, tag, artifacts) {
  const file = path.join(ctx.root, README);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8");
  const next = replaceDownloads(text, readmeDownloads(tag, artifacts));
  if (next === null) {
    log(ctx, `  ${README} has no single download block (${DOWNLOADS_START} … ${DOWNLOADS_END}); leaving it alone`);
    return null;
  }
  return next === text ? null : next;
}

/** The Install section of the release notes, for the platforms this release has. */
export function installNotes(artifacts) {
  const has = (platform, re = /./) => artifacts.some((n) => describeArtifact(n)?.platform === platform && re.test(n));
  return [
    has("win", /\.exe$/) &&
      "- **Windows 10/11** — Run the installer: x64 for Intel or AMD, ARM64 for Windows on Arm. It installs for your account without administrator rights, into `%LOCALAPPDATA%\\Programs\\Agent PokePets`, and updates itself from there. It isn't code-signed yet: if SmartScreen says \"Windows protected your PC\", choose **More info**, then **Run anyway**. With Smart App Control on, Windows blocks unsigned apps and offers no exception. Prefer no installer? Extract a whole portable ZIP and run `Agent PokePets.exe`.",
    !has("win", /\.exe$/) && has("win") &&
      "- **Windows 10/11** — Extract the entire unsigned ZIP to a writable folder and run `Agent PokePets.exe`. Choose x64 for Intel or AMD, ARM64 for Windows on Arm.",
    has("linux") && "- **Linux (experimental)** — Extract the tarball on an X11 or XWayland desktop and run `./Agent\\ PokePets` from the extracted folder. Updates are manual.",
    has("mac") && "- **Mac** — Open the DMG and drag the app to Applications. Quit the old app before replacing it. Saves and settings stay in place.",
  ].filter(Boolean);
}

// ---------- release commit and tag checks ----------

/** Fails unless `commit` is exactly a release commit for `version` made by prepare. */
export function checkReleaseCommit(ctx, commit, version) {
  const parents = git(ctx, "rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
  if (parents.length !== 1) fail(`${commit.slice(0, 7)} isn't a release commit: it has ${parents.length} parents.`);
  const subject = git(ctx, "log", "-1", "--format=%s", commit);
  if (subject !== `Release v${version}`) fail(`${commit.slice(0, 7)} isn't the release commit for ${version} ("${subject}").`);
  const changed = git(ctx, "diff-tree", "--no-commit-id", "--name-only", "-r", commit).split("\n").filter(Boolean);
  const extra = changed.filter((f) => !RELEASE_FILES.includes(f));
  if (!changed.includes("package.json") || extra.length) fail(`${commit.slice(0, 7)} changes more than the version: ${extra.join(", ") || "nothing"}.`);
  for (const f of changed) {
    const after = git(ctx, "show", `${commit}:${f}`);
    if (VERSION_FILES.includes(f) && JSON.parse(after).version !== version) fail(`${f} in ${commit.slice(0, 7)} isn't version ${version}.`);
    if (!sameExceptVersion(f, git(ctx, "show", `${parents[0]}:${f}`), after)) fail(`${commit.slice(0, 7)} changes ${f} beyond its version.`);
  }
  return parents[0];
}

/** Fails unless refs/tags/v<version> is the annotated tag prepare makes. Returns { object, commit }. */
export function checkReleaseTag(ctx, version) {
  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  if (git(ctx, "cat-file", "-t", ref) !== "tag") fail(`${tag} is a lightweight tag, not one made by prepare. Leaving it alone.`);
  const message = git(ctx, "for-each-ref", ref, "--format=%(contents:subject)");
  if (message !== `Agent PokePets ${version}`) fail(`${tag} wasn't made by prepare ("${message}"). Leaving it alone.`);
  return { object: git(ctx, "rev-parse", ref), commit: git(ctx, "rev-parse", `${ref}^{commit}`) };
}

// ---------- prepare ----------

export async function prepare(ctx, bump, { beta = false, dryRun = false } = {}) {
  if (!bump) fail("Usage: npm run release -- prepare <patch|minor|major|x.y.z> [--beta] [--dry-run]");
  step(ctx, `Checking the repository${dryRun ? " (dry run)" : ""}`);
  const marker = readMarker(ctx);
  if (marker) fail(`A prepare of ${marker.version} didn't finish. Clean it up first: npm run release -- abort ${marker.version}`);
  if (!dryRun && git(ctx, "rev-parse", "--abbrev-ref", "HEAD") !== "main") fail("Run releases from main.");
  if (git(ctx, "status", "--porcelain")) fail("The working tree has uncommitted changes.");
  git(ctx, "fetch", "--quiet", "origin", "main", "--tags");
  if (!dryRun && git(ctx, "rev-parse", "HEAD") !== git(ctx, "rev-parse", "origin/main")) fail("main isn't the same as origin/main. Pull or push first.");
  await ctx.github.requireAccess();

  const current = JSON.parse(fs.readFileSync(path.join(ctx.root, "package.json"), "utf8")).version;
  const version = nextVersion(current, bump, { beta });
  const tag = `v${version}`;
  if (tagExists(ctx, tag)) fail(`Tag ${tag} already exists.`);
  if (remoteRef(ctx, `refs/tags/${tag}`)) fail(`Tag ${tag} already exists on GitHub.`);
  const out = releaseDir(ctx, version, dryRun);
  if (dryRun) fs.rmSync(out, { recursive: true, force: true });
  if (fs.existsSync(out)) fail(`${path.relative(ctx.root, out)} exists. Run: npm run release -- abort ${version}`);
  log(ctx, `  ${current} → ${version}${beta ? " (beta)" : ""}`);

  // Written before anything changes, with the bumped files' checksums, so an interrupted prepare
  // can be undone without discarding anything else.
  const base = git(ctx, "rev-parse", "HEAD");
  const files = bumpedVersionFiles(ctx, version);
  const state = { version, dryRun, base, out: path.relative(ctx.root, out), bumped: Object.fromEntries(Object.entries(files).map(([f, t]) => [f, shaOf(t)])) };
  writeJson(markerPath(ctx), state);

  try {
    step(ctx, "Installing exact dependencies");
    await ctx.install();
    checkpoint(ctx, "installed");

    step(ctx, "Setting the version");
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(ctx.root, f), text);
    checkpoint(ctx, "versioned");

    fs.mkdirSync(out, { recursive: true });
    const built = await ctx.build({ version, out });
    checkpoint(ctx, "built");

    // Stable releases become "latest", so README's links switch to this release's set of files.
    // Betas don't move "latest" and leave README alone.
    const readme = beta ? null : readmeForRelease(ctx, tag, built.artifacts);
    if (readme) {
      // Recorded before writing, so an interrupted run can still tell this change is its own.
      state.bumped[README] = shaOf(readme);
      writeJson(markerPath(ctx), state);
      fs.writeFileSync(path.join(ctx.root, README), readme);
      files[README] = readme;
      log(ctx, "  README download links updated");
    }

    const sums = built.artifacts.map((n) => `${sha256(path.join(out, n))}  ${n}`);
    fs.writeFileSync(path.join(out, SUMS), `${sums.join("\n")}\n`);
    const prev = gitMaybe(ctx, "describe", "--tags", "--abbrev=0", "--match", "v*");
    const changes = git(ctx, "log", "--format=- %s", prev ? `${prev}..HEAD` : "HEAD");
    fs.writeFileSync(
      path.join(out, "NOTES.md"),
      [
        `Agent PokePets ${version}${beta ? " (beta)" : ""}`,
        "",
        "## Downloads",
        "",
        ...downloadLinks(tag, built.artifacts),
        "",
        "## Install",
        "",
        ...installNotes(built.artifacts),
        "",
        "The Mac build is signed with a local self-signed certificate (not a Developer ID) and isn't notarized. macOS may ask you to confirm the first launch in System Settings → Privacy & Security.",
        "Permissions such as Input Monitoring and Screen Recording carry over to later releases signed with the same certificate. Updating from an ad-hoc-signed build, grant them once more.",
        "",
        "## Changes",
        "",
        changes || "- Maintenance release",
        "",
      ].join("\n"),
    );

    if (dryRun) {
      git(ctx, "checkout", "--", ...Object.keys(files));
      fs.rmSync(markerPath(ctx));
      log(ctx, `\n✔ Dry run of ${tag} passed. Artifacts in ${state.out}/; nothing committed, tagged or published.`);
      for (const l of sums) log(ctx, `  ${l}`);
      return { version, out, sums };
    }

    step(ctx, "Committing and tagging locally");
    git(ctx, "add", "--", ...Object.keys(files));
    git(ctx, "commit", "--quiet", "-m", `Release ${tag}`);
    checkpoint(ctx, "committed");
    git(ctx, "tag", "-a", tag, "-m", `Agent PokePets ${version}`);
    checkpoint(ctx, "tagged");

    const assets = {};
    for (const n of [...built.artifacts, SUMS]) assets[n] = sha256(path.join(out, n));
    writeJson(path.join(out, "manifest.json"), { version, tag, beta, commit: git(ctx, "rev-parse", "HEAD"), tagObject: git(ctx, "rev-parse", `refs/tags/${tag}`), artifacts: built.artifacts, assets, app: built.facts });
    fs.rmSync(markerPath(ctx));

    log(ctx, `\n✔ Prepared ${tag} in ${state.out}/`);
    for (const l of sums) log(ctx, `  ${l}`);
    log(ctx, `\nNothing was published. Try the app from the .dmg, then:\n  npm run release -- publish ${version}\nor drop it:\n  npm run release -- abort ${version}`);
    return { version, out, sums };
  } catch (err) {
    // Before the commit, undo everything this run did. After it, leave the state for abort,
    // which checks each piece before removing it.
    if (git(ctx, "rev-parse", "HEAD") === base && !tagExists(ctx, tag)) {
      try {
        const restore = versionFilesToRestore(ctx, state);
        if (restore.length) git(ctx, "checkout", "--", ...restore);
        fs.rmSync(out, { recursive: true, force: true });
        fs.rmSync(markerPath(ctx), { force: true });
      } catch (cleanupErr) {
        log(ctx, `  Couldn't undo the prepare (${cleanupErr.message}). Run: npm run release -- abort ${version}`);
      }
    } else {
      log(ctx, `  The release commit or tag exists. Run: npm run release -- abort ${version}`);
    }
    throw err;
  }
}

// ---------- publish ----------

/**
 * Pushes the release and publishes it on GitHub. Safe to re-run after any failure: each step
 * looks at what GitHub already has and does only what's missing.
 *   1. push the release commit to main and the tag, atomically (both or neither)
 *   2. create a draft release
 *   3. upload missing assets, download all of them and compare checksums
 *   4. publish the draft
 */
export async function publish(ctx, version) {
  requireVersion(version, "npm run release -- publish <x.y.z>");
  const tag = `v${version}`;
  const out = releaseDir(ctx, version);
  step(ctx, "Checking the prepared release");
  if (readMarker(ctx)) fail("A prepare didn't finish. Run abort for it first.");
  const manifest = readJson(path.join(out, "manifest.json"));
  if (!manifest) fail(`No prepared release in ${path.relative(ctx.root, out)}/. Run prepare first.`);
  if (manifest.version !== version || manifest.tag !== tag) fail("manifest.json doesn't match the version.");

  const local = checkReleaseTag(ctx, version);
  if (local.object !== manifest.tagObject || local.commit !== manifest.commit) fail(`${tag} no longer matches the prepared release.`);
  const parent = checkReleaseCommit(ctx, manifest.commit, version);

  const names = [...manifest.artifacts, SUMS];
  if (!isDeepStrictEqual(Object.keys(manifest.assets).sort(), [...names].sort())) fail("manifest.json lists unexpected files.");
  for (const n of names) {
    const file = path.join(out, n);
    if (!fs.existsSync(file)) fail(`${n} is missing from ${path.relative(ctx.root, out)}/.`);
    if (sha256(file) !== manifest.assets[n]) fail(`${n} changed since it was prepared (checksum mismatch).`);
  }
  const expectedSums = manifest.artifacts.map((n) => `${manifest.assets[n]}  ${n}`).join("\n") + "\n";
  if (fs.readFileSync(path.join(out, SUMS), "utf8") !== expectedSums) fail(`${SUMS} doesn't match the artifacts.`);

  await ctx.github.requireAccess();
  git(ctx, "fetch", "--quiet", "origin", "main");
  const remoteTag = remoteRef(ctx, `refs/tags/${tag}`);
  if (remoteTag && remoteTag !== manifest.tagObject) fail(`${tag} on GitHub isn't this release's tag. Leaving GitHub alone.`);
  const originMain = git(ctx, "rev-parse", "origin/main");
  const mainPushed = isAncestor(ctx, manifest.commit, originMain);
  if (!mainPushed && originMain !== parent) fail("origin/main moved since this release was prepared. Abort and prepare again.");
  let release = await ctx.github.findRelease(tag);

  const todo = [
    !mainPushed && "push the release commit to main",
    !remoteTag && `push ${tag}`,
    !release && "create a draft release",
    (!release || release.draft) && "upload and verify the files, then publish the release",
  ].filter(Boolean);
  log(ctx, `\n  ${tag}${manifest.beta ? " (beta, published as a prerelease)" : ""} → ${ctx.github.name}`);
  for (const n of names) log(ctx, `  ${manifest.assets[n].slice(0, 16)}…  ${n}`);
  if (todo.length) {
    log(ctx, `  To do: ${todo.join("; ")}.`);
    if (!(await ctx.confirm(`\nType ${version} to publish: `, version))) fail("Not confirmed; nothing was published.");
  } else {
    log(ctx, "  Already published; checking the uploaded files.");
  }

  // 1. Both refs in one atomic push, so GitHub never has the tag without main or the reverse.
  const refspecs = [!mainPushed && `${manifest.commit}:refs/heads/main`, !remoteTag && `refs/tags/${tag}:refs/tags/${tag}`].filter(Boolean);
  if (refspecs.length) {
    step(ctx, `Pushing ${refspecs.map((r) => r.split(":")[1].replace(/^refs\/(heads|tags)\//, "")).join(" and ")}`);
    git(ctx, "push", "--atomic", "--quiet", "origin", ...refspecs);
  }
  checkpoint(ctx, "pushed");

  // 2. A draft isn't visible as a release until every file is up and verified.
  if (!release) {
    step(ctx, "Creating a draft release");
    release = await ctx.github.createDraft({ tag, title: `Agent PokePets ${version}`, notesFile: path.join(out, "NOTES.md"), prerelease: !!manifest.beta });
  }
  checkpoint(ctx, "drafted");

  if (release.draft) {
    // 3. Replace anything missing, half-uploaded or the wrong size; refuse files we didn't make.
    step(ctx, "Uploading files");
    const unexpected = release.assets.filter((a) => !names.includes(a.name));
    if (unexpected.length) fail(`The draft has files this release didn't make: ${unexpected.map((a) => a.name).join(", ")}. Remove them on GitHub, then publish again.`);
    for (const n of names) {
      const size = fs.statSync(path.join(out, n)).size;
      const have = release.assets.find((a) => a.name === n);
      if (have && have.state === "uploaded" && have.size === size) continue;
      if (have) await ctx.github.deleteAsset(release, have);
      await ctx.github.upload(release, path.join(out, n));
      checkpoint(ctx, `uploaded ${n}`);
    }
    release = await ctx.github.findRelease(tag);
    await verifyAssets(ctx, release, names, manifest);

    // 4. Publish only after every file checked out.
    step(ctx, "Publishing the release");
    await ctx.github.publishDraft(release, { prerelease: !!manifest.beta });
    checkpoint(ctx, "published");
    const after = await ctx.github.findRelease(tag);
    if (!after || after.draft) fail("GitHub still shows the release as a draft. Run publish again.");
    const ids = (r) => r.assets.map((a) => `${a.id}:${a.size}`).sort();
    if (!isDeepStrictEqual(ids(after), ids(release))) fail("The release's files changed while publishing. Check it on GitHub.");
    release = after;
  } else {
    await verifyAssets(ctx, release, names, manifest);
  }
  log(ctx, `\n✔ Published ${tag}: ${release.url}`);
  return release;
}

/** Downloads every asset and compares it to the manifest. A bad file is deleted so a re-run uploads it again. */
async function verifyAssets(ctx, release, names, manifest) {
  step(ctx, "Downloading the uploaded files and comparing checksums");
  if (release.assets.length !== names.length) fail(`The release has ${release.assets.length} files, expected ${names.length}. Run publish again.`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-release-verify-"));
  try {
    for (const n of names) {
      const asset = release.assets.find((a) => a.name === n);
      if (!asset || asset.state !== "uploaded") fail(`${n} isn't fully uploaded. Run publish again.`);
      const file = path.join(dir, n);
      await ctx.github.download(release, asset, file);
      if (sha256(file) !== manifest.assets[n]) {
        if (release.draft) await ctx.github.deleteAsset(release, asset);
        fail(`The uploaded ${n} doesn't match its checksum${release.draft ? "; it was removed from the draft. Run publish again to re-upload it" : ""}.`);
      }
      log(ctx, `  ✓ ${n}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- abort ----------

/**
 * Drops an unpublished release. Every piece is checked first and nothing changes unless all
 * checks pass. It removes only: the annotated tag prepare made (by its exact object id), the
 * release commit when it's the tip of main directly on origin/main and on no other branch,
 * prepare's version bump in the working tree, and dist/release/<v>.
 */
export async function abort(ctx, version) {
  requireVersion(version, "npm run release -- abort <x.y.z>");
  const tag = `v${version}`;
  const marker = readMarker(ctx);
  if (marker && marker.version !== version) fail(`The unfinished prepare is for ${marker.version}, not ${version}.`);
  const out = releaseDir(ctx, version);
  const manifest = readJson(path.join(out, "manifest.json"));

  git(ctx, "fetch", "--quiet", "origin", "main");
  if (remoteRef(ctx, `refs/tags/${tag}`)) fail(`${tag} is on GitHub already; it can't be aborted locally.`);

  const tagInfo = tagExists(ctx, tag) ? checkReleaseTag(ctx, version) : null;
  const mainHead = gitMaybe(ctx, "rev-parse", "--verify", "--quiet", "refs/heads/main");
  const headIsRelease = mainHead && git(ctx, "log", "-1", "--format=%s", mainHead) === `Release ${tag}`;
  const commit = tagInfo?.commit ?? (headIsRelease ? mainHead : null) ?? manifest?.commit ?? null;
  if (manifest && commit && manifest.commit !== commit) fail("The tag and manifest.json point at different commits. Remove them by hand.");

  let resetMain = null;
  if (commit && gitMaybe(ctx, "cat-file", "-e", `${commit}^{commit}`) !== null) {
    const parent = checkReleaseCommit(ctx, commit, version);
    const remotes = git(ctx, "branch", "-r", "--contains", commit);
    if (remotes) fail(`The release commit is already on ${remotes.split("\n")[0].trim()}; it can't be aborted locally.`);
    const branches = git(ctx, "for-each-ref", "--contains", commit, "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean);
    const others = branches.filter((b) => b !== "main");
    if (others.length) fail(`The release commit is also on ${others.join(", ")}. Remove it by hand.`);
    if (branches.includes("main")) {
      if (mainHead !== commit) fail("main has commits after the release commit. Remove it by hand.");
      if (parent !== git(ctx, "rev-parse", "origin/main")) fail("The release commit isn't directly on top of origin/main. Remove it by hand.");
      resetMain = parent;
    }
  }

  const onMain = gitMaybe(ctx, "symbolic-ref", "--quiet", "--short", "HEAD") === "main";
  const restore = marker && !(resetMain && onMain) ? versionFilesToRestore(ctx, marker) : [];
  if (resetMain && onMain) {
    const dirty = git(ctx, "status", "--porcelain");
    if (dirty) fail("main has uncommitted changes. Commit or stash them first.");
  }
  const dirs = [out, releaseDir(ctx, version, true)].filter((d) => fs.existsSync(d));
  if (!tagInfo && !resetMain && !restore.length && !marker && !dirs.length) fail(`There's no prepared ${tag} to abort.`);

  // Everything checked; now change things, each guarded by what was checked.
  if (tagInfo) git(ctx, "update-ref", "-d", `refs/tags/${tag}`, tagInfo.object);
  if (resetMain) {
    if (onMain) git(ctx, "reset", "--quiet", "--keep", resetMain);
    else git(ctx, "update-ref", "-m", `abort ${tag}`, "refs/heads/main", resetMain, commit);
  }
  if (restore.length) git(ctx, "checkout", "--", ...restore);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(markerPath(ctx), { force: true });
  const done = [tagInfo && `tag ${tag}`, resetMain && "the release commit", restore.length && "the version bump", dirs.length && "its files"].filter(Boolean);
  log(ctx, `✔ Dropped the unpublished ${tag}: ${done.join(", ") || "leftover state"}.`);
}
