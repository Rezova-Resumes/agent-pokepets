"use strict";
// In-app updates: check GitHub at launch and every 6 hours, download the new build in the
// background into the profile's data folder, verify it, then wait for the user to choose
// "Restart to update" (or quit). The swap itself runs after the app has quit, in a detached
// process (applier.js on macOS, apply-win.ps1 on Windows), through the same staged install as
// scripts/install-app.mjs.
//
// States (transition() below is the whole state machine):
//
//   idle ──check──▶ checking ──found──▶ available ──download──▶ downloading ──downloaded──▶ ready
//    ▲                 │  └─rejected─▶ error (a build we already refused: install it by hand)
//    └──up-to-date / check-failed      downloading ──fail──▶ error ──check──▶ checking
//   ready ──apply──▶ applying ──fail──▶ error              (applying ends when the app quits)
//
// The platform (macOS or Windows) unpacks and verifies builds and starts the swap; the feed lists
// and downloads releases. Both are passed in, so this file is tested without Electron or GitHub.

const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const semver = require("./semver");
const { SUMS, pickRelease, restartBlockers } = require("./policy");
const { checkSum } = require("./mac-install");

const HOUR = 60 * 60 * 1000;
const CHECK_EVERY_MS = 6 * HOUR;
const TICK_MS = 30 * 60 * 1000; // how often to see whether a check is due (survives sleep)
const FIRST_CHECK_MS = 30_000; // after launch, once the app has settled

const STATUSES = ["disabled", "idle", "checking", "available", "downloading", "ready", "applying", "error"];

/**
 * The state machine. Returns the next state, or null when `event` doesn't apply in `s.status`
 * (callers ignore those). Pure.
 */
function transition(s, e) {
  const at = (status, extra = {}) => ({ ...s, status, ...extra });
  switch (e.type) {
    case "check":
      if (["idle", "available", "error"].includes(s.status)) return at("checking", { manualCheck: Boolean(e.manual), checkError: null });
      return null;
    case "up-to-date":
      return s.status === "checking" ? at("idle", { checkedAt: e.at, release: null, error: null, manual: false }) : null;
    case "check-failed":
      return s.status === "checking" ? at("idle", { checkError: e.error, checkedAt: s.checkedAt, error: null, manual: false }) : null;
    case "found":
      return s.status === "checking" ? at("available", { checkedAt: e.at, release: e.release, error: null, manual: false }) : null;
    case "rejected":
      return s.status === "checking" ? at("error", { checkedAt: e.at, release: e.release, error: e.error, manual: true }) : null;
    case "download":
      return ["available", "error"].includes(s.status) && s.release ? at("downloading", { progress: 0, error: null, manual: false }) : null;
    case "progress":
      return s.status === "downloading" ? at("downloading", { progress: e.progress }) : null;
    case "downloaded":
      return s.status === "downloading" ? at("ready", { staged: e.staged, progress: 1 }) : null;
    case "restore":
      return ["idle", "checking"].includes(s.status) ? at("ready", { release: e.release, staged: e.staged, lastError: e.lastError ?? null, progress: 1 }) : null;
    case "download-paused":
      // A network hiccup mid-download: quietly back to idle, the next check tries again.
      return s.status === "downloading" ? at("idle", { checkError: e.error, progress: 0 }) : null;
    case "fail":
      return ["checking", "downloading", "applying", "ready"].includes(s.status) ? at("error", { error: e.error, manual: Boolean(e.manual), restartPending: false }) : null;
    case "restart-pending":
      return s.status === "ready" ? at("ready", { restartPending: Boolean(e.on) }) : null;
    case "apply":
      return s.status === "ready" ? at("applying", { restartPending: false }) : null;
    case "drop":
      // The downloaded release no longer fits the settings (Beta updates turned off).
      return ["available", "downloading", "ready", "error"].includes(s.status) ? at("idle", { release: null, staged: null, progress: 0, error: null, manual: false, restartPending: false, lastError: null }) : null;
    default:
      return null;
  }
}

