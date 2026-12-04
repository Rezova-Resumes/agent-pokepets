"use strict";
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, shell, nativeImage, globalShortcut, Notification } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { execFile } = require("node:child_process");

const { JsonStore } = require("./store");
const { UsageTracker } = require("./usage/tracker");
const { T3Source } = require("./sources/t3");
const { HookSource, defaultIsT3Hosted } = require("./sources/hooks");
const { mergeSessions, summarize } = require("./sessions");
const game = require("./game");
const { SpriteCache } = require("./sprites");
const hooksInstall = require("./hooks-install");
const { trayImage } = require("./icons");

app.setName("Agent PokePets");
if (process.env.POKEPETS_DATA_DIR) app.setPath("userData", process.env.POKEPETS_DATA_DIR);
const DEBUG = process.env.POKEPETS_DEBUG === "1";

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const POKEDEX = require("../../data/pokedex.json");
const RENDERER = path.join(__dirname, "..", "renderer");

const DEFAULT_SETTINGS = {
  petSize: "medium",
  animation: "calm",
  bubbles: "important",
  showSubagents: true,
  sources: { t3: true, claude: true, codex: true },
  readyRetentionMin: 60,
  encounterEvery: 100_000_000,
  tokensPerXp: 25_000,
  notifications: false,
  launchAtLogin: false,
  petVisible: true,
  petPosition: null,
};
const PET_SIZES = { small: { w: 230, h: 176 }, medium: { w: 250, h: 214 }, large: { w: 290, h: 280 } };

let settingsStore, gameStore, usageStore, uiStore;
let tracker, t3, hooks, sprites;
let petWin = null;
let panelWin = null;
let tray = null;
let sessions = [];
let lastStatuses = new Map();
let broadcastTimer = null;
let drag = null;

const settings = () => settingsStore.data;

// ---------- state ----------

function speciesName(id) {
  return POKEDEX[id - 1]?.name ?? `#${id}`;
}

function petView(pet) {
  const level = game.levelForXp(pet.xp);
  const floor = game.xpForLevel(level);
  const next = level >= 100 ? floor : game.xpForLevel(level + 1);
  const species = POKEDEX[pet.speciesId - 1];
  return {
    uid: pet.uid,
    speciesId: pet.speciesId,
    species: species?.name,
    name: pet.nickname || species?.name,
    nickname: pet.nickname,
    level,
    progress: level >= 100 ? 1 : (pet.xp - floor) / (next - floor),
    tokensToNextLevel: level >= 100 ? 0 : Math.ceil((next - pet.xp) * settings().tokensPerXp),
    shiny: pet.shiny,
    everstone: pet.everstone,
    awaitingChoice: Boolean(pet.awaitingChoice),
    options: game.evolutionOptions(pet, POKEDEX).map((o) => ({ id: o.id, name: speciesName(o.id), method: o.method })),
    nextEvolution: (species?.evolvesTo ?? []).map((e) => ({ id: e.id, name: speciesName(e.id), level: e.level, method: e.method })),
    origin: pet.origin,
    caughtAt: pet.caughtAt,
  };
}

function view() {
  const g = gameStore.data;
  const s = settings();
  return {
    sessions,
    summary: summarize(sessions),
    settings: s,
    game: {
      needsStarter: g.pets.length === 0,
      starters: game.STARTERS.map((id) => ({ id, name: speciesName(id) })),
      equippedUid: g.equippedUid,
      pets: g.pets.map(petView),
      lifetimeTokens: g.lifetimeTokens,
      tokensToEncounter: g.nextEncounterAt == null ? s.encounterEvery : Math.max(0, g.nextEncounterAt - g.lifetimeTokens),
      encounterEvery: s.encounterEvery,
      dexCaught: g.dex.caught.length,
      dexTotal: POKEDEX.length,
    },
    usage: {
      today: tracker.today(),
      lifetime: tracker.totals.lifetime,
      byProvider: tracker.totals.byProvider,
      since: usageStore.data.installedAt,
    },
    health: {
      t3: t3.available,
      hookEvents: hooks.lastEventAt,
      hooks: safeHookStatus(),
    },
    debug: DEBUG,
  };
}

