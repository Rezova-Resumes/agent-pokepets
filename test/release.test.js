"use strict";
// Release prepare/publish/abort against a throwaway git repository with a local bare "origin"
// and a fake GitHub. No network, no packaging, nothing outside the temp folder.

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const load = () => import("../scripts/lib/release-core.mjs");
const loadFake = () => import("./fixtures/fake-github.mjs");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pp-release-test-"));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
const emptyConfig = path.join(tmpRoot, "gitconfig");
fs.writeFileSync(emptyConfig, "");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
};

let n = 0;
/** A repo at 0.1.0 on main, pushed to a bare origin. */
function makeRepo() {
  const dir = path.join(tmpRoot, `r${n++}`);
  const origin = `${dir}-origin.git`;
  const root = path.join(dir, "work");
  fs.mkdirSync(root, { recursive: true });
  const g = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin], { env });
  g("init", "--quiet", "-b", "main");
  const write = (f, v) => fs.writeFileSync(path.join(root, f), typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
  write("package.json", { name: "fake", version: "0.1.0", private: true });
  write("package-lock.json", { name: "fake", version: "0.1.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fake", version: "0.1.0" } } });
  write(".gitignore", "dist/\n");
  fs.mkdirSync(path.join(root, "src"));
  write("src/app.js", "console.log('hi');\n");
  g("add", ".");
  g("commit", "--quiet", "-m", "Initial");
  g("remote", "add", "origin", origin);
  g("push", "--quiet", "-u", "origin", "main");
  const og = (...args) => execFileSync("git", args, { cwd: origin, env, encoding: "utf8" }).trim();
  return { root, origin, g, og, write };
}

async function setup({ build } = {}) {
  const repo = makeRepo();
  const { FakeGitHub } = await loadFake();
  const github = new FakeGitHub();
  const stops = {};
  const confirms = [];
  const ctx = {
    root: repo.root,
    env,
    github,
    install: async () => {},
    build:
      build ??
      (async ({ version, out }) => {
        const zip = `Agent-PokePets-${version}-arm64.zip`;
        const dmg = `Agent-PokePets-${version}-arm64.dmg`;
        fs.writeFileSync(path.join(out, zip), `zip ${version} ${Math.random()}`);
        fs.writeFileSync(path.join(out, dmg), `dmg ${version} ${Math.random()}`.repeat(50));
        return { facts: { version }, artifacts: [zip, dmg] };
      }),
    confirm: async (_q, expected) => {
      confirms.push(expected);
      return true;
    },
    log: () => {},
    checkpoint: (stage) => {
      if (stops[stage]) {
        delete stops[stage];
        throw new Error(`stopped at ${stage}`);
      }
    },
  };
  const core = await load();
  return { ...repo, ctx, github, stops, confirms, core };
}

/** Everything abort or publish could change: refs here and on origin, the tree, dist/release. */
function snapshot({ root, g, og }) {
  const rel = path.join(root, "dist/release");
  const list = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).sort() : []);
  return {
    refs: g("for-each-ref", "--format=%(refname) %(objectname)"),
    head: g("rev-parse", "HEAD"),
    status: g("status", "--porcelain"),
    pkg: fs.readFileSync(path.join(root, "package.json"), "utf8"),
    lock: fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
    readme: fs.existsSync(path.join(root, "README.md")) ? fs.readFileSync(path.join(root, "README.md"), "utf8") : null,
    dist: list(rel).join("\n"),
    origin: og("for-each-ref", "--format=%(refname) %(objectname)"),
  };
}

const version = (root) => JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const remoteHas = (s, ref) => s.og("for-each-ref", ref) !== "";

// ---------- prepare and publish ----------

