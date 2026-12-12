"use strict";
// Pure rules for in-app updates, kept apart from Electron so they're unit-tested:
// which builds check for updates, which release to take, and when the app may restart.

const path = require("node:path");
const semver = require("./semver");

const REPO = "Rezova-Resumes/agent-pokepets";
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
const RELEASE_PAGE_PREFIX = `https://github.com/${REPO}/releases/`;
const SUMS = "SHA256SUMS";
// Downloads follow GitHub's redirects to its asset storage, over https only, to these hosts.
const DOWNLOAD_HOSTS = [/^github\.com$/, /^api\.github\.com$/, /^([a-z0-9-]+\.)*githubusercontent\.com$/];

/**
 * Whether this copy of the app checks for updates, and where from.
 *   kind      the profile kind from profile.js: "prod" | "dev" | "devapp" | "custom"
 *   packaged  app.isPackaged
 *   debug     POKEPETS_DEBUG=1
 *   env       process.env; POKEPETS_UPDATE_FEED=<folder> points a test profile at a fake release
 * Returns { enabled, reason?, feed: "github" | { dir }, test }.
 *
 * Only the installed app checks GitHub. npm start, the dev app and POKEPETS_DATA_DIR profiles
 * never check or install, except a packaged build in a throwaway POKEPETS_DATA_DIR profile with
 * POKEPETS_DEBUG=1 and POKEPETS_UPDATE_FEED set: that one reads the fake feed, so the whole
 * download → verify → install path can be tested on a copy of the app. The installed profile
 * ignores the variable.
 */
function updatePolicy({ kind, packaged, debug = false, env = {}, platform = process.platform }) {
  if (platform === "linux" && packaged && kind === "prod") {
    return { enabled: false, reason: "Linux updates are manual. Download the latest Linux archive for your processor and extract it into a new folder." };
  }
  if (platform !== "darwin" && platform !== "win32") return { enabled: false, reason: "Updates aren't available on this system" };
  const feedDir = env.POKEPETS_UPDATE_FEED;
  if (kind === "custom" && packaged && debug && feedDir) return { enabled: true, feed: { dir: path.resolve(feedDir) }, test: true };
  if (!packaged || kind === "dev" || kind === "devapp") return { enabled: false, reason: "Off in development builds" };
  if (kind !== "prod") return { enabled: false, reason: "Off in test profiles" };
  return { enabled: true, feed: "github", test: false };
}

/** The release file for this system, or null when releases don't include one. */
function assetName(version, { platform = process.platform, arch = process.arch } = {}) {
  if (platform === "darwin") return arch === "arm64" ? `Agent-PokePets-${version}-arm64.zip` : null;
  if (platform === "win32") return arch === "x64" || arch === "arm64" ? `Agent-PokePets-${version}-win32-${arch}.zip` : null;
  return null;
}

/**
 * The newest published release newer than `current` that has this system's file and a
 * SHA256SUMS, or null. Drafts never count; prereleases only with `beta`. Tags that aren't
 * MAJOR.MINOR.PATCH[-beta.N] are skipped.
 *   releases  GitHub's list-releases JSON (or the test feed's)
 * Returns { version, tag, prerelease, url, asset, sums }.
 */
function pickRelease(releases, { current, beta = false, platform, arch }) {
  if (!Array.isArray(releases) || !semver.parse(current)) return null;
  let best = null;
  for (const r of releases) {
    if (!r || r.draft || (r.prerelease && !beta)) continue;
    const v = semver.parse(r.tag_name);
    if (!v) continue;
    // A prerelease must be a beta version and a release must not be one, so a mislabeled
    // release can't slip a beta into the stable channel.
    if (Boolean(r.prerelease) !== (v.beta !== null)) continue;
    const version = semver.format(v);
    if (semver.compare(version, current) <= 0) continue;
    if (best && semver.compare(version, best.version) <= 0) continue;
    const name = assetName(version, { platform, arch });
    const assets = Array.isArray(r.assets) ? r.assets : [];
    const asset = name && assets.find((a) => a?.name === name);
    const sums = assets.find((a) => a?.name === SUMS);
    if (!asset || !sums) continue;
    best = { version, tag: r.tag_name, prerelease: Boolean(r.prerelease), url: releasePage(r.html_url, r.tag_name), asset: pickAsset(asset), sums: pickAsset(sums) };
  }
  return best;
}

const pickAsset = (a) => ({ name: a.name, size: Number(a.size) || 0, url: a.browser_download_url ?? null });

/** The release's page on GitHub; only ever this repository's. */
function releasePage(url, tag) {
  return typeof url === "string" && url.startsWith(RELEASE_PAGE_PREFIX) ? url : `${RELEASE_PAGE_PREFIX}tag/${encodeURIComponent(String(tag))}`;
}

/** Whether a download (or a redirect it follows) may go to `url`. */
function allowedDownloadUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.username && !u.password && DOWNLOAD_HOSTS.some((re) => re.test(u.hostname));
}

/**
 * What stops the app restarting by itself right now: agent cards working or waiting, or Quick
 * Chat open. Returns [] when it may restart, else short phrases for "Restarts when …".
 */
function restartBlockers({ sessions = [], quickChatOpen = false }) {
  const busy = sessions.filter((s) => s && (s.status === "working" || s.status === "waiting")).length;
  const out = [];
  if (busy) out.push(busy === 1 ? "your agent is idle" : "your agents are idle");
  if (quickChatOpen) out.push("Quick Chat closes");
  return out;
}

module.exports = { REPO, RELEASES_URL, RELEASE_PAGE_PREFIX, SUMS, updatePolicy, assetName, pickRelease, releasePage, allowedDownloadUrl, restartBlockers };
