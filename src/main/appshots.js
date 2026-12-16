"use strict";
// Appshots: a picture of one app window, added to Quick Chat as an image you can remove.
//
// Off until you turn it on in Settings. Turning it on asks macOS for Screen Recording; turning
// on Command+Command (press both Command keys) asks for Input Monitoring. Nothing is requested
// before that. A shot is one window: the app in front, or the app you were in before Quick Chat
// opened. It's captured into memory, shown in Quick Chat, and only sent when you press Send. It
// is never written to disk or logged, and closing Quick Chat drops it.

const os = require("node:os");

// Apps known to use Command+Command themselves. When one is running the first time you turn
// Appshots on, Command+Command starts off and ⌃⌥A is the way to take one. The merged
// ChatGPT/Codex app (/Applications/ChatGPT.app) has Codex's bundle id and opens its chat on
// Command+Command by default.
const DOUBLE_COMMAND_APPS = [
  { bundleId: "com.openai.chat", name: "ChatGPT" },
  { bundleId: "com.openai.codex", name: "Codex" },
];
const IDLE_STOP_MS = 30_000;
const CAPTURE_TIMEOUT_MS = 15_000;
const MAX_EDGE = 4096;

const MESSAGES = {
  "screen-recording": "Appshots need Screen Recording. Allow Agent PokePets in System Settings → Privacy & Security → Screen Recording.",
  "not-found": "That window isn't on screen anymore.",
  "no-window": "No window to capture. Click the window you want, then try again.",
  unsupported: "Appshots need macOS 14 or later.",
  missing: "Appshots aren't available in this build.",
  timeout: "Capturing the window took too long.",
};

/** macOS 14 is Darwin 23. */
function supported({ platform = process.platform, release = os.release() } = {}) {
  return platform === "darwin" && Number(String(release).split(".")[0]) >= 23;
}

/** An app name that is safe in a file name and short enough to show. */
function cleanAppName(name) {
  const n = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f/\\:]/g, "")
    .trim()
    .slice(0, 60);
  return n || "App";
}

/**
 * The .app bundle macOS lists under Privacy & Security, for adding it by hand with "+".
 * Only a packaged app has one of its own; `npm start` runs inside Electron.app.
 */
function appBundle({ packaged, execPath, platform = process.platform }) {
  if (!packaged || platform !== "darwin") return null;
  const m = /^(.*\/([^/]+)\.app)\/Contents\/MacOS\/[^/]+$/.exec(String(execPath ?? ""));
  return m ? { path: m[1], name: m[2] } : null;
}

/** Width and height from a PNG's header. */
function pngSize(buf) {
  return isPng(buf) && buf.length >= 24 ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null;
}

function isPng(buf) {
  return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a;
}

class Appshots {
  /**
   * @param {object} o
   * @param {import("./native").Helper} o.helper
   * @param {{ get: () => object, set: (v: object) => void }} o.store  this profile's `appshots` settings
   * @param {{ open: () => Promise<void>, isVisible: () => boolean, session: () => number, previousApp: () => string|null, send: (channel: string, payload: object) => void }} o.composer
   * @param {() => Promise<string[]>} [o.listApps]  running bundle ids
   * @param {() => void} [o.onChange]
   * @param {boolean} [o.isSupported]
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ helper, store, composer, listApps = async () => [], onChange = () => {}, isSupported = supported(), log = () => {}, idleStopMs = IDLE_STOP_MS, app = null }) {
    this.helper = helper;
    this.app = app; // { name, path } of this .app, shown with the steps for adding it by hand
    this.store = store;
    this.composer = composer;
    this.listApps = listApps;
    this.onChange = onChange;
    this.isSupported = isSupported;
    this.log = log;
    this.idleStopMs = idleStopMs;
    this.watching = false;
    this.watchError = null; // why Command+Command isn't being watched while it's on
    this.permissions = null; // last known { inputMonitoring, screenRecording }
    this.conflicts = [];
    this.seq = 0;
    this.idleTimer = null;
    this.applying = Promise.resolve();
    helper.on("gesture", (e) => {
      if (this.watching) this.trigger({ target: e?.target ?? null, source: "gesture" }).catch(() => {});
    });
    helper.on("gave-up", () => {
      this.watching = false;
      this.watchError = "stopped";
      this.onChange();
    });
  }

  get settings() {
    const s = this.store.get() ?? {};
    return { enabled: s.enabled === true, commandCommand: typeof s.commandCommand === "boolean" ? s.commandCommand : null };
  }

  get enabled() {
    return this.isSupported && this.settings.enabled;
  }

  /** What Settings shows. Permissions are the last ones checked; refresh() checks again. */
  view() {
    const s = this.settings;
    return {
      supported: this.isSupported,
      available: Boolean(this.helper.binary),
      enabled: s.enabled,
      commandCommand: s.commandCommand === true,
      watching: this.watching,
      watchError: this.watchError,
      permissions: s.enabled ? this.permissions : null,
      conflicts: this.conflicts,
      app: this.app,
    };
  }

