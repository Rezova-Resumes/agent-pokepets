"use strict";
// Global keyboard shortcuts: definitions, validation, conflict hints and registration.
//
// Shortcuts are macOS system hotkeys (Electron's globalShortcut), so they need no permission and
// don't monitor typing. macOS lets several apps register the same hotkey, and Electron reports
// success either way, so conflicts with other apps can't be detected from registration. Instead,
// combos macOS itself uses are refused, and apps known to use a combo by default are named when
// they're running.

const { execFile } = require("node:child_process");

/**
 * Every configurable shortcut. Later features add entries here. `fallback` is suggested when a
 * running app may also use the default.
 */
const SHORTCUTS = [
  { id: "togglePet", label: "Show or hide pet", accelerator: "Control+Alt+P" },
  // ⌥Space like Codex. ChatGPT, Codex and Raycast may use it too; then ⌃⌥Q is suggested, and a
  // first launch with one of them running starts on ⌃⌥Q (see firstRunAccelerator).
  { id: "quickChat", label: "Quick Chat", accelerator: "Alt+Space", fallback: "Control+Alt+Q" },
  // Takes an Appshot. Registered only while Appshots is on in Settings.
  { id: "appshot", label: "Appshot", accelerator: "Control+Alt+A", needs: "appshots" },
  // Quits the app (the app has no Dock icon or app menu, so ⌘Q never reaches it). Shift is added
  // because ⌃⌥Q is Quick Chat's fallback.
  { id: "quit", label: "Quit Agent PokePets", accelerator: "Control+Alt+Shift+Q" },
];

/**
 * Combos planned for later features, kept here so the tests check them against the same rules:
 * Quick Chat defaults to ⌥Space like Codex, with ⌃⌥Q when ChatGPT, Codex or Raycast holds it
 * (⌃⌥Space switches input sources). Appshots offer ⌃⌥A when Command+Command is off.
 */
const PLANNED = { quickChat: "Alt+Space", quickChatFallback: "Control+Alt+Q", appshotFallback: "Control+Alt+A" };