test("prepare then publish: atomic push, draft, verified upload, then published; re-running is a no-op", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  assert.equal(version(s.root), "0.1.1");
  assert.equal(s.g("log", "-1", "--format=%s"), "Release v0.1.1");
  assert.equal(s.g("cat-file", "-t", "v0.1.1"), "tag");
  assert.ok(!remoteHas(s, "refs/tags/v0.1.1"), "prepare pushes nothing");
  assert.equal(s.github.calls.includes("createDraft"), false);

  const release = await s.core.publish(s.ctx, "0.1.1");
  assert.equal(s.og("rev-parse", "main"), s.g("rev-parse", "HEAD"));
  assert.equal(s.og("rev-parse", "refs/tags/v0.1.1"), s.g("rev-parse", "refs/tags/v0.1.1"));
  assert.equal(release.draft, false);
  const r = s.github.releases[0];
  assert.deepEqual(r.assets.map((a) => a.name).sort(), ["Agent-PokePets-0.1.1-arm64.dmg", "Agent-PokePets-0.1.1-arm64.zip", "SHA256SUMS"]);
  // Created as a draft, everything uploaded and downloaded before it was published.
  const order = s.github.calls.filter((c) => c !== "findRelease" && c !== "requireAccess");
  assert.deepEqual(order, ["createDraft", "upload", "upload", "upload", "download", "download", "download", "publishDraft"]);
  assert.deepEqual(s.confirms, ["0.1.1"]);

  s.github.calls.length = 0;
  await s.core.publish(s.ctx, "0.1.1");
  assert.deepEqual(s.confirms, ["0.1.1"], "nothing left to do, so no confirmation");
  assert.deepEqual(s.github.calls.filter((c) => !["findRelease", "requireAccess", "download"].includes(c)), []);
  assert.equal(s.github.releases.length, 1);
});

test("betas are published as prereleases", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "minor", { beta: true });
  await s.core.publish(s.ctx, "0.2.0-beta.1");
  assert.equal(s.github.releases[0].prerelease, true);
});

test("publish needs the typed confirmation and does nothing without it", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  const before = snapshot(s);
  s.ctx.confirm = async () => false;
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /Not confirmed/);
  assert.deepEqual(snapshot(s), before);
  assert.equal(s.github.releases.length, 0);
});

test("publish refuses a repository that isn't public (the updater reads releases without signing in)", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.github.visibility = "PRIVATE";
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /not public/);
  assert.ok(!remoteHas(s, "refs/tags/v0.1.1"));
});

test("a failed push changes nothing on origin, and publish resumes afterwards", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  const flag = path.join(s.origin, "reject");
  fs.writeFileSync(path.join(s.origin, "hooks/pre-receive"), `#!/bin/sh\n[ -e "${flag}" ] && { echo "network down" >&2; exit 1; }\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(flag, "");
  const originBefore = s.og("for-each-ref");
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /push/);
  assert.equal(s.og("for-each-ref"), originBefore);
  assert.equal(s.github.releases.length, 0);

  fs.rmSync(flag);
  await s.core.publish(s.ctx, "0.1.1");
  assert.equal(s.github.releases[0].draft, false);
});

test("the push is atomic: if the tag is rejected, main isn't updated either", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  fs.writeFileSync(path.join(s.origin, "hooks/update"), `#!/bin/sh\ncase "$1" in refs/tags/*) echo "tag refused" >&2; exit 1;; esac\nexit 0\n`, { mode: 0o755 });
  const mainBefore = s.og("rev-parse", "main");
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"));
  assert.equal(s.og("rev-parse", "main"), mainBefore);
  assert.ok(!remoteHas(s, "refs/tags/v0.1.1"));
});

test("a lost create-draft response doesn't make a second release", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.github.faults.createDraft = "after";
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /network error during createDraft/);
  assert.equal(s.github.releases.length, 1);
  assert.equal(s.github.releases[0].draft, true);
  await s.core.publish(s.ctx, "0.1.1");
  assert.equal(s.github.releases.length, 1);
  assert.equal(s.github.releases[0].draft, false);
});

test("an interrupted upload leaves a hidden draft; the next run replaces the half-uploaded file", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.github.partialUpload = "Agent-PokePets-0.1.1-arm64.dmg";
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /connection reset/);
  const r = s.github.releases[0];
  assert.equal(r.draft, true, "never published with missing files");
  assert.ok(r.assets.some((a) => a.state === "starter"));

  s.github.calls.length = 0;
  await s.core.publish(s.ctx, "0.1.1");
  assert.equal(r.draft, false);
  assert.ok(r.assets.every((a) => a.state === "uploaded"));
  assert.equal(s.github.calls.filter((c) => c === "deleteAsset").length, 1);
  assert.equal(s.github.calls.filter((c) => c === "upload").length, 2, "uploads the half-done file and the one after it");
});