  #save(patch) {
    this.store.set({ ...this.settings, ...patch });
  }

  async #call(cmd, args, opts) {
    clearTimeout(this.idleTimer);
    try {
      return await this.helper.call(cmd, args, opts);
    } finally {
      this.#idle();
    }
  }

  // The helper runs while Command+Command is watched; otherwise it stops soon after its last use.
  #idle() {
    clearTimeout(this.idleTimer);
    if (this.watching || !this.helper.running) return;
    this.idleTimer = setTimeout(() => {
      if (!this.watching) this.helper.stop();
    }, this.idleStopMs);
    this.idleTimer.unref?.();
  }

  async #conflicts() {
    const running = new Set(await this.listApps().catch(() => []));
    return DOUBLE_COMMAND_APPS.filter((a) => running.has(a.bundleId)).map((a) => a.name);
  }

  /**
   * Checks the permissions again (Settings calls this when it opens). Screen Recording can be
   * reported as off until the process that asked restarts, so a helper that isn't watching is
   * restarted first; one that is watching only when Screen Recording still reads as off.
   */
  async refresh() {
    this.conflicts = await this.#conflicts();
    if (!this.enabled || !this.helper.binary) {
      this.onChange();
      return this.view();
    }
    try {
      if (!this.watching || this.permissions?.screenRecording === false) {
        const wasWatching = this.watching;
        this.watching = false;
        await this.helper.stop();
        this.permissions = (await this.#call("status")).permissions ?? null;
        if (wasWatching) await this.apply();
      } else {
        this.permissions = (await this.#call("status")).permissions ?? null;
      }
    } catch (err) {
      this.log(`status: ${err.code ?? err.message}`);
    }
    this.onChange();
    return this.view();
  }

  /** Turns Appshots on or off. On asks for Screen Recording (macOS shows its prompt once). */
  async setEnabled(on) {
    if (!this.isSupported) throw new Error(MESSAGES.unsupported);
    if (on) {
      const first = this.settings.commandCommand == null;
      this.conflicts = await this.#conflicts();
      // First time on: Command+Command too, unless an app that also uses it is running.
      this.#save({ enabled: true, ...(first ? { commandCommand: this.conflicts.length === 0 } : {}) });
      if (this.helper.binary) {
        try {
          this.permissions = (await this.#call("request", { permission: "screenRecording" }, { timeoutMs: 120_000 })).permissions ?? this.permissions;
          if (this.settings.commandCommand) this.permissions = (await this.#call("request", { permission: "inputMonitoring" }, { timeoutMs: 120_000 })).permissions ?? this.permissions;
        } catch (err) {
          this.log(`request: ${err.code ?? err.message}`);
        }
      }
    } else {
      this.#save({ enabled: false });
    }
    await this.apply();
    return this.view();
  }

  /** Turns Command+Command on or off. On asks for Input Monitoring. */
  async setCommandCommand(on) {
    this.#save({ commandCommand: Boolean(on) });
    if (on && this.enabled && this.helper.binary) {
      try {
        this.permissions = (await this.#call("request", { permission: "inputMonitoring" }, { timeoutMs: 120_000 })).permissions ?? this.permissions;
      } catch (err) {
        this.log(`request: ${err.code ?? err.message}`);
      }
    }
    await this.apply();
    return this.view();
  }

  /** Watches for Command+Command exactly while Appshots and Command+Command are both on. */
  apply() {
    this.applying = this.applying.then(() => this.#apply()).catch(() => {});
    return this.applying;
  }

  async #apply() {
    const want = this.enabled && this.settings.commandCommand === true && Boolean(this.helper.binary);
    if (want && !this.watching) {
      try {
        await this.#call("watch");
        this.watching = true;
        this.watchError = null;
      } catch (err) {
        this.watching = false;
        this.watchError = err.code === "input-monitoring" ? "input-monitoring" : err.code === "missing" ? "missing" : "failed";
      }
    } else if (!want) {
      this.watchError = null;
      if (this.watching) {
        this.watching = false;
        await this.#call("unwatch").catch(() => {});
      }
      if (!this.enabled) {
        clearTimeout(this.idleTimer);
        this.helper.stop();
      }
    }
    this.onChange();
  }

  /**
   * Takes an Appshot: opens Quick Chat and adds the window as an image you can remove.
   * `target` comes with a Command+Command gesture; ⌃⌥A asks the helper for it. Never sends.
   */
  async trigger({ target = null, source = "shortcut" } = {}) {
    if (!this.enabled) return { ok: false, reason: "off" };
    let t = target;
    let failure = null;
    if (!t) {
      try {
        const prefer = this.composer.isVisible() ? this.composer.previousApp() : null;
        t = (await this.#call("target", prefer ? { prefer } : {})).target ?? null;
      } catch (err) {
        failure = err.code ?? "failed";
      }
    }
    const app = cleanAppName(t?.app);
    // Start capturing before Quick Chat takes focus, so the window still looks active.
    const capture = !failure && Number.isInteger(t?.windowId) ? this.#call("capture", { windowId: t.windowId, maxEdge: MAX_EDGE }, { timeoutMs: CAPTURE_TIMEOUT_MS }) : null;
    capture?.catch(() => {});
    await this.composer.open();
    if (!this.composer.isVisible()) return { ok: false, reason: "closed" };
    const session = this.composer.session();
    const key = ++this.seq;
    const stale = () => !this.composer.isVisible() || this.composer.session() !== session;
    if (!capture) {
      this.composer.send("qc-appshot", { key, phase: "error", error: MESSAGES[failure] ?? (t ? `No window of ${app} to capture.` : MESSAGES["no-window"]) });
      return { ok: false, reason: failure ?? "no-window" };
    }
    this.composer.send("qc-appshot", { key, phase: "pending", app });
    let shot;
    try {
      shot = await capture;
    } catch (err) {
      if (stale()) return { ok: false, reason: "closed" };
      if (err.code === "screen-recording") {
        this.permissions = { ...(this.permissions ?? {}), screenRecording: false };
        this.onChange();
      }
      this.composer.send("qc-appshot", { key, phase: "error", error: MESSAGES[err.code] ?? "Couldn't capture the window." });
      return { ok: false, reason: err.code ?? "failed" };
    }
    // Quick Chat closed meanwhile: the picture is dropped, never kept.
    if (stale()) return { ok: false, reason: "closed" };
    const bytes = Buffer.from(String(shot?.png ?? ""), "base64");
    if (!isPng(bytes)) {
      this.composer.send("qc-appshot", { key, phase: "error", error: "Couldn't capture the window." });
      return { ok: false, reason: "bad-image" };
    }
    this.composer.send("qc-appshot", { key, phase: "done", name: `${app} window.png`, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    return { ok: true, key, source };
  }

  stop() {
    clearTimeout(this.idleTimer);
    this.watching = false;
    this.helper.stop();
  }
}

module.exports = { Appshots, supported, cleanAppName, appBundle, pngSize, DOUBLE_COMMAND_APPS, MESSAGES };
