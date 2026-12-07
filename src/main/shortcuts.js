"use strict";
// Global keyboard shortcuts: definitions, validation, conflict hints and registration.
//
// Shortcuts are macOS system hotkeys (Electron's globalShortcut), so they need no permission and
// don't monitor typing. macOS lets several apps register the same hotkey, and Electron reports
// success either way, so conflicts with other apps can't be detected from registration. Instead,
// combos macOS itself uses are refused, and apps known to use a combo by default are named when
// they're running.

const { execFile } = require("node:child_process");

/** Every configurable shortcut. Later features add entries here. */
const SHORTCUTS = [{ id: "togglePet", label: "Show or hide pet", accelerator: "Control+Alt+P" }];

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

// Combos macOS uses by default. Registering one would fight the system feature.
const RESERVED = {
  "Command+Space": "Spotlight",
  "Alt+Command+Space": "Finder search",
  "Control+Space": "switching input sources",
  "Control+Alt+Space": "switching input sources",
  "Control+Command+Space": "the emoji picker",
  "Command+Tab": "the app switcher",
  "Shift+Command+Tab": "the app switcher",
  "Command+`": "switching windows",
  "Shift+Command+3": "screenshots",
  "Shift+Command+4": "screenshots",
  "Shift+Command+5": "screenshots",
  "Control+Command+Q": "locking the screen",
  "Control+Command+F": "full screen",
  "Alt+Command+D": "showing the Dock",
  "Alt+Command+Escape": "Force Quit",
  "Control+Up": "Mission Control",
  "Control+Down": "App Exposé",
  "Control+Left": "switching Spaces",
  "Control+Right": "switching Spaces",
};

/** Why an accelerator can't be used system-wide, or null if it's fine. */
function reservedReason(accelerator) {
  if (RESERVED[accelerator]) return `${displayAccelerator(accelerator)} is used by macOS for ${RESERVED[accelerator]}.`;
  // ⌘ or ⇧⌘ plus a letter, digit or punctuation key is an app shortcut (⌘C, ⇧⌘Z, …).
  const m = /^(?:Shift\+)?Command\+(.+)$/.exec(accelerator);
  if (m && !isFunctionKey(m[1]) && !NAMED_KEYS.has(m[1]) && m[1].length === 1) return `${displayAccelerator(accelerator)} is a standard app shortcut; add Control or Option.`;
  return null;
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
function defaultShortcutSettings({ dev = false } = {}) {
  return Object.fromEntries(SHORTCUTS.map((s) => [s.id, { enabled: !dev, accelerator: s.accelerator }]));
}

/** Fills in missing or invalid entries from stored settings. */
function cleanShortcutSettings(stored, { dev = false } = {}) {
  const defaults = defaultShortcutSettings({ dev });
  const out = {};
  for (const s of SHORTCUTS) {
    const cur = stored && typeof stored === "object" ? stored[s.id] : null;
    const norm = normalizeAccelerator(cur?.accelerator);
    out[s.id] = {
      enabled: typeof cur?.enabled === "boolean" ? cur.enabled : defaults[s.id].enabled,
      accelerator: norm.ok && !reservedReason(norm.accelerator) ? norm.accelerator : defaults[s.id].accelerator,
    };
  }
  return out;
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

/**
 * Registers enabled shortcuts and reports each one's state for Settings.
 * `globalShortcut` and `listApps` are injectable for tests.
 */
class ShortcutManager {
  constructor({ globalShortcut, handlers, dev = false, listApps = runningBundleIds }) {
    this.globalShortcut = globalShortcut;
    this.handlers = handlers;
    this.dev = dev;
    this.listApps = listApps;
    this.config = defaultShortcutSettings({ dev });
    this.registered = new Map(); // id → accelerator
    this.failed = new Map(); // id → message
    this.suspended = false;
    this.running = [];
    this.runningAt = 0;
  }

  /** Re-registers from `config` ({ id: { enabled, accelerator } }). */
  apply(config) {
    this.config = cleanShortcutSettings(config, { dev: this.dev });
    this.#unregisterAll();
    this.failed.clear();
    if (this.suspended) return;
    const used = new Map();
    for (const s of SHORTCUTS) {
      const c = this.config[s.id];
      if (!c.enabled) continue;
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

  /** Releases every shortcut while one is being recorded, so pressing it reaches the recorder. */
  suspend(on) {
    this.suspended = Boolean(on);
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
    const ownDefaults = SHORTCUTS.map((s) => s.accelerator);
    return SHORTCUTS.map((s) => {
      const c = this.config[s.id];
      const state = !c.enabled ? "off" : this.failed.has(s.id) ? "failed" : this.registered.has(s.id) || this.suspended ? "active" : "failed";
      return {
        id: s.id,
        label: s.label,
        enabled: c.enabled,
        accelerator: c.accelerator,
        display: displayAccelerator(c.accelerator),
        isDefault: c.accelerator === s.accelerator,
        defaultDisplay: displayAccelerator(s.accelerator),
        state,
        error: this.failed.get(s.id) ?? null,
        conflicts: c.enabled ? knownConflicts(c.accelerator, this.running, { dev: this.dev, ownDefaults }) : [],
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
 * user-facing message if the combo can't be used.
 */
function updateShortcut(current, id, patch, { dev = false } = {}) {
  const def = SHORTCUTS.find((s) => s.id === id);
  if (!def) throw new Error("Unknown shortcut.");
  const next = cleanShortcutSettings(current, { dev });
  const entry = { ...next[id] };
  if (patch?.reset) entry.accelerator = def.accelerator;
  if (patch?.keys) {
    const res = acceleratorFromKeys(patch.keys);
    if (!res.ok) throw new Error(res.error);
    const reserved = reservedReason(res.accelerator);
    if (reserved) throw new Error(reserved);
    const clash = SHORTCUTS.find((s) => s.id !== id && next[s.id].enabled && next[s.id].accelerator === res.accelerator);
    if (clash) throw new Error(`${displayAccelerator(res.accelerator)} is already “${clash.label}”.`);
    entry.accelerator = res.accelerator;
    entry.enabled = true;
  }
  if (typeof patch?.enabled === "boolean") entry.enabled = patch.enabled;
  next[id] = entry;
  return next;
}

module.exports = {
  SHORTCUTS,
  ShortcutManager,
  normalizeAccelerator,
  acceleratorFromKeys,
  displayAccelerator,
  reservedReason,
  knownConflicts,
  defaultShortcutSettings,
  cleanShortcutSettings,
  updateShortcut,
  runningBundleIds,
};