const MODIFIERS = ["Control", "Alt", "Shift", "Command"];
const MOD_ALIASES = {
  control: "Control",
  ctrl: "Control",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  command: "Command",
  cmd: "Command",
  super: "Command",
  meta: "Command",
  commandorcontrol: "Command",
  cmdorctrl: "Command",
};
const MOD_SYMBOLS = { Control: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘" };

// KeyboardEvent.code → accelerator key. `code` is used because Option changes `key` (⌥P is "π").
const CODE_KEYS = {
  Space: "Space",
  Enter: "Return",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};
const KEY_SYMBOLS = { Space: "Space", Return: "↩", Tab: "⇥", Backspace: "⌫", Delete: "⌦", Up: "↑", Down: "↓", Left: "←", Right: "→", PageUp: "⇞", PageDown: "⇟", Home: "↖", End: "↘" };
const NAMED_KEYS = new Set(Object.values(CODE_KEYS));

/** Canonical form of a key name, or null if it isn't a key we accept. */
function canonicalKey(raw) {
  const k = String(raw ?? "");
  if (/^[a-z]$/i.test(k)) return k.toUpperCase();
  if (/^[0-9]$/.test(k)) return k;
  const f = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(k);
  if (f) return `F${f[1]}`;
  for (const name of NAMED_KEYS) if (name.toLowerCase() === k.toLowerCase()) return name;
  if (k.toLowerCase() === "enter") return "Return";
  return null;
}

const isFunctionKey = (key) => /^F\d+$/.test(key);

/**
 * Parses and checks an accelerator string such as "Control+Alt+P" or "Option+Space".
 * Returns { ok: true, accelerator } in canonical order, or { ok: false, error }.
 */
function normalizeAccelerator(input) {
  const parts = String(input ?? "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return { ok: false, error: "Press a key combination." };
  const mods = new Set();
  let key = null;
  for (const part of parts) {
    const mod = MOD_ALIASES[part.toLowerCase()];
    if (mod) {
      mods.add(mod);
      continue;
    }
    if (key) return { ok: false, error: "Use one key plus modifiers." };
    key = canonicalKey(part);
    if (!key) return { ok: false, error: `${part} can't be used in a shortcut.` };
  }
  if (!key) return { ok: false, error: "Add a key after the modifiers." };
  const strong = mods.has("Control") || mods.has("Alt") || mods.has("Command");
  if (!strong && !isFunctionKey(key)) return { ok: false, error: "Include Control, Option or Command, so normal typing isn't captured." };
  return { ok: true, accelerator: [...MODIFIERS.filter((m) => mods.has(m)), key].join("+") };
}

/** Builds an accelerator from a keydown's `code` and modifier flags, as recorded in Settings. */
function acceleratorFromKeys(keys) {
  const code = String(keys?.code ?? "");
  let key = CODE_KEYS[code] ?? null;
  if (!key && /^Key[A-Z]$/.test(code)) key = code.slice(3);
  if (!key && /^Digit[0-9]$/.test(code)) key = code.slice(5);
  if (!key && /^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  if (!key) return { ok: false, error: "That key can't be used in a shortcut." };
  const mods = [keys.ctrlKey && "Control", keys.altKey && "Alt", keys.shiftKey && "Shift", keys.metaKey && "Command"].filter(Boolean);
  return normalizeAccelerator([...mods, key].join("+"));
}

/** "Control+Alt+P" → "⌃⌥P". */
function displayAccelerator(accelerator) {
  const parts = String(accelerator ?? "").split("+");
  const key = parts.pop();
  return parts.map((m) => MOD_SYMBOLS[m] ?? m).join("") + (KEY_SYMBOLS[key] ?? key);
}

// Specific combos macOS uses by default that the general rules below don't cover.
const RESERVED = {
  "Command+Space": "Spotlight",
  "Control+Space": "switching input sources",
  "Command+Tab": "the app switcher",
  "Shift+Command+Tab": "the app switcher",
  "Shift+Command+3": "screenshots",
  "Shift+Command+4": "screenshots",
  "Shift+Command+5": "screenshots",
  "Control+Up": "Mission Control",
  "Control+Down": "App Exposé",
  "Control+Left": "switching Spaces",
  "Control+Right": "switching Spaces",
  "Alt+Command+Space": "Finder search",
  "Control+Alt+Space": "switching input sources",
  "Control+Command+Space": "the emoji picker",
  "Alt+Command+Escape": "Force Quit",
  "Alt+Command+D": "showing and hiding the Dock",
  "Alt+Command+H": "hiding other apps",
  "Alt+Command+M": "minimizing all windows",
  "Alt+Command+W": "closing all windows",
  "Alt+Command+I": "developer tools",
  "Alt+Command+Left": "switching tabs",
  "Alt+Command+Right": "switching tabs",
  "Control+Command+F": "full screen",
  "Control+Command+Q": "locking the screen",
  "Control+Shift+Command+3": "screenshots",
  "Control+Shift+Command+4": "screenshots",
  "Control+Shift+Space": "switching input sources",
};

/**
 * Why an accelerator can't be used system-wide, or null if it's fine.
 * A global hotkey takes the combo away from every app, so these are refused:
 * - ⌘ or ⇧⌘ with any non-function key: app shortcuts (⌘C, ⌘, ⌘- ⌘= ⌘← ⌘⌫ ⌘↩ ⌘Space ⌘Tab …).
 * - ⌃ or ⇧⌃ with any non-function key: text editing (⌃A ⌃E ⌃K), Mission Control (⌃↑ ⌃←),
 *   Spaces (⌃1), tab switching (⌃⇥) and input sources (⌃Space).
 * - ⌥ or ⇧⌥ with any non-function key except Space: they type characters (⌥E, ⌥2) or move by
 *   word (⌥← ⌥⌫). ⌥Space is allowed because it's the Codex and Raycast convention.
 * - The specific system combos listed in RESERVED.
 */
function reservedReason(accelerator) {
  const shown = displayAccelerator(accelerator);
  if (RESERVED[accelerator]) return `${shown} is used by macOS for ${RESERVED[accelerator]}.`;
  const parts = String(accelerator).split("+");
  const key = parts.pop();
  if (isFunctionKey(key)) return null;
  const mods = new Set(parts.filter((m) => m !== "Shift"));
  if (mods.size === 1) {
    if (mods.has("Command")) return `${shown} is a standard app shortcut. Add Control or Option.`;
    if (mods.has("Control")) return `${shown} is used for text editing and system navigation. Add Option or Command.`;
    if (mods.has("Alt") && key !== "Space") return `${shown} types a character or moves by word. Add Control or Command.`;
  }
  return null;
}

/** Checks an accelerator string end to end. Returns { ok, accelerator } or { ok: false, error }. */
function validateAccelerator(input) {
  const norm = normalizeAccelerator(input);
  if (!norm.ok) return norm;
  const reserved = reservedReason(norm.accelerator);
  return reserved ? { ok: false, error: reserved } : norm;
}

// Apps that use a combo by default. They may have been changed, so these are hints, not errors.
const KNOWN_APPS = [
  { bundleId: "com.openai.chat", name: "ChatGPT", accelerators: ["Alt+Space"] },
  { bundleId: "com.openai.codex", name: "Codex", accelerators: ["Alt+Space"] },
  { bundleId: "com.raycast.macos", name: "Raycast", accelerators: ["Alt+Space"] },
  { bundleId: "com.runningwithcrayons.Alfred", name: "Alfred", accelerators: ["Alt+Space"] },
];
const PROD_BUNDLE_ID = "com.osirispatience.agent-pokepets";

/** Names of running apps that may also respond to `accelerator`. */
function knownConflicts(accelerator, runningBundleIds, { dev = false, ownDefaults = [] } = {}) {
  const running = new Set(runningBundleIds);
  const names = KNOWN_APPS.filter((a) => running.has(a.bundleId) && a.accelerators.includes(accelerator)).map((a) => a.name);
  // A dev build sharing a combo with the installed app would toggle both.
  if (dev && running.has(PROD_BUNDLE_ID) && ownDefaults.includes(accelerator)) names.push("the installed Agent PokePets");
  return names;
}

/** Default per-shortcut settings. Development builds start with shortcuts off. */
function defaultShortcutSettings({ dev = false, defs = SHORTCUTS } = {}) {
  return Object.fromEntries(defs.map((s) => [s.id, { enabled: !dev, accelerator: s.accelerator }]));
}

/**
 * Fills in missing or invalid entries from stored settings. If two enabled shortcuts share a
 * combo (a hand-edited file, or an older build's rules), the later one is turned off.
 */
function cleanShortcutSettings(stored, { dev = false, defs = SHORTCUTS } = {}) {
  const defaults = defaultShortcutSettings({ dev, defs });
  const out = {};
  const used = new Set();
  for (const s of defs) {
    const cur = stored && typeof stored === "object" ? stored[s.id] : null;
    const valid = validateAccelerator(cur?.accelerator);
    const entry = {
      enabled: typeof cur?.enabled === "boolean" ? cur.enabled : defaults[s.id].enabled,
      accelerator: valid.ok ? valid.accelerator : defaults[s.id].accelerator,
    };
    if (entry.enabled && used.has(entry.accelerator)) entry.enabled = false;
    if (entry.enabled) used.add(entry.accelerator);
    out[s.id] = entry;
  }
  return out;
}

/**
 * The combo a shortcut starts with when it has never been configured: its default, or its
 * fallback when a running app is known to use the default. Null keeps the default.
 */
function firstRunAccelerator(id, stored, runningBundleIds, defs = SHORTCUTS) {
  const def = defs.find((s) => s.id === id);
  if (!def?.fallback || (stored && typeof stored === "object" && stored[id])) return null;
  return knownConflicts(def.accelerator, runningBundleIds).length ? def.fallback : null;
}

/** Lists bundle ids of running apps (no permission needed). */
function runningBundleIds() {
  return new Promise((resolve) => {
    execFile("/usr/bin/lsappinfo", ["list"], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve([...new Set([...stdout.matchAll(/bundleID="([^"]+)"/g)].map((m) => m[1]))]);
    });
  });
}

/** How long shortcuts may stay released for recording before they come back on their own. */
const MAX_SUSPEND_MS = 15_000;

/**
 * Registers enabled shortcuts and reports each one's state for Settings.
 * `globalShortcut`, `listApps` and `defs` are injectable for tests. `onChange` runs when
 * shortcuts come back on their own after a recording times out. `available(def)` says whether a
 * shortcut's feature is on (an Appshot needs Appshots); unavailable ones aren't registered.
 */
class ShortcutManager {
  constructor({ globalShortcut, handlers, dev = false, listApps = runningBundleIds, defs = SHORTCUTS, maxSuspendMs = MAX_SUSPEND_MS, onChange = () => {}, available = () => true }) {
    this.globalShortcut = globalShortcut;
    this.handlers = handlers;
    this.dev = dev;
    this.listApps = listApps;
    this.defs = defs;
    this.maxSuspendMs = maxSuspendMs;
    this.onChange = onChange;
    this.available = available;
    this.config = defaultShortcutSettings({ dev, defs });
    this.registered = new Map(); // id → accelerator
    this.failed = new Map(); // id → message
    this.suspended = false;
    this.suspendTimer = null;
    this.running = [];
    this.runningAt = 0;
  }

  /** Re-registers from `config` ({ id: { enabled, accelerator } }). */
  apply(config) {
    this.config = cleanShortcutSettings(config, { dev: this.dev, defs: this.defs });
    this.#unregisterAll();
    this.failed.clear();
    if (this.suspended) return;
    const used = new Map();
    for (const s of this.defs) {
      const c = this.config[s.id];
      if (!c.enabled || !this.available(s)) continue;
      if (used.has(c.accelerator)) {
        this.failed.set(s.id, `Also used by “${used.get(c.accelerator)}”.`);
        continue;
      }
      let ok = false;
      try {
        ok = this.globalShortcut.register(c.accelerator, () => this.handlers[s.id]?.());
      } catch {}
      if (ok) {
        this.registered.set(s.id, c.accelerator);
        used.set(c.accelerator, s.label);
      } else this.failed.set(s.id, "macOS didn't accept this shortcut. Try another.");
    }
  }

  /**
   * Releases every shortcut while one is being recorded, so pressing it reaches the recorder.
   * The caller ends it when recording stops; if it never does (the window crashed or the
   * message was lost), shortcuts come back after `maxSuspendMs`.
   */
  suspend(on) {
    clearTimeout(this.suspendTimer);
    this.suspendTimer = null;
    const next = Boolean(on);
    if (next === this.suspended && !next) return;
    this.suspended = next;
    if (next) {
      this.suspendTimer = setTimeout(() => {
        this.suspend(false);
        this.onChange();
      }, this.maxSuspendMs);
      this.suspendTimer.unref?.();
    }
    this.apply(this.config);
  }

  #unregisterAll() {
    for (const acc of this.registered.values()) {
      try {
        this.globalShortcut.unregister(acc);
      } catch {}
    }
    this.registered.clear();
  }

  stop() {
    clearTimeout(this.suspendTimer);
    this.#unregisterAll();
  }

  /** Refreshes the running-app list used for conflict hints. Resolves true if it changed. */
  async refreshConflicts({ maxAgeMs = 10_000 } = {}) {
    if (Date.now() - this.runningAt < maxAgeMs) return false;
    this.runningAt = Date.now();
    const next = await this.listApps();
    const changed = next.length !== this.running.length || next.some((b) => !this.running.includes(b));
    this.running = next;
    return changed;
  }

  /** What Settings shows for each shortcut. */
  view() {
    const ownDefaults = this.defs.map((s) => s.accelerator);
    return this.defs.map((s) => {
      const c = this.config[s.id];
      const available = this.available(s);
      const state = !c.enabled ? "off" : !available ? "unavailable" : this.failed.has(s.id) ? "failed" : this.registered.has(s.id) || this.suspended ? "active" : "failed";
      return {
        id: s.id,
        label: s.label,
        enabled: c.enabled,
        needs: available ? null : (s.needs ?? null),
        accelerator: c.accelerator,
        display: displayAccelerator(c.accelerator),
        isDefault: c.accelerator === s.accelerator,
        defaultDisplay: displayAccelerator(s.accelerator),
        state,
        error: this.failed.get(s.id) ?? null,
        conflicts: c.enabled && available ? knownConflicts(c.accelerator, this.running, { dev: this.dev, ownDefaults }) : [],
        fallbackDisplay: s.fallback && s.fallback !== c.accelerator ? displayAccelerator(s.fallback) : null,
      };
    });
  }

  /** The accelerator currently registered for `id`, or null. */
  activeAccelerator(id) {
    return this.registered.get(id) ?? null;
  }
}

/**
 * Applies a Settings change to one shortcut and returns the new shortcut settings.
 * `patch` is { enabled }, { keys } (a recorded keydown) or { reset: true }. Throws with a
 * user-facing message if the result can't be used, including when it would leave two enabled
 * shortcuts on the same combo.
 */
function updateShortcut(current, id, patch, { dev = false, defs = SHORTCUTS } = {}) {
  const def = defs.find((s) => s.id === id);
  if (!def) throw new Error("Unknown shortcut.");
  const next = cleanShortcutSettings(current, { dev, defs });
  const entry = { ...next[id] };
  if (patch?.reset) entry.accelerator = def.accelerator;
  if (patch?.keys) {
    const res = acceleratorFromKeys(patch.keys);
    if (!res.ok) throw new Error(res.error);
    const reserved = reservedReason(res.accelerator);
    if (reserved) throw new Error(reserved);
    entry.accelerator = res.accelerator;
    entry.enabled = true;
  }
  if (typeof patch?.enabled === "boolean") entry.enabled = patch.enabled;
  if (entry.enabled) {
    const clash = defs.find((s) => s.id !== id && next[s.id].enabled && next[s.id].accelerator === entry.accelerator);
    if (clash) throw new Error(`${displayAccelerator(entry.accelerator)} is already “${clash.label}”. Change that one first.`);
  }
  next[id] = entry;
  return next;
}

module.exports = {
  SHORTCUTS,
  PLANNED,
  ShortcutManager,
  normalizeAccelerator,
  acceleratorFromKeys,
  displayAccelerator,
  reservedReason,
  validateAccelerator,
  knownConflicts,
  defaultShortcutSettings,
  cleanShortcutSettings,
  updateShortcut,
  firstRunAccelerator,
  runningBundleIds,
};