test("a failed network call at any stage can be resumed", async () => {
  for (const op of ["findRelease", "upload", "download", "publishDraft"]) {
    const s = await setup();
    await s.core.prepare(s.ctx, "patch");
    s.github.faults[op] = op === "publishDraft" ? "after" : "before";
    await assert.rejects(s.core.publish(s.ctx, "0.1.1"), new RegExp(`network error during ${op}`), op);
    await s.core.publish(s.ctx, "0.1.1");
    assert.equal(s.github.releases.length, 1, op);
    assert.equal(s.github.releases[0].draft, false, op);
    assert.equal(s.github.releases[0].assets.length, 3, op);
  }
});

test("an uploaded file that doesn't match its checksum is removed and the release stays a draft", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.github.corrupt.add("Agent-PokePets-0.1.1-arm64.dmg");
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /doesn't match its checksum/);
  const r = s.github.releases[0];
  assert.equal(r.draft, true);
  assert.ok(!r.assets.some((a) => a.name.endsWith(".dmg")));

  s.github.corrupt.clear();
  await s.core.publish(s.ctx, "0.1.1");
  assert.equal(r.draft, false);
  assert.equal(r.assets.length, 3);
});

test("publish refuses artifacts or SHA256SUMS that changed after prepare, before pushing anything", async () => {
  for (const file of ["Agent-PokePets-0.1.1-arm64.zip", "SHA256SUMS"]) {
    const s = await setup();
    await s.core.prepare(s.ctx, "patch");
    s.github.calls.length = 0;
    fs.appendFileSync(path.join(s.root, "dist/release/0.1.1", file), "tampered");
    const before = snapshot(s);
    await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /checksum mismatch/);
    assert.deepEqual(snapshot(s), before);
    assert.equal(s.github.calls.length, 0, "GitHub isn't contacted");
  }
});

test("publish refuses a retagged release, a moved origin/main or an unexpected file on the draft", async () => {
  let s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.g("tag", "-d", "v0.1.1");
  s.g("tag", "-a", "v0.1.1", "-m", "Agent PokePets 0.1.1", "HEAD~1");
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /no longer matches|isn't the release commit/);

  s = await setup();
  await s.core.prepare(s.ctx, "patch");
  const other = makeRepo();
  other.g("remote", "set-url", "origin", s.origin);
  other.g("fetch", "--quiet", "origin");
  other.g("reset", "--quiet", "--hard", "origin/main");
  other.write("src/other.js", "1\n");
  other.g("add", ".");
  other.g("commit", "--quiet", "-m", "Someone else's change");
  other.g("push", "--quiet", "origin", "main");
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /origin\/main moved/);
  assert.ok(!remoteHas(s, "refs/tags/v0.1.1"));

  s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.github.faults.publishDraft = "before";
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"));
  s.github.releases[0].assets.push({ id: 999, name: "notes.txt", size: 1, state: "uploaded", data: Buffer.from("x") });
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /didn't make: notes\.txt/);
  assert.equal(s.github.releases[0].draft, true);
});

test("publish refuses when the tag on GitHub is a different tag", async () => {
  const s = await setup();
  await s.core.prepare(s.ctx, "patch");
  s.og("tag", "v0.1.1", s.og("rev-parse", "main"));
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /isn't this release's tag/);
});

// ---------- interrupted prepare ----------

test("a prepare that fails before committing undoes itself", async () => {
  for (const stage of ["installed", "versioned", "built"]) {
    const s = await setup();
    const before = snapshot(s);
    s.stops[stage] = true;
    await assert.rejects(s.core.prepare(s.ctx, "patch"), new RegExp(`stopped at ${stage}`));
    assert.deepEqual(snapshot(s), before, stage);
    await s.core.prepare(s.ctx, "patch");
    assert.equal(version(s.root), "0.1.1");
  }
});

