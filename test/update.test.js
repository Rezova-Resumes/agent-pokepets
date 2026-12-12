"use strict";
// In-app updates (src/main/update/): which builds update, which release they take, checksums, the
// designated-requirement trust check (codesign mocked), the state machine, and the rule that the
// app never restarts by itself while agents are busy or Quick Chat is open.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { updatePolicy, assetName, pickRelease, allowedDownloadUrl, restartBlockers, releasePage } = require("../src/main/update/policy");
const mac = require("../src/main/update/mac-install");
const { Updater, transition } = require("../src/main/update/updater");
const { githubFeed, folderFeed, FeedError, USER_AGENT } = require("../src/main/update/feed");
const { macTargetProblem } = require("../src/main/update/platform-mac");
const { winPlatform, winTargetProblem, packageRoot, checkPackage } = require("../src/main/update/platform-win");
const { InstallError } = require("../src/main/update/install-core");

const tmp = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pp-update-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ---------- policy: never in dev ----------

test("only the installed app checks GitHub; dev builds and test profiles never do", () => {
  assert.deepEqual(updatePolicy({ kind: "prod", packaged: true, platform: "darwin" }), { enabled: true, feed: "github", test: false });
  assert.deepEqual(updatePolicy({ kind: "prod", packaged: true, platform: "win32" }), { enabled: true, feed: "github", test: false });
  // npm start, the signed dev app, a throwaway profile
  for (const p of [
    { kind: "dev", packaged: false },
    { kind: "devapp", packaged: true },
    { kind: "custom", packaged: false },
    { kind: "custom", packaged: true },
    { kind: "custom", packaged: true, debug: true }, // no feed
    { kind: "custom", packaged: true, env: { POKEPETS_UPDATE_FEED: "/x" } }, // no debug
    { kind: "custom", packaged: false, debug: true, env: { POKEPETS_UPDATE_FEED: "/x" } }, // npm start
    { kind: "devapp", packaged: true, debug: true, env: { POKEPETS_UPDATE_FEED: "/x" } },
    { kind: "dev", packaged: false, debug: true, env: { POKEPETS_UPDATE_FEED: "/x" } },
  ]) {
    assert.equal(updatePolicy({ platform: "darwin", ...p }).enabled, false, JSON.stringify(p));
  }
  const linux = updatePolicy({ kind: "prod", packaged: true, platform: "linux" });
  assert.equal(linux.enabled, false);
  assert.match(linux.reason, /Linux updates are manual.*archive/);
});

test("the fake feed works only in a packaged throwaway profile with POKEPETS_DEBUG, never in the installed one", () => {
  const env = { POKEPETS_UPDATE_FEED: "/tmp/feed" };
  assert.deepEqual(updatePolicy({ kind: "custom", packaged: true, debug: true, env, platform: "darwin" }), { enabled: true, feed: { dir: path.resolve("/tmp/feed") }, test: true });
  // The installed app ignores it, even with POKEPETS_DEBUG.
  assert.deepEqual(updatePolicy({ kind: "prod", packaged: true, debug: true, env, platform: "darwin" }), { enabled: true, feed: "github", test: false });
});