function safeHookStatus() {
  try {
    return hooksInstall.status();
  } catch (err) {
    return { error: err.message };
  }
}

function broadcast() {
  clearTimeout(broadcastTimer);
  broadcastTimer = setTimeout(() => {
    const v = view();
    for (const w of [petWin, panelWin]) if (w && !w.isDestroyed()) w.webContents.send("state", v);
    updateTray(v);
  }, 60);
}

function sendEvent(evt) {
  for (const w of [petWin, panelWin]) if (w && !w.isDestroyed()) w.webContents.send("game-event", evt);
}

function refreshSessions() {
  sessions = mergeSessions({
    t3: t3.sessions,
    hooks: hooks.list(),
    t3Detail: (id) => hooks.t3Detail(id),
    reviewed: uiStore.data.reviewed,
    settings: settings(),
  });
  // Notify on transitions into "waiting" (needs you) if the user opted in.
  const next = new Map(sessions.map((s) => [s.id, s.status]));
  if (settings().notifications && Notification.isSupported()) {
    for (const s of sessions) {
      if (s.status === "waiting" && lastStatuses.get(s.id) !== "waiting") notify(`${s.title}`, "Needs your input", () => openSession(s.id));
    }
  }
  const finished = sessions.some((s) => s.status === "ready" && lastStatuses.has(s.id) && lastStatuses.get(s.id) !== "ready");
  if (finished) sendEvent({ type: "session-finished" });
  lastStatuses = next;
  broadcast();
}

function notify(title, body, onClick) {
  const n = new Notification({ title, body, silent: true });
  if (onClick) n.on("click", onClick);
  n.show();
}

function pruneReviewed() {
  const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
  for (const [k, t] of Object.entries(uiStore.data.reviewed)) if (t < cutoff) delete uiStore.data.reviewed[k];
}

function onUsage(credited) {
  const tokens = credited.reduce((s, c) => s + c.tokens, 0);
  applyTokens(tokens);
}

function applyTokens(tokens) {
  const events = game.addTokens(gameStore.data, tokens, { pokedex: POKEDEX, settings: settings() });
  gameStore.saveSoon();
  handleGameEvents(events);
  broadcast();
}

function handleGameEvents(events) {
  for (const e of events) {
    sendEvent(e);
    if (settings().notifications && Notification.isSupported()) {
      if (e.type === "encounter") notify(`A wild ${e.name} appeared!`, `Gotcha! ${e.name} was caught.`);
      if (e.type === "evolved") notify(`${e.fromName} evolved!`, `It became ${e.toName}.`);
      if (e.type === "evolution-choice") notify(`${speciesName(e.speciesId)} is ready to evolve`, "Pick its evolution in the panel.");
    }
  }
  const ids = events.flatMap((e) => [e.speciesId, e.toId].filter(Boolean));
  if (ids.length) sprites.prefetch(ids).catch(() => {});
}

// ---------- opening sessions ----------

function openSession(id) {
  const s = sessions.find((x) => x.id === id);
  if (!s) return;
  if (s.reviewKey && (s.status === "ready" || s.status === "error")) {
    uiStore.data.reviewed[s.reviewKey] = Date.now();
    uiStore.saveSoon();
  }
  const target = s.open ?? { kind: "none" };
  if (target.kind === "url") {
    shell.openExternal(target.url, { activate: true });
    // T3 switches threads without always raising its window, so bring it forward too.
    if (target.url.startsWith("t3code://")) execFile("/usr/bin/open", ["-b", "com.t3tools.t3code"], () => {});
  }
  else if (target.kind === "app" && /^[\w.-]+$/.test(target.bundleId)) execFile("/usr/bin/open", ["-b", target.bundleId], () => {});
  else if (s.cwd && fs.existsSync(s.cwd)) shell.openPath(s.cwd);
  if (panelWin?.isVisible()) panelWin.hide();
  refreshSessions();
}

function dismissSession(id) {
  const s = sessions.find((x) => x.id === id);
  if (s?.reviewKey) uiStore.data.reviewed[s.reviewKey] = Date.now();
  uiStore.saveSoon();
  refreshSessions();
}

