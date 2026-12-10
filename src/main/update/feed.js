"use strict";
// Where releases come from: GitHub's public Releases API, or (tests only, see policy.js) a
// folder laid out like a release.
//
// GitHub requests carry no credentials, no cookies and nothing about the user: a fixed generic
// User-Agent and the Accept header only. Downloads follow redirects one at a time, each over
// https to GitHub's own hosts, and stop at the size the release lists.

const fs = require("node:fs");
const path = require("node:path");
const { RELEASES_URL, allowedDownloadUrl } = require("./policy");

const USER_AGENT = "agent-pokepets-updater";
const LIST_TIMEOUT_MS = 20_000;
const STALL_MS = 60_000;
const MAX_REDIRECTS = 5;
const MAX_BYTES = 1024 * 1024 * 1024;

/** A failed check or download. `quiet` ones (offline, rate limited) aren't shown unless asked for. */
class FeedError extends Error {
  constructor(message, { kind = "http", quiet = false } = {}) {
    super(message);
    this.kind = kind;
    this.quiet = quiet;
  }
}

function networkError(err) {
  if (err instanceof FeedError) return err;
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return new FeedError("GitHub didn't answer in time", { kind: "offline", quiet: true });
  return new FeedError("Couldn't reach GitHub", { kind: "offline", quiet: true });
}

function githubFeed({ fetch = globalThis.fetch, url = RELEASES_URL } = {}) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": USER_AGENT };

  async function list() {
    let res;
    try {
      res = await fetch(url, { headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    } catch (err) {
      throw networkError(err);
    }
    if ((res.status === 403 || res.status === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || res.status === 429)) {
      throw new FeedError("GitHub's rate limit was reached; checking again later", { kind: "rate-limited", quiet: true });
    }
    if (!res.ok) throw new FeedError(`GitHub answered ${res.status}`, { kind: "http", quiet: res.status >= 500 });
    try {
      return await res.json();
    } catch {
      throw new FeedError("GitHub sent an unreadable answer", { kind: "http" });
    }
  }

  /** Follows redirects by hand so every hop is checked. Resolves with the final response. */
  async function get(start, signal) {
    let next = start;
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (!allowedDownloadUrl(next)) throw new FeedError(`Refusing to download from ${new URL(next).host || "an unknown address"}`);
      let res;
      try {
        res = await fetch(next, { headers: { Accept: "application/octet-stream", "User-Agent": USER_AGENT }, redirect: "manual", credentials: "omit", signal });
      } catch (err) {
        throw networkError(err);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        next = new URL(res.headers.get("location"), next).href;
        await res.body?.cancel().catch(() => {});
        continue;
      }
      if (!res.ok) throw new FeedError(`Download failed (${res.status})`, { quiet: res.status >= 500 });
      return res;
    }
    throw new FeedError("Too many redirects");
  }

  /** Downloads `asset` to `dest`, calling onProgress(bytes, total). */
  async function download(asset, dest, { onProgress = () => {}, signal: outer } = {}) {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    outer?.addEventListener("abort", abort, { once: true });
    let stall = setTimeout(abort, STALL_MS);
    const limit = Math.min(MAX_BYTES, asset.size > 0 ? asset.size : MAX_BYTES);
    let fh;
    try {
      const res = await get(asset.url, ctl.signal);
      fh = await fs.promises.open(dest, "w", 0o600);
      let bytes = 0;
      for await (const chunk of res.body) {
        clearTimeout(stall);
        stall = setTimeout(abort, STALL_MS);
        bytes += chunk.length;
        if (bytes > limit) throw new FeedError(`${asset.name} is larger than the release says`);
        await fh.write(chunk);
        onProgress(bytes, asset.size);
      }
      if (asset.size > 0 && bytes !== asset.size) throw new FeedError(`${asset.name} is incomplete (${bytes} of ${asset.size} bytes)`, { quiet: true });
    } catch (err) {
      throw err instanceof FeedError ? err : networkError(err);
    } finally {
      clearTimeout(stall);
      outer?.removeEventListener("abort", abort);
      await fh?.close();
    }
  }

  return { kind: "github", list, download };
}

/**
 * A fake release feed for tests: <dir>/releases.json in GitHub's shape, and each release's files
 * in <dir>/<tag>/. Assets need no download URL.
 */
function folderFeed(dir) {
  const fileFor = (asset) => {
    const tag = asset.tag;
    const file = path.join(dir, String(tag), path.basename(String(asset.name)));
    if (path.relative(dir, file).startsWith("..")) throw new FeedError("bad asset path");
    return file;
  };
  async function list() {
    let raw;
    try {
      raw = await fs.promises.readFile(path.join(dir, "releases.json"), "utf8");
    } catch {
      throw new FeedError("The test feed has no releases.json", { kind: "offline", quiet: true });
    }
    // Tag each asset so download() can find its folder.
    return JSON.parse(raw).map((r) => ({ ...r, assets: (r.assets ?? []).map((a) => ({ ...a, browser_download_url: `feed:${r.tag_name}/${a.name}` })) }));
  }
  async function download(asset, dest, { onProgress = () => {} } = {}) {
    const m = /^feed:([^/]+)\/(.+)$/.exec(String(asset.url));
    if (!m) throw new FeedError("bad test asset");
    const src = fileFor({ tag: m[1], name: m[2] });
    const total = fs.statSync(src).size;
    let bytes = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest, { mode: 0o600 });
      fs.createReadStream(src)
        .on("data", (d) => onProgress((bytes += d.length), total))
        .on("error", reject)
        .pipe(out)
        .on("error", reject)
        .on("finish", resolve);
    });
  }
  return { kind: "folder", dir, list, download };
}

module.exports = { FeedError, USER_AGENT, githubFeed, folderFeed };