test("a test profile never targets the installed app, and odd install locations stop updates", () => {
  const home = "/Users/me";
  const ok = () => true;
  assert.equal(macTargetProblem({ bundle: "/Applications/Agent PokePets.app", home, test: false, writable: ok }), null);
  assert.match(macTargetProblem({ bundle: "/Applications/Agent PokePets.app", home, test: true, writable: ok }), /never update the installed app/);
  assert.match(macTargetProblem({ bundle: "/Users/me/Applications/Agent PokePets.app", home, test: true, writable: ok }), /never update the installed app/);
  assert.equal(macTargetProblem({ bundle: "/tmp/x/Agent PokePets.app", home, test: true, writable: ok }), null);
  assert.match(macTargetProblem({ bundle: "/Volumes/Agent PokePets/Agent PokePets.app", home, test: false, writable: ok }), /Move Agent PokePets to Applications/);
  assert.match(macTargetProblem({ bundle: "/private/var/folders/x/AppTranslocation/y/d/Agent PokePets.app", home, test: false, writable: ok }), /Move/);
  assert.match(macTargetProblem({ bundle: "/Applications/Agent PokePets.app", home, test: false, writable: () => false }), /Can't write/);
  assert.match(macTargetProblem({ bundle: "/usr/bin/node", home, test: false, writable: ok }), /Not running from an app/);
  // However it's spelled: another case on a case-insensitive disk, or a path that's the same folder on disk.
  assert.match(macTargetProblem({ bundle: "/applications/Agent PokePets.app", home, test: true, writable: ok }), /never update the installed app/);
  assert.match(macTargetProblem({ bundle: "/Users/ME/applications/Agent PokePets.app", home, test: true, writable: ok }), /never update the installed app/);
  assert.match(macTargetProblem({ bundle: "/tmp/link-to-apps/Agent PokePets.app", home, test: true, writable: ok, sameFolder: () => true }), /never update the installed app/);
  assert.equal(macTargetProblem({ bundle: "/tmp/x/Agent PokePets.app", home, test: true, writable: ok, sameFolder: () => false }), null);

  const env = { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
  const exe = path.join(env.LOCALAPPDATA, "Programs", "Agent PokePets", "Agent PokePets.exe");
  assert.equal(winTargetProblem({ execPath: exe, env, test: false }), null);
  const portable = winTargetProblem({ execPath: "C:\\dist\\Agent PokePets.exe", env, test: false });
  assert.ok(portable.includes("%LOCALAPPDATA%\\Programs\\Agent PokePets"));
  assert.doesNotMatch(portable, /npm/);
  assert.match(winTargetProblem({ execPath: exe, env: {}, test: false }), /Download updates manually/);
  assert.match(winTargetProblem({ execPath: exe, env, test: true }), /Test profiles stop before the swap/);
});

test("the Applications check compares folders on disk, so a symlink to ~/Applications counts", (t) => {
  const { inApplications } = require("../src/main/update/platform-mac");
  const applier = require("../src/main/update/applier");
  const home = tmp(t);
  fs.mkdirSync(path.join(home, "Applications"));
  const link = path.join(home, "elsewhere");
  fs.symlinkSync(path.join(home, "Applications"), link);
  fs.mkdirSync(path.join(home, "other"));
  for (const check of [inApplications, applier.inApplications]) {
    assert.equal(check(path.join(link, "Agent PokePets.app"), home), true);
    assert.equal(check(path.join(home, "other", "Agent PokePets.app"), home), false);
  }
});

// ---------- version and channel selection ----------

const rel = (tag, { prerelease = false, draft = false, files } = {}) => {
  const v = tag.replace(/^v/, "");
  return {
    tag_name: tag,
    draft,
    prerelease,
    html_url: `https://github.com/Rezova-Resumes/agent-pokepets/releases/tag/${tag}`,
    assets: (files ?? [`Agent-PokePets-${v}-arm64.zip`, `Agent-PokePets-${v}-win32-x64.zip`, "SHA256SUMS"]).map((name) => ({ name, size: 10, browser_download_url: `https://github.com/Rezova-Resumes/agent-pokepets/releases/download/${tag}/${name}` })),
  };
};
const mac64 = { platform: "darwin", arch: "arm64" };

test("asset names per system", () => {
  assert.equal(assetName("1.2.3", mac64), "Agent-PokePets-1.2.3-arm64.zip");
  assert.equal(assetName("1.2.3", { platform: "darwin", arch: "x64" }), null); // releases are arm64 only
  assert.equal(assetName("1.2.3", { platform: "win32", arch: "x64" }), "Agent-PokePets-1.2.3-win32-x64.zip");
  assert.equal(assetName("1.2.3", { platform: "win32", arch: "arm64" }), "Agent-PokePets-1.2.3-win32-arm64.zip");
  assert.equal(assetName("1.2.3", { platform: "linux", arch: "x64" }), null);
});

test("stable channel: the newest stable release newer than this one", () => {
  const list = [rel("v0.2.0"), rel("v0.3.0-beta.1", { prerelease: true }), rel("v0.2.1"), rel("v0.4.0", { draft: true }), rel("v0.1.9")];
  const r = pickRelease(list, { current: "0.2.0", ...mac64 });
  assert.equal(r.version, "0.2.1");
  assert.equal(r.asset.name, "Agent-PokePets-0.2.1-arm64.zip");
  assert.equal(r.sums.name, "SHA256SUMS");
  assert.equal(r.prerelease, false);
  assert.equal(r.url, "https://github.com/Rezova-Resumes/agent-pokepets/releases/tag/v0.2.1");
  assert.equal(pickRelease([rel("v0.2.0"), rel("v0.1.0")], { current: "0.2.0", ...mac64 }), null, "not newer");
  assert.equal(pickRelease([], { current: "0.2.0", ...mac64 }), null);
  assert.equal(pickRelease("nonsense", { current: "0.2.0", ...mac64 }), null);
});

test("beta channel adds prereleases; a stable release still wins when it's newer", () => {
  const list = [rel("v0.2.1"), rel("v0.3.0-beta.2", { prerelease: true }), rel("v0.3.0-beta.1", { prerelease: true })];
  assert.equal(pickRelease(list, { current: "0.2.0", beta: true, ...mac64 }).version, "0.3.0-beta.2");
  assert.equal(pickRelease(list, { current: "0.2.0", beta: false, ...mac64 }).version, "0.2.1");
  assert.equal(pickRelease([...list, rel("v0.3.0")], { current: "0.3.0-beta.1", beta: true, ...mac64 }).version, "0.3.0");
  // On a beta with beta updates turned off, only a newer stable release counts.
  assert.equal(pickRelease(list, { current: "0.3.0-beta.1", beta: false, ...mac64 }), null);
});

test("releases without this system's file, without SHA256SUMS, mislabeled or with odd tags are skipped", () => {
  const noMac = rel("v0.2.3", { files: ["Agent-PokePets-0.2.3-win32-x64.zip", "SHA256SUMS"] });
  const noSums = rel("v0.2.4", { files: ["Agent-PokePets-0.2.4-arm64.zip"] });
  const betaAsStable = rel("v0.2.5-beta.1"); // not marked prerelease
  const stableAsPre = rel("v0.2.6", { prerelease: true });
  const odd = rel("nightly");
  const list = [noMac, noSums, betaAsStable, stableAsPre, odd, rel("v0.2.2")];
  assert.equal(pickRelease(list, { current: "0.2.0", beta: true, ...mac64 }).version, "0.2.2");
  assert.equal(pickRelease(list, { current: "0.2.0", platform: "win32", arch: "x64" }).version, "0.2.3");
});

test("release pages and downloads stay on GitHub over https", () => {
  assert.equal(releasePage("https://evil.example/x", "v1.0.0"), "https://github.com/Rezova-Resumes/agent-pokepets/releases/tag/v1.0.0");
  assert.equal(allowedDownloadUrl("https://github.com/Rezova-Resumes/agent-pokepets/releases/download/v1/a.zip"), true);
  assert.equal(allowedDownloadUrl("https://objects.githubusercontent.com/x"), true);
  assert.equal(allowedDownloadUrl("https://release-assets.githubusercontent.com/x"), true);
  assert.equal(allowedDownloadUrl("http://github.com/x"), false);
  assert.equal(allowedDownloadUrl("https://github.com.evil.example/x"), false);
  assert.equal(allowedDownloadUrl("https://user:pw@github.com/x"), false);
  assert.equal(allowedDownloadUrl("file:///etc/passwd"), false);
  assert.equal(allowedDownloadUrl("not a url"), false);
});

// ---------- checksums ----------

test("SHA256SUMS: parsing and checking a download", async (t) => {
  const d = tmp(t);
  const zip = path.join(d, "a.zip");
  fs.writeFileSync(zip, "hello");
  const good = `${sha("hello")}  a.zip\n${sha("x")}  b.dmg\n`;
  assert.deepEqual(mac.parseSums(`${good}garbage\n`), { "a.zip": sha("hello"), "b.dmg": sha("x") });
  assert.equal(await mac.checkSum(zip, "a.zip", good), sha("hello"));
  await assert.rejects(mac.checkSum(zip, "a.zip", `${sha("other")}  a.zip\n`), /doesn't match SHA256SUMS/);
  await assert.rejects(mac.checkSum(zip, "a.zip", `${sha("hello")}  c.zip\n`), /isn't listed in SHA256SUMS/);
  await assert.rejects(mac.checkSum(zip, "a.zip", ""), InstallError);
});

// ---------- the designated-requirement check (codesign mocked) ----------

const RUNNING_DR = 'identifier "com.osirispatience.agent-pokepets" and certificate root = H"aaaa"';
const HELPER_DR = 'identifier "com.osirispatience.agent-pokepets.native-helper" and certificate root = H"aaaa"';

/** A fake app bundle, and a fake `run` that answers PlistBuddy and codesign for it. */
function fakeApp(dir, { version = "0.3.0", bundleId = "com.osirispatience.agent-pokepets", name = "Agent PokePets", dr = RUNNING_DR, intact = true, marker = false } = {}) {
  const app = path.join(dir, "Agent PokePets.app");
  fs.mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents/Info.plist"), "plist");
  fs.writeFileSync(path.join(app, "Contents/Resources/pokepets-helper"), "helper");
  if (marker) fs.writeFileSync(path.join(app, "Contents/Resources/pokepets-channel.json"), "{}");
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd.endsWith("PlistBuddy")) return { "Print :CFBundleShortVersionString": version, "Print :CFBundleIdentifier": bundleId, "Print :CFBundleName": name }[args[1]];
    const target = args.at(-1);
    if (args[0] === "-d" && args[1] === "-r-") return `Executable=${target}\ndesignated => ${target.endsWith("helper") ? dr.replace("agent-pokepets\"", "agent-pokepets.native-helper\"") : dr}`;
    if (args[0] === "-dvvv") return "CDHash=abc123";
    if (args.includes("--verify")) {
      const fail = (msg) => Object.assign(new Error("codesign failed"), { stderr: msg });
      if (!intact) throw fail("a sealed resource is missing or invalid");
      const req = args.find((a) => a.startsWith("-R="));
      // The mock "satisfies" a requirement when it's the one this app is signed with.
      const signed = target.endsWith("helper") ? dr.replace("agent-pokepets\"", "agent-pokepets.native-helper\"") : dr;
      if (req && req.slice(3) !== signed) throw fail("test-requirement: code failed to satisfy specified code requirement(s)");
      return "";
    }
    throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
  };
  return { app, run, calls };
}
const expect = { bundleId: "com.osirispatience.agent-pokepets", appName: "Agent PokePets", version: "0.3.0", requirement: RUNNING_DR, helperRequirement: HELPER_DR };

test("a build signed like the running app passes, checked with codesign -R against the running app's requirement", async (t) => {
  const f = fakeApp(tmp(t));
  const facts = await mac.checkApp(f.app, expect, f.run);
  assert.equal(facts.version, "0.3.0");
  assert.ok(f.calls.some((c) => c[0] === "/usr/bin/codesign" && c.includes("--deep") && c.includes(`-R=${RUNNING_DR}`) && c.at(-1) === f.app));
  assert.ok(f.calls.some((c) => c.includes(`-R=${HELPER_DR}`) && c.at(-1).endsWith("pokepets-helper")));
});

test("a build signed by anyone else fails clearly and must be installed by hand (e.g. the switch to a Developer ID)", async (t) => {
  const f = fakeApp(tmp(t), { dr: 'identifier "com.osirispatience.agent-pokepets" and anchor apple generic and certificate leaf[subject.OU] = "TEAMID"' });
  const err = await mac.checkApp(f.app, expect, f.run).catch((e) => e);
  assert.ok(err instanceof mac.TrustError, err.message);
  assert.equal(err.manual, true);
  assert.match(err.message, /Install this update by hand/);
});

test("a broken signature, wrong bundle id, name, version or a dev build is refused (not a by-hand case)", async (t) => {
  const cases = [
    [{ intact: false }, /invalid signature/],
    [{ bundleId: "com.osirispatience.agent-pokepets.dev" }, /bundle id/],
    [{ name: "Agent PokePets Dev" }, /name/],
    [{ version: "0.2.9" }, /version 0.2.9, expected 0.3.0/],
    [{ marker: true }, /dev channel marker/],
  ];
  for (const [opts, re] of cases) {
    const f = fakeApp(fs.mkdtempSync(path.join(tmp(t), "c-")), opts);
    const err = await mac.checkApp(f.app, expect, f.run).catch((e) => e);
    assert.ok(err instanceof InstallError && !err.manual, `${JSON.stringify(opts)}: ${err?.message}`);
    assert.match(err.message, re);
  }
  const f = fakeApp(tmp(t));
  await assert.rejects(mac.checkApp(f.app, { ...expect, requirement: null }, f.run), /no signing requirement/);
});

test("the requirement comes from the running process, and must match the app on disk", async () => {
  const answers = { 4242: RUNNING_DR, "/Applications/Agent PokePets.app": RUNNING_DR, "/Applications/Agent PokePets.app/Contents/Resources/pokepets-helper": HELPER_DR };
  const run = async (_cmd, args) => `designated => ${answers[args.at(-1)]}`;
  assert.deepEqual(await mac.runningRequirements({ pid: 4242, bundle: "/Applications/Agent PokePets.app" }, run), { requirement: RUNNING_DR, helperRequirement: HELPER_DR });
  const swapped = async (_cmd, args) => `designated => ${args.at(-1) === "4242" ? RUNNING_DR : "something else"}`;
  await assert.rejects(mac.runningRequirements({ pid: 4242, bundle: "/Applications/Agent PokePets.app" }, swapped), /changed since it started/);
  const unsigned = async () => "code object is not signed at all";
  await assert.rejects(mac.runningRequirements({ pid: 4242, bundle: "/Applications/Agent PokePets.app" }, unsigned), /isn't signed/);
});

// ---------- the state machine ----------

const S = (status, extra = {}) => ({ status, release: null, ...extra });
const R = { version: "0.3.0" };

test("state machine: idle → checking → available → downloading → ready → applying", () => {
  let s = S("idle");
  s = transition(s, { type: "check" });
  assert.equal(s.status, "checking");
  s = transition(s, { type: "found", release: R, at: 1 });
  assert.equal(s.status, "available");
  s = transition(s, { type: "download" });
  assert.equal(s.status, "downloading");
  s = transition(s, { type: "progress", progress: 0.5 });
  assert.equal(s.progress, 0.5);
  s = transition(s, { type: "downloaded", staged: { app: "/x" } });
  assert.equal(s.status, "ready");
  s = transition(s, { type: "restart-pending", on: true });
  assert.equal(s.restartPending, true);
  s = transition(s, { type: "apply" });
  assert.deepEqual([s.status, s.restartPending], ["applying", false]);
});

test("state machine: errors, quiet failures, refusals and impossible events", () => {
  assert.equal(transition(S("checking"), { type: "up-to-date", at: 5 }).status, "idle");
  const quiet = transition(S("checking"), { type: "check-failed", error: "offline" });
  assert.deepEqual([quiet.status, quiet.checkError], ["idle", "offline"]);
  const refused = transition(S("checking"), { type: "rejected", release: R, error: "by hand" });
  assert.deepEqual([refused.status, refused.manual], ["error", true]);
  assert.equal(transition(S("downloading", { release: R }), { type: "fail", error: "bad sum" }).status, "error");
  assert.equal(transition(S("downloading", { release: R }), { type: "download-paused", error: "offline" }).status, "idle");
  assert.equal(transition(S("applying", { release: R }), { type: "fail", error: "x" }).status, "error");
  assert.equal(transition(S("error", { release: R }), { type: "check" }).status, "checking");
  assert.equal(transition(S("error", { release: R }), { type: "download" }).status, "downloading");
  assert.equal(transition(S("idle"), { type: "restore", release: R, staged: {} }).status, "ready");
  // Not allowed:
  for (const [st, ev] of [
    ["disabled", "check"],
    ["downloading", "check"],
    ["ready", "check"],
    ["applying", "check"],
    ["idle", "download"],
    ["idle", "apply"],
    ["downloading", "apply"],
    ["error", "apply"],
    ["idle", "downloaded"],
    ["idle", "restart-pending"],
    ["ready", "nonsense"],
  ]) {
    assert.equal(transition(S(st, { release: R }), { type: ev }), null, `${st} + ${ev}`);
  }
  assert.equal(transition(S("available"), { type: "download" }), null, "nothing to download");
});

// ---------- the updater, with a fake feed and platform ----------

function harness(t, { releases, files = {}, current = "0.2.0", activity = { sessions: [], quickChatOpen: false }, prepare, verify, version = "0.3.0", beta = false, dir: givenDir } = {}) {
  const dir = givenDir ?? path.join(tmp(t), "updates");
  const zip = Buffer.from("new app");
  const name = `Agent-PokePets-${version}-arm64.zip`;
  files = { [name]: zip, SHA256SUMS: `${sha(zip)}  ${name}\n`, ...files };
  const feed = {
    lists: 0,
    async list() {
      this.lists++;
      if (releases instanceof Error) throw releases;
      return releases ?? [rel("v0.3.0")];
    },
    downloads: [],
    async download(asset, dest, { onProgress } = {}) {
      this.downloads.push(asset.name);
      const data = files[asset.name];
      if (data instanceof Error) throw data;
      fs.writeFileSync(dest, data);
      onProgress?.(data.length, data.length);
    },
  };
  const applied = [];
  const platform = {
    os: "darwin",
    arch: "arm64",
    prepare: prepare ?? (async ({ zip: z, dir: d, release }) => ({ app: path.join(d, "app"), version: release.version, zipWas: fs.existsSync(z) })),
    verify: verify ?? (async () => {}),
    apply: (staged, opts) => applied.push({ staged, ...opts }),
  };
  const act = { ...activity };
  const prefs = { beta };
  const u = new Updater({ current, policy: { enabled: true }, feed, platform, dir, settings: () => prefs, activity: () => act, now: () => 1_000_000_000 });
  const statuses = [];
  u.on("change", (v) => statuses.push(v.status));
  return { u, feed, platform, applied, dir, act, prefs, statuses };
}

test("updater: finds, downloads, verifies the checksum, prepares and waits for the user", async (t) => {
  const h = harness(t);
  const v = await h.u.check();
  assert.equal(v.status, "ready");
  assert.equal(v.version, "0.3.0");
  assert.deepEqual(h.feed.downloads, ["SHA256SUMS", "Agent-PokePets-0.3.0-arm64.zip"]);
  assert.deepEqual([...new Set(h.statuses)], ["checking", "available", "downloading", "ready"]);
  assert.equal(h.applied.length, 0, "never applies by itself");
  // Persisted, so the next launch doesn't download it again.
  const saved = JSON.parse(fs.readFileSync(path.join(h.dir, "state.json"), "utf8"));
  assert.equal(saved.ready.release.version, "0.3.0");
});

test("updater: a checksum mismatch is an error, the download is removed and retried at the next check", async (t) => {
  const h = harness(t, { files: { SHA256SUMS: `${sha("something else")}  Agent-PokePets-0.3.0-arm64.zip\n` } });
  const v = await h.u.check();
  assert.equal(v.status, "error");
  assert.match(v.error, /doesn't match SHA256SUMS/);
  assert.equal(v.manual, false);
  assert.equal(fs.existsSync(path.join(h.dir, "0.3.0")), false);
  await h.u.check();
  assert.equal(h.feed.downloads.filter((n) => n.endsWith(".zip")).length, 2);
});

test("updater: a build signed by someone else is refused once and not downloaded again", async (t) => {
  const h = harness(t, { prepare: async () => Promise.reject(new mac.TrustError("0.3.0 is signed with a different identity. Install this update by hand.")) });
  let v = await h.u.check();
  assert.deepEqual([v.status, v.manual], ["error", true]);
  assert.equal(v.releaseUrl, "https://github.com/Rezova-Resumes/agent-pokepets/releases/tag/v0.3.0");
  v = await h.u.check();
  assert.deepEqual([v.status, v.manual], ["error", true]);
  assert.equal(h.feed.downloads.filter((n) => n.endsWith(".zip")).length, 1);
});

test("updater: offline and rate limits are quiet; nothing newer is up to date", async (t) => {
  const off = harness(t, { releases: new FeedError("Couldn't reach GitHub", { kind: "offline", quiet: true }) });
  let v = await off.u.check();
  assert.deepEqual([v.status, v.checkError, v.manualCheck], ["idle", "Couldn't reach GitHub", false]);
  v = await off.u.check({ manual: true });
  assert.equal(v.manualCheck, true);
  const none = harness(t, { releases: [rel("v0.2.0")] });
  v = await none.u.check();
  assert.deepEqual([v.status, v.checkedAt], ["idle", 1_000_000_000]);
  const paused = harness(t, { files: { "Agent-PokePets-0.3.0-arm64.zip": new FeedError("Couldn't reach GitHub", { quiet: true }) } });
  v = await paused.u.check();
  assert.deepEqual([v.status, v.checkError], ["idle", "Couldn't reach GitHub"]);
});

test("updater: a check while downloading or ready does nothing", async (t) => {
  const h = harness(t);
  await h.u.check();
  const lists = h.feed.lists;
  assert.equal((await h.u.check()).status, "ready");
  assert.equal(h.feed.lists, lists);
});

test("updater: at launch it restores a downloaded build, and cleans up installed and half-done ones", async (t) => {
  const h = harness(t);
  await h.u.check();
  fs.mkdirSync(path.join(h.dir, "0.1.0"), { recursive: true });
  fs.mkdirSync(path.join(h.dir, "applier"), { recursive: true });
  fs.writeFileSync(path.join(h.dir, "x.partial"), "");
  fs.writeFileSync(path.join(h.dir, "last-apply.json"), `\uFEFF${JSON.stringify({ version: "0.3.0", ok: false, error: "The installed app didn't quit" })}`);
  fs.mkdirSync(path.join(h.dir, "0.3.0"), { recursive: true });
  const again = new Updater({ current: "0.2.0", policy: { enabled: true }, feed: h.feed, platform: h.platform, dir: h.dir, settings: () => ({}), activity: () => h.act, timers: { setTimeout: () => null, setInterval: () => null, clearTimeout() {}, clearInterval() {} } });
  await again.start();
  const v = again.view();
  assert.equal(v.status, "ready");
  assert.match(v.lastError, /didn't quit/);
  assert.deepEqual(fs.readdirSync(h.dir).sort(), ["0.3.0", "last-apply.seen.json", "state.json"]);

  // After the update the new version cleans up after itself.
  const after = new Updater({ current: "0.3.0", policy: { enabled: true }, feed: h.feed, platform: h.platform, dir: h.dir, settings: () => ({}), activity: () => h.act, timers: { setTimeout: () => null, setInterval: () => null, clearTimeout() {}, clearInterval() {} } });
  await after.start();
  assert.equal(after.view().status, "idle");
  assert.equal(fs.existsSync(path.join(h.dir, "0.3.0")), false);
});

test("updater: a downloaded build that no longer verifies is dropped at launch", async (t) => {
  const h = harness(t);
  await h.u.check();
  const platform = { ...h.platform, verify: async () => Promise.reject(new Error("invalid signature")) };
  const again = new Updater({ current: "0.2.0", policy: { enabled: true }, feed: h.feed, platform, dir: h.dir, settings: () => ({}), activity: () => h.act, timers: { setTimeout: () => null, setInterval: () => null, clearTimeout() {}, clearInterval() {} } });
  await again.start();
  assert.equal(again.view().status, "idle");
  assert.equal(fs.existsSync(path.join(h.dir, "0.3.0")), false);
});

test("a disabled updater never checks", async (t) => {
  const feed = { list: async () => assert.fail("checked") };
  const u = new Updater({ current: "0.2.0", policy: { enabled: false, reason: "Off in development builds" }, feed, platform: null, dir: tmp(t), settings: () => ({}), activity: () => ({}) });
  await u.start();
  assert.equal((await u.check({ manual: true })).status, "disabled");
  assert.equal(u.view().reason, "Off in development builds");
});

// ---------- never restart while agents are busy or Quick Chat is open ----------

test("restart blockers: working or waiting agents, and Quick Chat", () => {
  assert.deepEqual(restartBlockers({ sessions: [], quickChatOpen: false }), []);
  assert.deepEqual(restartBlockers({ sessions: [{ status: "ready" }, { status: "error" }] }), []);
  assert.deepEqual(restartBlockers({ sessions: [{ status: "working" }] }), ["your agent is idle"]);
  assert.deepEqual(restartBlockers({ sessions: [{ status: "working" }, { status: "waiting" }], quickChatOpen: true }), ["your agents are idle", "Quick Chat closes"]);
  assert.deepEqual(restartBlockers({ sessions: [{ status: "waiting" }] }), ["your agent is idle"]);
  assert.deepEqual(restartBlockers({ quickChatOpen: true }), ["Quick Chat closes"]);
});

test("Restart waits while an agent works or Quick Chat is open, then goes once they're done", async (t) => {
  const h = harness(t, { activity: { sessions: [{ status: "working" }], quickChatOpen: false } });
  await h.u.check();
  assert.equal(await h.u.requestRestart(), false);
  assert.equal(h.u.view().restartPending, true);
  assert.deepEqual(h.u.view().waitingFor, ["your agent is idle"]);
  assert.equal(h.applied.length, 0);
  // The agent now waits for input: still busy.
  h.act.sessions = [{ status: "waiting" }];
  assert.equal(await h.u.poke(), false);
  // Done, but Quick Chat opened.
  h.act.sessions = [{ status: "ready" }];
  h.act.quickChatOpen = true;
  assert.equal(await h.u.poke(), false);
  assert.deepEqual(h.u.view().waitingFor, ["Quick Chat closes"]);
  assert.equal(h.applied.length, 0);
  h.act.quickChatOpen = false;
  assert.equal(await h.u.poke(), true);
  assert.equal(h.u.view().status, "applying");
  assert.deepEqual(h.applied.map((a) => [a.relaunch, a.version]), [[true, "0.3.0"]]);
});

test("Restart goes straight away when nothing is busy; Cancel stops a waiting restart", async (t) => {
  const idle = harness(t);
  await idle.u.check();
  assert.equal(await idle.u.requestRestart(), true);
  assert.equal(idle.applied.length, 1);

  const busy = harness(t, { activity: { sessions: [{ status: "working" }] } });
  await busy.u.check();
  await busy.u.requestRestart();
  busy.u.cancelRestart();
  busy.act.sessions = [];
  assert.equal(await busy.u.poke(), false);
  assert.equal(busy.applied.length, 0);
  assert.equal(busy.u.view().status, "ready");
});

test("nothing restarts without a ready update, and a build that stopped verifying isn't applied", async (t) => {
  const h = harness(t, { releases: [rel("v0.2.0")] });
  await h.u.check();
  assert.equal(await h.u.requestRestart(), false);
  assert.equal(h.applied.length, 0);
  let fail = false;
  const g = harness(t, { verify: async () => fail && Promise.reject(new mac.TrustError("signed differently")) });
  await g.u.check();
  fail = true;
  assert.equal(await g.u.requestRestart(), false);
  assert.deepEqual([g.u.view().status, g.u.view().manual], ["error", true]);
  assert.equal(g.applied.length, 0);
});

test("on Quit a ready update installs without reopening, unless turned off", async (t) => {
  const h = harness(t, { activity: { sessions: [{ status: "working" }] } });
  assert.equal(h.u.onQuit({ installOnQuit: true }), false, "nothing ready");
  await h.u.check();
  assert.equal(h.u.onQuit({ installOnQuit: false }), false);
  assert.equal(h.applied.length, 0);
  assert.equal(h.u.onQuit({ installOnQuit: true }), true, "quitting anyway, so busy agents don't matter");
  assert.deepEqual(h.applied.map((a) => a.relaunch), [false]);
  assert.equal(h.u.onQuit({ installOnQuit: true }), false, "only once");
});

test("a swap that can't start is an error, and the app doesn't quit", async (t) => {
  const h = harness(t);
  await h.u.check();
  h.platform.apply = () => {
    throw new Error("disk full");
  };
  assert.equal(await h.u.requestRestart(), false);
  assert.deepEqual([h.u.view().status, h.u.view().error], ["error", "Couldn't start the update: disk full"]);
});

test("a restart doesn't go ahead if Quick Chat opens or an agent starts while the build is verified", async (t) => {
  let release;
  const h = harness(t, { verify: () => new Promise((r) => (release = r)) });
  await h.u.check();
  release?.();
  const pending = h.u.requestRestart();
  await new Promise((r) => setImmediate(r));
  h.act.quickChatOpen = true; // opened mid-verification
  release();
  assert.equal(await pending, false);
  assert.equal(h.applied.length, 0);
  assert.deepEqual([h.u.view().status, h.u.view().restartPending], ["ready", true], "waits again instead");
  h.act.quickChatOpen = false;
  h.platform.verify = async () => {};
  assert.equal(await h.u.poke(), true);
  assert.equal(h.applied.length, 1);
});

test("Cancel while the build is being verified stops the restart", async (t) => {
  let release;
  const h = harness(t, { activity: { sessions: [{ status: "working" }] } });
  await h.u.check();
  await h.u.requestRestart(); // pending: an agent is working
  h.platform.verify = () => new Promise((r) => (release = r));
  h.act.sessions = [];
  const poked = h.u.poke();
  await new Promise((r) => setImmediate(r));
  h.u.cancelRestart();
  release();
  assert.equal(await poked, false);
  assert.equal(h.applied.length, 0);
  assert.equal(h.u.view().status, "ready");
  assert.equal(await h.u.poke(), false, "and a later poke doesn't revive it");
});

test("turning Beta updates off drops a downloaded beta: now, at launch, and before either install path", async (t) => {
  const beta = () => harness(t, { releases: [rel("v0.3.0-beta.1", { prerelease: true })], version: "0.3.0-beta.1", beta: true });
  // Now: the settings change drops it and looks again.
  const h = beta();
  await h.u.check();
  assert.deepEqual([h.u.view().status, h.u.view().version], ["ready", "0.3.0-beta.1"]);
  h.prefs.beta = false;
  await h.u.settingsChanged();
  assert.equal(h.u.view().status, "idle");
  assert.equal(fs.existsSync(path.join(h.dir, "0.3.0-beta.1")), false, "the download is deleted");
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, "state.json"), "utf8")).ready, null);
  // Before installing, even if nothing told the updater the setting changed.
  const q = beta();
  await q.u.check();
  q.prefs.beta = false;
  assert.equal(q.u.onQuit({ installOnQuit: true }), false);
  assert.equal(await q.u.requestRestart(), false);
  assert.equal(q.applied.length, 0);
  // At launch.
  const r = beta();
  await r.u.check();
  const relaunched = harness(t, { dir: r.dir, beta: false });
  await relaunched.u.start({ firstCheckMs: 1e9 });
  t.after(() => relaunched.u.stop());
  assert.equal(relaunched.u.view().status, "idle");
});

test("no swap starts while another installer holds the app's install lock", async (t) => {
  const h = harness(t);
  await h.u.check();
  h.platform.busy = () => true;
  assert.equal(h.u.onQuit({ installOnQuit: true }), false, "npm run install-app is quitting the app: leave it alone");
  assert.equal(h.u.view().status, "ready");
  assert.equal(await h.u.requestRestart(), false);
  assert.match(h.u.view().error, /Another install is running/);
  assert.equal(h.applied.length, 0);
});

// ---------- feeds ----------

test("GitHub feed: no credentials, a generic User-Agent, quiet rate limits and offline", async () => {
  const seen = [];
  const fetch = async (url, opts) => {
    seen.push({ url, opts });
    return new Response(JSON.stringify([rel("v0.3.0")]), { status: 200 });
  };
  const list = await githubFeed({ fetch }).list();
  assert.equal(list[0].tag_name, "v0.3.0");
  assert.equal(seen[0].url, "https://api.github.com/repos/Rezova-Resumes/agent-pokepets/releases?per_page=30");
  assert.deepEqual(Object.keys(seen[0].opts.headers).sort(), ["Accept", "User-Agent", "X-GitHub-Api-Version"]);
  assert.equal(seen[0].opts.headers["User-Agent"], USER_AGENT);
  assert.equal(USER_AGENT, "agent-pokepets-updater");

  const limited = githubFeed({ fetch: async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }) });
  await assert.rejects(limited.list(), (e) => e.kind === "rate-limited" && e.quiet);
  const offline = githubFeed({ fetch: async () => Promise.reject(new TypeError("fetch failed")) });
  await assert.rejects(offline.list(), (e) => e.kind === "offline" && e.quiet);
  const broken = githubFeed({ fetch: async () => new Response("nope", { status: 404 }) });
  await assert.rejects(broken.list(), (e) => !e.quiet && /404/.test(e.message));
});