test("a prepare that fails after committing is left for abort, which restores main", async () => {
  for (const stage of ["committed", "tagged"]) {
    const s = await setup();
    const before = snapshot(s);
    s.stops[stage] = true;
    await assert.rejects(s.core.prepare(s.ctx, "patch"));
    assert.equal(s.g("log", "-1", "--format=%s"), "Release v0.1.1");
    await assert.rejects(s.core.prepare(s.ctx, "patch"), /didn't finish.*abort 0\.1\.1/);
    await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /didn't finish/);
    await s.core.abort(s.ctx, "0.1.1");
    assert.deepEqual(snapshot(s), before, stage);
  }
});

test("a prepare killed mid-build leaves state that abort undoes exactly", async () => {
  const s = await setup();
  const before = snapshot(s);
  const r = spawnSync(process.execPath, [path.join(__dirname, "fixtures/release-kill.mjs"), s.root], { env, encoding: "utf8" });
  assert.equal(r.signal, "SIGKILL", r.stderr);
  assert.equal(version(s.root), "0.1.1", "the bump is still in the working tree");
  await assert.rejects(s.core.prepare(s.ctx, "patch"), /didn't finish/);
  await assert.rejects(s.core.publish(s.ctx, "0.1.1"), /didn't finish/);
  await assert.rejects(s.core.abort(s.ctx, "0.1.2"), /unfinished prepare is for 0\.1\.1/);
  await s.core.abort(s.ctx, "0.1.1");
  assert.deepEqual(snapshot(s), before);
});

test("an interrupted dry run is cleaned up by abort", async () => {
  const s = await setup();
  const before = snapshot(s);
  s.g("checkout", "--quiet", "-b", "feature");
  const onFeature = snapshot(s);
  const r = spawnSync(process.execPath, ["-e", `
    import(${JSON.stringify(path.join(__dirname, "../scripts/lib/release-core.mjs"))}).then(async (core) => {
      const { FakeGitHub } = await import(${JSON.stringify(path.join(__dirname, "fixtures/fake-github.mjs"))});
      await core.prepare({ root: ${JSON.stringify(s.root)}, github: new FakeGitHub(), install: async () => {}, log: () => {},
        build: async () => process.kill(process.pid, "SIGKILL") }, "patch", { dryRun: true });
    });`], { env, encoding: "utf8" });
  assert.equal(r.signal, "SIGKILL", r.stderr);
  assert.ok(fs.existsSync(path.join(s.root, "dist/release/0.1.1-dry-run")));
  await s.core.abort(s.ctx, "0.1.1");
  assert.deepEqual(snapshot(s), onFeature);
  assert.notDeepEqual(before.refs, onFeature.refs);
});

test("a dry run leaves no commit, tag or version change", async () => {
  const s = await setup();
  const before = snapshot(s);
  await s.core.prepare(s.ctx, "patch", { dryRun: true });
  const after = snapshot(s);
  assert.deepEqual({ ...after, dist: "" }, { ...before, dist: "" });
  assert.match(after.dist, /0\.1\.1-dry-run/);
});

// ---------- abort ----------

test("abort drops a prepared release and nothing else", async () => {
  const s = await setup();
  s.g("tag", "-a", "v0.0.9", "-m", "older"); // unrelated tag
  s.g("branch", "keep-me");
  const before = snapshot(s);
  await s.core.prepare(s.ctx, "patch");
  await s.core.abort(s.ctx, "0.1.1");
  assert.deepEqual(snapshot(s), before);
});

test("abort refuses anything prepare didn't make, and changes nothing when it refuses", async () => {
  const cases = {
    "a lightweight tag": [/lightweight tag/, async (s) => s.g("tag", "v0.1.1")],
    "an annotated tag with another message": [/wasn't made by prepare/, async (s) => s.g("tag", "-a", "v0.1.1", "-m", "hand-made")],
    "a release tag on a commit that changes more than the version": [/changes more than the version: src\/app\.js/, async (s) => {
      s.write("package.json", { name: "fake", version: "0.1.1", private: true });
      s.write("src/app.js", "changed\n");
      s.g("commit", "--quiet", "-am", "Release v0.1.1");
      s.g("tag", "-a", "v0.1.1", "-m", "Agent PokePets 0.1.1");
    }],
    "a release commit that changes package.json beyond its version": [/changes package\.json beyond its version/, async (s) => {
      s.write("package.json", { name: "fake", version: "0.1.1", private: true, extra: 1 });
      s.g("commit", "--quiet", "-am", "Release v0.1.1");
    }],
    "commits on top of the release commit": [/commits after the release commit/, async (s) => {
      await s.core.prepare(s.ctx, "patch");
      s.write("src/new.js", "1\n");
      s.g("add", ".");
      s.g("commit", "--quiet", "-m", "Later work");
    }],
    "the release commit on another branch": [/also on other/, async (s) => {
      await s.core.prepare(s.ctx, "patch");
      s.g("branch", "other");
    }],
    "the release commit already pushed": [/already on origin\/main/, async (s) => {
      await s.core.prepare(s.ctx, "patch");
      s.g("push", "--quiet", "origin", "main");
    }],
    "the tag already pushed": [/on GitHub already/, async (s) => {
      await s.core.prepare(s.ctx, "patch");
      s.g("push", "--quiet", "origin", "v0.1.1");
    }],
    "uncommitted changes on main": [/uncommitted changes/, async (s) => {
      await s.core.prepare(s.ctx, "patch");
      s.write("src/app.js", "work in progress\n");
    }],
    "an unfinished prepare whose package.json was edited since": [/package\.json has changes that aren't this release's version bump/, async (s) => {
      s.ctx.build = async () => {
        s.write("package.json", { name: "fake", version: "0.1.1", private: true, edited: true });
        throw new Error("boom");
      };
      await assert.rejects(s.core.prepare(s.ctx, "patch"));
    }],
  };
  for (const [name, [reason, arrange]] of Object.entries(cases)) {
    const s = await setup();
    await arrange(s);
    const before = snapshot(s);
    await assert.rejects(s.core.abort(s.ctx, "0.1.1"), reason, name);
    assert.deepEqual(snapshot(s), before, name);
  }
});

test("abort rejects bad versions and has nothing to do on a clean repo", async () => {
  const s = await setup();
  const before = snapshot(s);
  for (const v of [undefined, "v0.1.1", "../0.1.1", "0.1", "latest"]) await assert.rejects(s.core.abort(s.ctx, v), /Usage/, String(v));
  await assert.rejects(s.core.abort(s.ctx, "0.1.1"), /no prepared v0\.1\.1/);
  assert.deepEqual(snapshot(s), before);
});

// ---------- artifact names, download links and README ----------

const RELEASES = "https://github.com/Rezova-Resumes/agent-pokepets/releases";
const linkTargets = (text) => [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);

/** What a stable release builds, by the names release.mjs uses. */
async function releaseFiles(v) {
  const { artifactName } = await load();
  return [
    artifactName("mac-zip", v),
    artifactName("mac-dmg", v),
    ...["x64", "arm64"].map((arch) => artifactName("linux", v, { arch })),
    ...["x64", "arm64"].flatMap((arch) => [artifactName("win-zip", v, { arch }), artifactName("win-setup", v, { arch })]),
  ];
}

test("the updater's ZIPs keep versioned names; hand downloads have stable names; local previews are marked", async () => {
  const { artifactName } = await load();
  const { assetName } = require("../src/main/update/policy");
  assert.equal(artifactName("mac-zip", "1.2.3"), assetName("1.2.3", { platform: "darwin", arch: "arm64" }));
  for (const arch of ["x64", "arm64"]) assert.equal(artifactName("win-zip", "1.2.3-beta.1", { arch }), assetName("1.2.3-beta.1", { platform: "win32", arch }));
  assert.equal(artifactName("mac-dmg", "1.2.3"), "Agent-PokePets-mac-arm64.dmg");
  assert.equal(artifactName("win-setup", "1.2.3", { arch: "arm64" }), "Agent-PokePets-Setup-win-arm64.exe");
  assert.equal(artifactName("linux", "1.2.3", { arch: "x64" }), "Agent-PokePets-linux-x64.tar.gz");
  assert.equal(artifactName("win-setup", "1.2.3", { arch: "x64", local: true }), "Agent-PokePets-1.2.3-local-Setup-win-x64.exe");
  assert.equal(artifactName("win-zip", "1.2.3", { arch: "x64", local: true }), "Agent-PokePets-1.2.3-local-win32-x64.zip");
  const names = await releaseFiles("1.2.3");
  assert.equal(new Set(names).size, names.length, "every file has its own name");
});

test("release notes link every built file plus checksums at the release tag, betas included", async () => {
  const { downloadLinks } = await load();
  const files = await releaseFiles("1.2.3-beta.1");
  const links = downloadLinks("v1.2.3-beta.1", files);
  assert.deepEqual(links.map((l) => linkTargets(l)[0]), [...files, "SHA256SUMS"].map((f) => `${RELEASES}/download/v1.2.3-beta.1/${f}`));
  const label = (f) => links[files.indexOf(f)].match(/^- \[(.+?)\]/)[1];
  assert.equal(label("Agent-PokePets-Setup-win-x64.exe"), "Windows · x64 · installer");
  assert.equal(label("Agent-PokePets-Setup-win-arm64.exe"), "Windows · ARM64 · installer");
  assert.equal(label("Agent-PokePets-1.2.3-beta.1-win32-arm64.zip"), "Windows · ARM64 · portable ZIP");
  assert.equal(label("Agent-PokePets-linux-arm64.tar.gz"), "Linux (experimental) · ARM64 · tar.gz");
  assert.equal(label("Agent-PokePets-mac-arm64.dmg"), "Mac · Apple silicon · DMG");
});

test("install notes describe the installer only when the release has one", async () => {
  const { installNotes } = await load();
  const full = installNotes(await releaseFiles("1.2.3")).join("\n");
  assert.match(full, /Run the installer/);
  assert.match(full, /%LOCALAPPDATA%\\Programs\\Agent PokePets/);
  assert.match(full, /More info\*\*, then \*\*Run anyway/);
  assert.match(full, /Smart App Control/);
  const zipOnly = installNotes(["Agent-PokePets-1.2.3-win32-x64.zip"]).join("\n");
  assert.doesNotMatch(zipOnly, /installer/);
  assert.match(zipOnly, /Extract the entire unsigned ZIP/);
  assert.deepEqual(installNotes(["Agent-PokePets-1.2.3-arm64.zip", "Agent-PokePets-1.2.3-arm64.dmg"]).length, 1, "Mac only");
});

test("README downloads link through releases/latest for stable names and only to files the release has", async () => {
  const { readmeDownloads } = await load();
  const block = readmeDownloads("v1.2.3", (await releaseFiles("1.2.3")).reverse());
  const targets = linkTargets(block);
  assert.deepEqual(targets, [
    "#get-started-on-mac",
    `${RELEASES}/latest/download/Agent-PokePets-mac-arm64.dmg`,
    "#windows-1011",
    `${RELEASES}/latest/download/Agent-PokePets-Setup-win-x64.exe`,
    `${RELEASES}/latest/download/Agent-PokePets-Setup-win-arm64.exe`,
    "#linux-experimental",
    `${RELEASES}/latest/download/Agent-PokePets-linux-x64.tar.gz`,
    `${RELEASES}/latest/download/Agent-PokePets-linux-arm64.tar.gz`,
    `${RELEASES}/latest`,
  ]);
  assert.doesNotMatch(block, /v1\.2\.3|Build from source/, "nothing tied to one version, nothing missing");

  // A release from before stable names: pinned to its tag, and the missing platforms are named.
  const old = readmeDownloads("v0.2.0", ["Agent-PokePets-0.2.0-arm64.zip", "Agent-PokePets-0.2.0-arm64.dmg"]);
  assert.deepEqual(linkTargets(old), ["#get-started-on-mac", `${RELEASES}/download/v0.2.0/Agent-PokePets-0.2.0-arm64.dmg`, "#windows-1011", "#linux-experimental", `${RELEASES}/latest`]);
  assert.equal(old.match(/Build from source/g)?.length, 2);
  const noLinux = readmeDownloads("v1.2.3", (await releaseFiles("1.2.3")).filter((f) => !f.includes("linux")));
  assert.ok(!linkTargets(noLinux).some((t) => t.endsWith(".tar.gz")));
  assert.match(noLinux, /\[Build from source\]\(#linux-experimental\)/);
});

test("updater ZIPs alone do not offer installers or point Mac users to DMG instructions", async () => {
  const { readmeDownloads } = await load();
  const block = readmeDownloads("v1.2.3", ["Agent-PokePets-1.2.3-arm64.zip", "Agent-PokePets-1.2.3-win32-x64.zip", "SHA256SUMS"]);
  assert.deepEqual(linkTargets(block), ["INSTALL-FOR-AGENTS.md", "#windows-1011", "#linux-experimental", `${RELEASES}/latest`]);
  assert.equal(block.match(/\[Build from source\]/g)?.length, 3);
});

test("this repository's README has one download block that links only to what a release has", async () => {
  const { readmeDownloads, replaceDownloads } = await load();
  const readme = fs.readFileSync(path.join(__dirname, "../README.md"), "utf8");
  const start = readme.indexOf("<!-- downloads:start");
  const end = readme.indexOf("<!-- downloads:end -->") + "<!-- downloads:end -->".length;
  assert.ok(start >= 0 && end > start && replaceDownloads(readme, "") !== null, "exactly one block");
  const block = readme.slice(start, end);
  // Rebuild it from its own links: it must be exactly what prepare would write for that release.
  const files = linkTargets(block).filter((t) => t.includes("/download/")).map((t) => decodeURIComponent(t.split("/").pop()));
  const tags = new Set(linkTargets(block).map((t) => t.match(/\/download\/(v[^/]+)\//)?.[1]).filter(Boolean));
  assert.ok(tags.size <= 1, "pinned links all point at one release");
  assert.equal(block, readmeDownloads([...tags][0] ?? "v0.0.0", files));
  // Elsewhere README only points at releases in general, never at a file of a release.
  const rest = replaceDownloads(readme, "");
  assert.deepEqual(linkTargets(rest).filter((t) => /releases\/(latest\/)?download\//.test(t)), []);
});

test("replaceDownloads needs exactly one block", async () => {
  const { replaceDownloads } = await load();
  const b = "<!-- downloads:start -->\nold\n<!-- downloads:end -->";
  assert.equal(replaceDownloads(`a\n${b}\nz`, "NEW"), "a\nNEW\nz");
  assert.equal(replaceDownloads("no block", "NEW"), null);
  assert.equal(replaceDownloads(`${b}\n${b}`, "NEW"), null);
  assert.equal(replaceDownloads("<!-- downloads:end --> <!-- downloads:start", "NEW"), null);
});

// ---------- prepare and README ----------

const README_TEXT = (block) => `# Fake\n\nIntro.\n\n${block}\n\n## More\n\nText.\n`;

async function setupWithReadme() {
  const s = await setup({
    build: async ({ version: v, out }) => {
      const artifacts = await releaseFiles(v);
      for (const f of artifacts) fs.writeFileSync(path.join(out, f), `${f} ${Math.random()}`);
      return { facts: { version: v }, artifacts };
    },
  });
  s.write("README.md", README_TEXT(s.core.readmeDownloads("v0.1.0", ["Agent-PokePets-0.1.0-arm64.dmg"])));
  s.g("add", "README.md");
  s.g("commit", "--quiet", "-m", "Add README");
  s.g("push", "--quiet", "origin", "main");
  return s;
}

test("a stable prepare puts README's new download links in the release commit; publish accepts it", async () => {
  const s = await setupWithReadme();
  await s.core.prepare(s.ctx, "patch");
  assert.deepEqual(s.g("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["README.md", "package-lock.json", "package.json"]);
  const readme = fs.readFileSync(path.join(s.root, "README.md"), "utf8");
  assert.equal(readme, README_TEXT(s.core.readmeDownloads("v0.1.1", await releaseFiles("0.1.1"))));
  assert.match(readme, /latest\/download\/Agent-PokePets-Setup-win-x64\.exe/);
  assert.equal(s.g("status", "--porcelain"), "");
  const notes = fs.readFileSync(path.join(s.root, "dist/release/0.1.1/NOTES.md"), "utf8");
  assert.match(notes, /download\/v0\.1\.1\/Agent-PokePets-Setup-win-arm64\.exe/);
  await s.core.publish(s.ctx, "0.1.1");
  assert.equal(s.og("rev-parse", "main"), s.g("rev-parse", "HEAD"));

  // The next release with the same platforms leaves README unchanged.
  await s.core.prepare(s.ctx, "patch");
  assert.deepEqual(s.g("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["package-lock.json", "package.json"]);
});

test("betas and dry runs leave README alone", async () => {
  const s = await setupWithReadme();
  const readme = fs.readFileSync(path.join(s.root, "README.md"), "utf8");
  await s.core.prepare(s.ctx, "patch", { dryRun: true });
  assert.equal(fs.readFileSync(path.join(s.root, "README.md"), "utf8"), readme);
  assert.equal(s.g("status", "--porcelain"), "");
  await s.core.prepare(s.ctx, "minor", { beta: true });
  assert.ok(!s.g("show", "--name-only", "--format=", "HEAD").includes("README.md"));
  assert.equal(fs.readFileSync(path.join(s.root, "README.md"), "utf8"), readme);
});

test("a prepare that fails after writing README restores it, and abort restores it after a kill", async () => {
  const s = await setupWithReadme();
  const before = snapshot(s);
  const realCommit = s.ctx.checkpoint;
  let readmeSeen = null;
  s.ctx.checkpoint = (stage) => {
    if (stage === "committed") readmeSeen = fs.readFileSync(path.join(s.root, "README.md"), "utf8");
    realCommit(stage);
  };
  s.stops.committed = true;
  await assert.rejects(s.core.prepare(s.ctx, "patch"), /stopped at committed/);
  assert.match(readmeSeen, /Setup-win-x64/);
  await s.core.abort(s.ctx, "0.1.1");
  assert.deepEqual(snapshot(s), before);

  // A failure before the commit undoes README itself.
  const origWrite = fs.writeFileSync;
  let failNotes = true;
  fs.writeFileSync = function (file, ...rest) {
    if (failNotes && String(file).endsWith("NOTES.md")) {
      failNotes = false;
      throw new Error("disk full");
    }
    return origWrite.call(this, file, ...rest);
  };
  try {
    await assert.rejects(s.core.prepare(s.ctx, "patch"), /disk full/);
  } finally {
    fs.writeFileSync = origWrite;
  }
  assert.deepEqual(snapshot(s), before);
});

test("release commits may change README only inside the download block", async () => {
  const cases = {
    "outside the block": [/changes README\.md beyond its version/, (text) => text.replace("Intro.", "Edited intro.")],
    "the block removed": [/changes README\.md beyond its version/, (text) => text.replace(/<!-- downloads:start[\s\S]*<!-- downloads:end -->/, "")],
  };
  for (const [name, [reason, edit]] of Object.entries(cases)) {
    const s = await setupWithReadme();
    s.write("package.json", { name: "fake", version: "0.1.1", private: true });
    s.write("README.md", edit(fs.readFileSync(path.join(s.root, "README.md"), "utf8")));
    s.g("commit", "--quiet", "-am", "Release v0.1.1");
    s.g("tag", "-a", "v0.1.1", "-m", "Agent PokePets 0.1.1");
    const before = snapshot(s);
    await assert.rejects(s.core.abort(s.ctx, "0.1.1"), reason, name);
    assert.deepEqual(snapshot(s), before, name);
  }
  // Inside the block is fine: abort recognises it as a release commit and drops it.
  const s = await setupWithReadme();
  const before = snapshot(s);
  s.write("package.json", { name: "fake", version: "0.1.1", private: true });
  const readme = fs.readFileSync(path.join(s.root, "README.md"), "utf8");
  s.write("README.md", s.core.replaceDownloads(readme, s.core.readmeDownloads("v0.1.1", await releaseFiles("0.1.1"))));
  s.g("commit", "--quiet", "-am", "Release v0.1.1");
  s.g("tag", "-a", "v0.1.1", "-m", "Agent PokePets 0.1.1");
  await s.core.abort(s.ctx, "0.1.1");
  assert.deepEqual(snapshot(s), before);
});