function clearFinished() {
  for (const s of sessions) if ((s.status === "ready" || s.status === "error") && s.reviewKey) uiStore.data.reviewed[s.reviewKey] = Date.now();
  uiStore.saveSoon();
  refreshSessions();
}

// ---------- windows ----------

function petBounds() {
  const size = PET_SIZES[settings().petSize] ?? PET_SIZES.medium;
  const pos = settings().petPosition;
  const area = screen.getPrimaryDisplay().workArea;
  let x = pos?.x ?? area.x + area.width - size.w - 24;
  let y = pos?.y ?? area.y + area.height - size.h - 24;
  // Keep it on a connected display.
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return x + size.w / 2 >= a.x && x + size.w / 2 <= a.x + a.width && y + size.h / 2 >= a.y && y + size.h / 2 <= a.y + a.height;
  });
  if (!visible) {
    x = area.x + area.width - size.w - 24;
    y = area.y + area.height - size.h - 24;
  }
  return { x: Math.round(x), y: Math.round(y), width: size.w, height: size.h };
}

const webPrefs = () => ({
  preload: path.join(__dirname, "preload.js"),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  backgroundThrottling: false,
});

function createPet() {
  petWin = new BrowserWindow({
    ...petBounds(),
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    fullscreenable: false,
    show: false,
    webPreferences: webPrefs(),
  });
  petWin.setAlwaysOnTop(true, "floating");
  petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  petWin.setIgnoreMouseEvents(true, { forward: true });
  petWin.loadFile(path.join(RENDERER, "pet.html"));
  petWin.once("ready-to-show", () => {
    if (settings().petVisible) petWin.showInactive();
  });
  petWin.on("closed", () => (petWin = null));
}

function createPanel() {
  panelWin = new BrowserWindow({
    width: 380,
    height: 580,
    frame: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    transparent: true,
    vibrancy: "popover",
    visualEffectState: "active",
    roundedCorners: true,
    webPreferences: webPrefs(),
  });
  panelWin.setAlwaysOnTop(true, "pop-up-menu");
  panelWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  panelWin.loadFile(path.join(RENDERER, "panel.html"));
  panelWin.on("blur", () => {
    if (!DEBUG || !process.env.POKEPETS_KEEP_PANEL) panelWin?.hide();
  });
  panelWin.on("closed", () => (panelWin = null));
}

function placePanel(anchor) {
  const { width, height } = panelWin.getBounds();
  const display = screen.getDisplayMatching(anchor);
  const a = display.workArea;
  // Prefer above the anchor, then below; align horizontally to its centre.
  let x = Math.round(anchor.x + anchor.width / 2 - width / 2);
  let y = anchor.y - height - 8;
  if (y < a.y) y = anchor.y + anchor.height + 8;
  x = Math.min(Math.max(x, a.x + 8), a.x + a.width - width - 8);
  y = Math.min(Math.max(y, a.y + 8), a.y + a.height - height - 8);
  panelWin.setPosition(x, y);
}

function togglePanel(anchor, tab) {
  if (!panelWin) createPanel();
  if (panelWin.isVisible() && !tab) {
    panelWin.hide();
    return;
  }
  const a = anchor ?? (petWin?.isVisible() ? petWin.getBounds() : tray?.getBounds());
  if (a) placePanel(a);
  if (tab) panelWin.webContents.send("panel-tab", tab);
  panelWin.show();
  app.focus({ steal: true });
  panelWin.focus();
  broadcast();
}

function setPetVisible(visible) {
  settingsStore.data.petVisible = visible;
  settingsStore.saveSoon();
  if (!petWin) createPet();
  if (visible) petWin.showInactive();
  else petWin.hide();
  broadcast();
}

// ---------- tray ----------