test("GitHub feed downloads: redirects only to GitHub over https, and never more than the release lists", async (t) => {
  const d = tmp(t);
  const dest = path.join(d, "a.zip");
  const asset = { name: "a.zip", size: 5, url: "https://github.com/Rezova-Resumes/agent-pokepets/releases/download/v1/a.zip" };
  const hops = (map) => async (url) => {
    const r = map[url];
    if (!r) throw new Error(`unexpected ${url}`);
    return typeof r === "string" ? new Response(null, { status: 302, headers: { location: r } }) : r();
  };
  let progress = 0;
  await githubFeed({ fetch: hops({ [asset.url]: "https://objects.githubusercontent.com/a", "https://objects.githubusercontent.com/a": () => new Response("hello") }) }).download(asset, dest, { onProgress: (b) => (progress = b) });
  assert.equal(fs.readFileSync(dest, "utf8"), "hello");
  assert.equal(progress, 5);
  await assert.rejects(githubFeed({ fetch: hops({ [asset.url]: "https://evil.example/a" }) }).download(asset, dest), /Refusing to download from evil\.example/);
  await assert.rejects(githubFeed({ fetch: hops({ [asset.url]: "http://objects.githubusercontent.com/a" }) }).download(asset, dest), /Refusing/);
  await assert.rejects(githubFeed({ fetch: hops({ [asset.url]: () => new Response("hello, more than five") }) }).download(asset, dest), /larger than the release says/);
  await assert.rejects(githubFeed({ fetch: hops({ [asset.url]: () => new Response("hel") }) }).download(asset, dest), /incomplete/);
});