class Updater extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.current        this app's version
   * @param {{enabled: boolean, reason?: string}} o.policy  from policy.updatePolicy()
   * @param {object} o.feed           feed.js githubFeed() or folderFeed()
   * @param {object} o.platform       assetName(version), prepare({zip, dir, release}) → staged,
   *                                  verify(staged), apply(staged, {relaunch}) (synchronous: spawns the swap)
   * @param {string} o.dir            <data folder>/updates
   * @param {() => {beta: boolean}} o.settings
   * @param {() => {sessions: object[], quickChatOpen: boolean}} o.activity  for the restart rule
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ current, policy, feed, platform, dir, settings, activity, log = () => {}, now = Date.now, timers = globalThis }) {
    super();
    Object.assign(this, { current, policy, feed, platform, dir, settings, activity, log, now, timers });
    this.state = { status: policy.enabled ? "idle" : "disabled", release: null, staged: null, progress: 0, error: null, manual: false, checkedAt: null, checkError: null, manualCheck: false, restartPending: false, lastError: null };
    this.saved = { lastCheckAt: null, rejected: {}, ready: null };
    this.timer = null;
    this.firstTimer = null;
    this.restartToken = null; // set by a restart request, cleared by Cancel; a stale one never swaps
  }

  /** Whether `release` is allowed by the current settings: betas only with Beta updates on. */
  eligible(release) {
    return Boolean(release) && (!release.prerelease || Boolean(this.settings().beta));
  }

  /** Forgets a downloaded or found release the settings no longer allow. Returns true if it did. */
  dropIneligible() {
    const release = this.state.release ?? this.saved.ready?.release;
    if (!release || this.eligible(release)) return false;
    this.log(`dropping ${release.version}: beta updates are off`);
    this.restartToken = null;
    if (this.saved.ready) {
      this.saved.ready = null;
      this.save();
    }
    fs.rmSync(this.file(String(release.version)), { recursive: true, force: true });
    this.dispatch({ type: "drop" });
    return true;
  }

  /** Call when update settings change: drop what's no longer allowed, then look again. */
  settingsChanged() {
    this.dropIneligible();
    return this.check().catch(() => {});
  }

  dispatch(event) {
    const next = transition(this.state, event);
    if (!next) return false;
    this.state = next;
    this.emit("change", this.view());
    return true;
  }

  view() {
    const s = this.state;
    const waitingFor = s.restartPending ? restartBlockers(this.activity()) : [];
    return {
      enabled: this.policy.enabled,
      reason: this.policy.reason ?? null,
      current: this.current,
      status: s.status,
      version: s.release?.version ?? null,
      prerelease: Boolean(s.release?.prerelease),
      releaseUrl: s.release?.url ?? null,
      progress: s.progress,
      error: s.error,
      manual: s.manual,
      lastError: s.lastError,
      checkedAt: s.checkedAt,
      checkError: s.checkError,
      manualCheck: s.manualCheck,
      restartPending: s.restartPending,
      waitingFor,
      test: Boolean(this.policy.test),
    };
  }

  // ---------- persistence ----------

  file(name) {
    return path.join(this.dir, name);
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file("state.json"), "utf8"));
      this.saved = { lastCheckAt: Number(d.lastCheckAt) || null, rejected: d.rejected && typeof d.rejected === "object" ? d.rejected : {}, ready: d.ready ?? null };
    } catch {}
    this.state.checkedAt = this.saved.lastCheckAt;
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.file("state.json.tmp"), JSON.stringify(this.saved, null, 2), { mode: 0o600 });
      fs.renameSync(this.file("state.json.tmp"), this.file("state.json"));
    } catch (err) {
      this.log(`couldn't save update state: ${err.message}`);
    }
  }

  // ---------- lifecycle ----------

  /** Cleans up after earlier updates, restores a downloaded build, and schedules checks. */
  async start({ firstCheckMs = FIRST_CHECK_MS } = {}) {
    if (!this.policy.enabled) return;
    this.load();
    const lastApply = this.readLastApply();
    this.cleanup();
    await this.restore(lastApply);
    this.firstTimer = this.timers.setTimeout(() => this.checkIfDue(), firstCheckMs);
    this.firstTimer?.unref?.();
    this.timer = this.timers.setInterval(() => this.checkIfDue(), TICK_MS);
    this.timer?.unref?.();
  }

  stop() {
    this.timers.clearTimeout(this.firstTimer);
    this.timers.clearInterval(this.timer);
  }

  /** The result the swap left behind, read once. */
  readLastApply() {
    const f = this.file("last-apply.json");
    try {
      const r = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
      fs.renameSync(f, this.file("last-apply.seen.json"));
      this.log(`last update: ${r.ok ? `installed ${r.version}` : `failed: ${r.error}`}`);
      return r;
    } catch {
      return null;
    }
  }

  /** Removes downloads that are installed, superseded or half-done, and the last swap's scripts. */
  cleanup() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    const readyVersion = this.saved.ready?.release?.version;
    const keep = semver.parse(readyVersion) && semver.compare(readyVersion, this.current) > 0 ? readyVersion : null;
    if (!keep && this.saved.ready) {
      this.saved.ready = null;
      this.save();
    }
    for (const name of entries) {
      const isVersion = Boolean(semver.parse(name));
      if ((isVersion && name !== keep) || name === "applier" || name.endsWith(".partial")) {
        fs.rmSync(this.file(name), { recursive: true, force: true });
      }
    }
    // Refusals of versions we've since passed don't matter any more.
    for (const v of Object.keys(this.saved.rejected)) if (!semver.parse(v) || semver.compare(v, this.current) <= 0) delete this.saved.rejected[v];
  }

  /** Brings back a build downloaded before the last quit, if it still checks out. */
  async restore(lastApply) {
    const r = this.saved.ready;
    if (!r) return;
    if (!this.eligible(r.release)) {
      this.log(`dropping the downloaded ${r.release?.version}: beta updates are off`);
      this.saved.ready = null;
      this.save();
      fs.rmSync(this.file(String(r.release?.version)), { recursive: true, force: true });
      return;
    }
    try {
      await this.platform.verify(r.staged);
      const failed = lastApply && !lastApply.ok && lastApply.version === r.release.version ? `The last try didn't finish: ${lastApply.error}` : null;
      this.dispatch({ type: "restore", release: r.release, staged: r.staged, lastError: failed });
    } catch (err) {
      this.log(`dropping the downloaded ${r.release?.version}: ${err.message}`);
      this.saved.ready = null;
      this.save();
      fs.rmSync(this.file(String(r.release?.version)), { recursive: true, force: true });
    }
  }

  checkIfDue() {
    if (this.now() - (this.saved.lastCheckAt ?? 0) >= CHECK_EVERY_MS) this.check().catch(() => {});
  }

  // ---------- check and download ----------

  /** Looks for a newer release and downloads it. `manual` shows errors that are otherwise quiet. */
  async check({ manual = false } = {}) {
    if (!this.dispatch({ type: "check", manual })) return this.view();
    let release;
    try {
      const list = await this.feed.list();
      release = pickRelease(list, { current: this.current, beta: Boolean(this.settings().beta), platform: this.platform.os, arch: this.platform.arch });
    } catch (err) {
      this.log(`check failed: ${err.message}`);
      this.dispatch({ type: "check-failed", error: err.message });
      return this.view();
    }
    const at = this.now();
    this.saved.lastCheckAt = at;
    this.save();
    if (!release) {
      this.dispatch({ type: "up-to-date", at });
      return this.view();
    }
    const refused = this.saved.rejected[release.version];
    if (refused) {
      this.dispatch({ type: "rejected", at, release, error: refused });
      return this.view();
    }
    this.dispatch({ type: "found", at, release });
    await this.download();
    return this.view();
  }

  async download() {
    const release = this.state.release;
    if (!this.dispatch({ type: "download" })) return;
    const dir = this.file(release.version);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const sumsFile = path.join(dir, SUMS);
      await this.feed.download(release.sums, sumsFile, {});
      const zip = path.join(dir, release.asset.name);
      let lastPct = -1;
      await this.feed.download(release.asset, `${zip}.partial`, {
        onProgress: (bytes, total) => {
          const pct = total > 0 ? Math.floor((bytes / total) * 100) : 0;
          if (pct !== lastPct) {
            lastPct = pct;
            this.dispatch({ type: "progress", progress: pct / 100 });
          }
        },
      });
      fs.renameSync(`${zip}.partial`, zip);
      if (!this.eligible(release)) {
        fs.rmSync(dir, { recursive: true, force: true });
        this.dispatch({ type: "drop" });
        return;
      }
      await checkSum(zip, release.asset.name, fs.readFileSync(sumsFile, "utf8"));
      const staged = await this.platform.prepare({ zip, dir, release });
      this.saved.ready = { release, staged };
      this.save();
      this.dispatch({ type: "downloaded", staged });
      this.log(`${release.version} downloaded and verified`);
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.log(`download of ${release.version} failed: ${err.message}${err.detail ? ` (${err.detail})` : ""}`);
      if (err.quiet) return void this.dispatch({ type: "download-paused", error: err.message });
      if (err.manual) {
        this.saved.rejected[release.version] = err.message;
        this.save();
      }
      this.dispatch({ type: "fail", error: err.message, manual: Boolean(err.manual) });
    }
  }

  // ---------- restart ----------

  /**
   * The user chose "Restart to update". Restarts now, or once no agent is working or waiting
   * and Quick Chat is closed. Resolves true when the app should quit now.
   */
  async requestRestart() {
    if (this.state.status !== "ready") return false;
    const token = (this.restartToken = {});
    if (restartBlockers(this.activity()).length) {
      this.dispatch({ type: "restart-pending", on: true });
      return false;
    }
    return this.apply({ relaunch: true, token });
  }

  cancelRestart() {
    this.restartToken = null;
    this.dispatch({ type: "restart-pending", on: false });
  }

  /** Call when agents or Quick Chat change. Resolves true when a pending restart should quit now. */
  async poke() {
    if (this.state.status !== "ready" || !this.state.restartPending || !this.restartToken) return false;
    if (restartBlockers(this.activity()).length) {
      this.emit("change", this.view()); // "Restarts when …" may have changed
      return false;
    }
    return this.apply({ relaunch: true, token: this.restartToken });
  }

  /**
   * Verifies the downloaded build again and starts the swap. Resolves true if the app should quit.
   * Verifying takes a moment, so afterwards it checks again that the restart is still wanted
   * (not canceled, `token` still current) and nothing became busy meanwhile.
   */
  async apply({ relaunch, token = null }) {
    if (this.dropIneligible()) return false;
    if (this.verifying) return false;
    const staged = this.state.staged;
    this.verifying = true;
    try {
      await this.platform.verify(staged);
    } catch (err) {
      this.saved.ready = null;
      if (err.manual) this.saved.rejected[this.state.release.version] = err.message;
      this.save();
      this.dispatch({ type: "fail", error: err.message, manual: Boolean(err.manual) });
      return false;
    } finally {
      this.verifying = false;
    }
    if (this.state.status !== "ready" || this.state.staged !== staged) return false;
    if (relaunch && (!token || token !== this.restartToken)) return false; // canceled while verifying
    if (relaunch && restartBlockers(this.activity()).length) {
      this.dispatch({ type: "restart-pending", on: true }); // became busy while verifying: wait again
      return false;
    }
    return this.startSwap({ relaunch });
  }

  /** Starts the detached swap. Synchronous, so it also works while the app is quitting. */
  startSwap({ relaunch }) {
    if (this.state.status !== "ready" || !this.eligible(this.state.release)) return false;
    if (this.platform.busy?.()) {
      // npm run install-app (or another swap) is installing over this app right now.
      this.log("another install is running; not starting the update");
      if (relaunch) this.dispatch({ type: "fail", error: "Another install is running. Try again when it's done." });
      return false;
    }
    if (!this.dispatch({ type: "apply" })) return false;
    this.restartToken = null;
    try {
      this.platform.apply(this.state.staged, { relaunch, version: this.state.release.version });
      this.log(`installing ${this.state.release.version} after quitting${relaunch ? ", then reopening" : ""}`);
      return true;
    } catch (err) {
      this.log(`couldn't start the update: ${err.message}`);
      this.dispatch({ type: "fail", error: `Couldn't start the update: ${err.message}` });
      return false;
    }
  }

  /** On a normal Quit: install a ready update without reopening, if the user wants that. */
  onQuit({ installOnQuit }) {
    if (!installOnQuit || this.state.status !== "ready") return false;
    if (!this.eligible(this.state.release)) return false;
    return this.startSwap({ relaunch: false });
  }
}

module.exports = { Updater, transition, STATUSES, CHECK_EVERY_MS, TICK_MS, FIRST_CHECK_MS };