function updateTray(v) {
  if (!tray) return;
  const { counts } = v.summary;
  const parts = [];
  if (counts.waiting) parts.push(`${counts.waiting}!`);
  if (counts.working) parts.push(String(counts.working));
  tray.setTitle(parts.join(" "), { fontType: "monospacedDigit" });
  tray.setToolTip(`${counts.working} working · ${counts.waiting} need you · ${counts.ready} ready`);
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: "Show agents", click: () => togglePanel(tray.getBounds(), "agents") },
    { label: settings().petVisible ? "Hide pet" : "Show pet", click: () => setPetVisible(!settings().petVisible) },
    { label: "Party", click: () => togglePanel(tray.getBounds(), "party") },
    { label: "Settings…", click: () => togglePanel(tray.getBounds(), "settings") },
    { type: "separator" },
    { label: "Quit Agent PokePets", click: () => app.quit() },
  ]);
}

function createTray() {
  tray = new Tray(trayImage(nativeImage));
  tray.on("click", () => togglePanel(tray.getBounds()));
  tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
}

// ---------- IPC ----------

function registerIpc() {
  const handle = (ch, fn) =>
    ipcMain.handle(ch, async (_e, ...args) => {
      try {
        return { ok: true, value: await fn(...args) };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

  handle("state", () => view());
  handle("pokedex", () => POKEDEX.map(({ id, name }) => ({ id, name })));
  handle("sprite", (id, opts) => {
    if (!Number.isInteger(id) || id < 1 || id > POKEDEX.length) throw new Error("bad id");
    return sprites.get(id, opts ?? {});
  });
  handle("open-session", (id) => openSession(String(id)));
  handle("dismiss-session", (id) => dismissSession(String(id)));
  handle("clear-finished", () => clearFinished());
  handle("choose-starter", (id) => {
    game.chooseStarter(gameStore.data, Number(id), { settings: settings() });
    gameStore.save();
    broadcast();
  });
  handle("equip", (uid) => {
    handleGameEvents(game.equip(gameStore.data, String(uid), { pokedex: POKEDEX }));
    gameStore.save();
    broadcast();
  });
  handle("evolve", (uid, target) => {
    handleGameEvents(game.evolve(gameStore.data, String(uid), Number(target), { pokedex: POKEDEX }));
    gameStore.save();
    broadcast();
  });
  handle("update-pet", (uid, patch) => {
    const clean = {};
    if (patch && "nickname" in patch) clean.nickname = patch.nickname;
    if (patch && "everstone" in patch) clean.everstone = patch.everstone;
    handleGameEvents(game.updatePet(gameStore.data, String(uid), clean, { pokedex: POKEDEX }));
    gameStore.save();
    broadcast();
  });
  handle("set-settings", (patch) => applySettings(patch ?? {}));
  handle("install-hooks", (opts) => hooksInstall.install({ removeAgentPet: Boolean(opts?.removeAgentPet) }));
  handle("uninstall-hooks", () => hooksInstall.uninstall());
  handle("toggle-panel", (tab) => togglePanel(undefined, tab));
  handle("hide-panel", () => panelWin?.hide());
  handle("set-pet-visible", (v) => setPetVisible(Boolean(v)));
  handle("debug-add-tokens", (n) => {
    if (!DEBUG) throw new Error("debug only");
    applyTokens(Number(n));
  });

  // Pet window pointer handling: click-through except over the pet and bubble.
  ipcMain.on("pet-hover", (_e, over) => petWin?.setIgnoreMouseEvents(!over, { forward: true }));
  ipcMain.on("pet-drag-start", () => {
    if (!petWin) return;
    const c = screen.getCursorScreenPoint();
    const [x, y] = petWin.getPosition();
    drag = { cx: c.x, cy: c.y, x, y, moved: false };
  });
  ipcMain.on("pet-drag-move", () => {
    if (!drag || !petWin) return;
    const c = screen.getCursorScreenPoint();
    const dx = c.x - drag.cx;
    const dy = c.y - drag.cy;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    petWin.setPosition(drag.x + dx, drag.y + dy);
  });
  ipcMain.on("pet-drag-end", (_e, what) => {
    const d = drag;
    drag = null;
    if (!petWin) return;
    if (d?.moved) {
      const [x, y] = petWin.getPosition();
      settingsStore.data.petPosition = { x, y };
      settingsStore.saveSoon();
      return;
    }
    if (what?.sessionId) openSession(String(what.sessionId));
    else togglePanel(petWin.getBounds());
  });
}

function applySettings(patch) {
  const s = settings();
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const next = { ...s };
  for (const [k, v] of Object.entries(patch)) if (allowed.includes(k)) next[k] = v;
  if (patch.sources) next.sources = { ...s.sources, ...patch.sources };
  next.encounterEvery = Math.max(1_000_000, Math.round(Number(next.encounterEvery) || DEFAULT_SETTINGS.encounterEvery));
  next.tokensPerXp = Math.max(100, Math.round(Number(next.tokensPerXp) || DEFAULT_SETTINGS.tokensPerXp));
  next.readyRetentionMin = Math.max(5, Math.min(24 * 60, Math.round(Number(next.readyRetentionMin) || 60)));
  if (!PET_SIZES[next.petSize]) next.petSize = "medium";
  if (!["still", "calm", "lively"].includes(next.animation)) next.animation = "calm";
  if (!["off", "important", "all"].includes(next.bubbles)) next.bubbles = "important";

  if (next.encounterEvery !== s.encounterEvery) {
    game.retargetEncounters(gameStore.data, s.encounterEvery, next.encounterEvery);
    gameStore.saveSoon();
  }
  settingsStore.data = next;
  settingsStore.save();
  if (next.petSize !== s.petSize && petWin) petWin.setBounds(petBounds());
  if (next.launchAtLogin !== s.launchAtLogin) app.setLoginItemSettings({ openAtLogin: Boolean(next.launchAtLogin) });
  if (next.petVisible !== s.petVisible) setPetVisible(next.petVisible);
  t3.recentMinutes = next.readyRetentionMin;
  refreshSessions();
  return next;
}

// ---------- boot ----------

app.on("second-instance", () => togglePanel());
app.on("window-all-closed", (e) => e.preventDefault());

app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.hide();
  const dir = app.getPath("userData");
  settingsStore = new JsonStore(path.join(dir, "settings.json"), DEFAULT_SETTINGS);
  settingsStore.data = { ...DEFAULT_SETTINGS, ...settingsStore.data, sources: { ...DEFAULT_SETTINGS.sources, ...settingsStore.data.sources } };
  gameStore = new JsonStore(path.join(dir, "game.json"), game.initialState());
  usageStore = new JsonStore(path.join(dir, "usage.json"), {});
  uiStore = new JsonStore(path.join(dir, "ui.json"), { reviewed: {} });
  uiStore.data.reviewed ??= {};
  pruneReviewed();
  sprites = new SpriteCache(path.join(dir, "sprites"));

  const { token, port } = hooksInstall.ensureAppDir();
  hooks = new HookSource({ port, token, isT3Hosted: defaultIsT3Hosted });
  hooks.on("change", refreshSessions);
  hooks.on("error", (err) => console.error("[hooks]", err.message));
  hooks.start();

  t3 = new T3Source({ recentMinutes: settings().readyRetentionMin });
  t3.on("change", refreshSessions);
  t3.on("error", (err) => console.error("[t3]", err.message));
  t3.start(2000);

  tracker = new UsageTracker(usageStore);
  tracker.on("usage", onUsage);
  tracker.on("error", (err) => console.error("[usage]", err.message));

  registerIpc();
  createTray();
  createPet();
  createPanel();
  globalShortcut.register("Control+Alt+P", () => setPetVisible(!settings().petVisible));

  await tracker.start();
  const g = gameStore.data;
  const owned = g.pets.flatMap((p) => [p.speciesId, ...(POKEDEX[p.speciesId - 1]?.evolvesTo ?? []).map((e) => e.id)]);
  sprites.prefetch([...game.STARTERS, ...owned], new Set(g.pets.filter((p) => p.shiny).map((p) => p.speciesId))).catch(() => {});
  setInterval(refreshSessions, 30_000); // expire finished sessions on time
  broadcast();
  if (g.pets.length === 0) setTimeout(() => togglePanel(petWin?.getBounds()), 900);
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  tracker?.stop();
  t3?.stop();
  hooks?.stop();
  for (const s of [settingsStore, gameStore, usageStore, uiStore]) s?.flush();
});