test("the test feed reads a release folder", async (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, "v0.3.0"));
  fs.writeFileSync(path.join(d, "v0.3.0", "SHA256SUMS"), "sums");
  fs.writeFileSync(path.join(d, "releases.json"), JSON.stringify([{ tag_name: "v0.3.0", assets: [{ name: "SHA256SUMS", size: 4 }] }]));
  const feed = folderFeed(d);
  const [r] = await feed.list();
  const out = path.join(d, "out");
  await feed.download({ ...r.assets[0], url: r.assets[0].browser_download_url }, out);
  assert.equal(fs.readFileSync(out, "utf8"), "sums");
  await assert.rejects(folderFeed(path.join(d, "missing")).list(), (e) => e.quiet);
});

// ---------- Windows packages ----------

test("Windows: the swap installs from the kept zip, rechecked against its hash, never the unpacked files", async (t) => {
  const d = tmp(t);
  const root = path.join(d, "app", "Agent PokePets-win32-x64");
  fs.mkdirSync(path.join(root, "resources", "app.asar"), { recursive: true });
  fs.writeFileSync(path.join(root, "Agent PokePets.exe"), "MZ");
  fs.writeFileSync(path.join(root, "resources", "app.asar", "package.json"), JSON.stringify({ version: "0.3.0" }));
  const zip = path.join(d, "Agent-PokePets-0.3.0-win32-x64.zip");
  fs.writeFileSync(zip, "zip bytes");
  const env = { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
  const plat = winPlatform({ pid: 1, execPath: "C:\\x\\Agent PokePets.exe", updatesDir: d, appRoot: d, powershell: "powershell.exe", env });
  const staged = { app: root, version: "0.3.0", zip, sha256: sha(Buffer.from("zip bytes")) };
  await plat.verify(staged);
  fs.writeFileSync(zip, "tampered");
  await assert.rejects(plat.verify(staged), /changed since it was checked/);
  await assert.rejects(plat.verify({ ...staged, sha256: undefined }), /no checksum/);
  fs.rmSync(zip);
  await assert.rejects(plat.verify(staged), /is gone/);
  assert.throws(() => winPlatform({ pid: 1, execPath: path.win32.join(env.LOCALAPPDATA, "Programs", "Agent PokePets", "Agent PokePets.exe"), updatesDir: d, appRoot: d, powershell: "powershell.exe", env }).apply({ app: root, version: "0.3.0" }, { relaunch: false, version: "0.3.0" }), /no checksum/);
});

test("Windows: the download must be a release package of the expected version", (t) => {
  const d = tmp(t);
  const root = path.join(d, "Agent PokePets-win32-x64");
  fs.mkdirSync(path.join(root, "resources", "app.asar"), { recursive: true });
  fs.writeFileSync(path.join(root, "Agent PokePets.exe"), "MZ");
  fs.writeFileSync(path.join(root, "resources", "app.asar", "package.json"), JSON.stringify({ version: "0.3.0" }));
  // Electron reads inside app.asar like a folder; a folder stands in for it here.
  assert.equal(packageRoot(d), root);
  checkPackage(root, "0.3.0");
  assert.throws(() => checkPackage(root, "0.3.1"), /is version 0\.3\.0, expected 0\.3\.1/);
  fs.writeFileSync(path.join(root, "resources", "pokepets-channel.json"), "{}");
  assert.throws(() => checkPackage(root, "0.3.0"), /development build/);
  fs.rmSync(path.join(root, "resources"), { recursive: true });
  assert.throws(() => checkPackage(root, "0.3.0"), /missing resources\/app\.asar/);
  fs.writeFileSync(path.join(root, "Agent PokePets.exe"), "");
  assert.throws(() => checkPackage(root, "0.3.0"), /missing Agent PokePets\.exe/);
  const empty = path.join(d, "empty");
  fs.mkdirSync(path.join(empty, "a"), { recursive: true });
  fs.mkdirSync(path.join(empty, "b"));
  assert.throws(() => packageRoot(empty), /doesn't contain/);
});

// ---------- backups leave the updater's downloads out ----------

test("data backups skip the updates folder", { skip: process.platform !== "darwin" }, async (t) => {
  const d = tmp(t);
  const data = path.join(d, "data");
  const hook = path.join(d, "hook");
  fs.mkdirSync(path.join(data, "updates", "0.3.0"), { recursive: true });
  fs.writeFileSync(path.join(data, "updates", "0.3.0", "big.zip"), "zip");
  fs.writeFileSync(path.join(data, "game.json"), JSON.stringify({ pets: [{ xp: 10 }], equippedUid: "a", lifetimeTokens: 5 }));
  fs.mkdirSync(hook);
  fs.writeFileSync(path.join(hook, "wake.paused-by-install"), "");
  const summary = await mac.backupData(path.join(d, "backup"), { dataDir: data, hookDir: hook, home: d, exclude: ["updates"] });
  assert.equal(fs.existsSync(path.join(d, "backup", "app-data", "updates")), false);
  assert.equal(fs.existsSync(path.join(d, "backup", "app-data", "game.json")), true);
  assert.equal(fs.existsSync(path.join(d, "backup", "hook-dir", "wake")), true, "the paused wake flag is kept under its real name");
  assert.equal(summary.game.pets, 1);
});
