"use strict";
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, shell, nativeImage, globalShortcut, Notification, safeStorage, dialog, powerMonitor } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

const { JsonStore } = require("./store");
const { UsageTracker } = require("./usage/tracker");
const { saveGameCredit } = require("./usage/credit");
const { T3Source, agentName } = require("./sources/t3");
const { HookSource, defaultIsT3Hosted } = require("./sources/hooks");
const { ClaudeSessions } = require("./sources/claude-session");
const { CodexReadSource } = require("./sources/codex-read");
const { FrontApp } = require("./sources/front-app");
const { T3ReadGuard, T3_BROWSER_NAMES, normalizeT3Browser } = require("./sources/t3-read");
const { mergeSessions, summarize } = require("./sessions");
const { WaitingNotices } = require("./waiting-notices");
const { openSessionDestination, activateT3 } = require("./session-destination");
const game = require("./game");
const { SpriteCache } = require("./sprites");
const { CryCache } = require("./cries");
const bonus = require("./bonus");
const hooksInstall = require("./hooks-install");
const { trayImage } = require("./icons");
const shortcuts = require("./shortcuts");
const { resolveProfile, publicProfile } = require("./profile");
const { normalizeNotifications, migrateSettings, alertsFor, petSpaces, menuBarTitle, patchProgressNumber } = require("./settings");
const { T3Connection } = require("./t3/connection");
const { CredentialStore } = require("./t3/credentials");
const { simulatedKeychain } = require("./t3/test-keychain");
const { watchPetWindow, reloadAfterCrash, ensurePetShown, reopenAction } = require("./pet-visibility");
const t3Server = require("./t3/server");
const { QuickChat } = require("./quickchat/controller");
const { T3Destination } = require("./quickchat/destinations/t3");
const { ComposerWindow, INSET: COMPOSER_INSET } = require("./quickchat/window");
const { frontmostRaw: frontmostApp, appBehind } = require("./quickchat/focus");
const { FocusHold, settleAfterHold } = require("./focus-hold");
const { planVertical } = require("./quickchat/placement");
const { Helper, helperPath } = require("./native");
const { Appshots, appBundle, pngSize } = require("./appshots");
const { Updater } = require("./update/updater");
const { updatePolicy, restartBlockers, RELEASE_PAGE_PREFIX } = require("./update/policy");
const { githubFeed, folderFeed } = require("./update/feed");
const onboarding = require("./onboarding");

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const IS_LINUX = process.platform === "linux";
// Native Wayland cannot provide global cursor positions or move the pet to absolute coordinates.
if (IS_LINUX && !app.commandLine.hasSwitch("ozone-platform")) app.commandLine.appendSwitch("ozone-platform", "x11");
const APP_ID = "com.osirispatience.agent-pokepets";

// Development and production keep separate data, hook dirs, ports and app names (the name also
// keys Electron's Keychain item, so future credentials stay separate too). See profile.js.
// The signed dev app carries a marker in its Resources; the released app has none.
function packagedChannel() {
  if (!app.isPackaged) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(process.resourcesPath, "pokepets-channel.json"), "utf8")).channel ?? null;
  } catch {
    return null;
  }
}
const PROFILE = (() => {
  try {
    // On macOS, derive Application Support from the same home as the hook dir. Electron's
    // "appData" ignores HOME, which would let a test with a temporary HOME write real data.
    const home = require("node:os").homedir();
    const appData = process.platform === "darwin" ? path.join(home, "Library", "Application Support") : app.getPath("appData");
    const profile = resolveProfile({ packaged: app.isPackaged, channel: packagedChannel(), env: process.env, home, appData });
    return IS_LINUX ? { ...profile, manageLoginItem: false } : profile;
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
})();
app.setName(PROFILE.appName);
app.setPath("userData", PROFILE.dataDir);
if (IS_WIN && PROFILE.kind === "prod") app.setAppUserModelId(APP_ID);
const DEBUG = process.env.POKEPETS_DEBUG === "1";
// Lets the e2e test approve a sign-in on its fake T3 without a browser, and encrypt it with a
// key that lives only in memory: its temporary HOME has no login keychain, and macOS would block
// on a dialog. Test profiles only; npm run verify:keychain covers the real Keychain.
const TEST_BROWSER = DEBUG && PROFILE.kind === "custom" && process.env.POKEPETS_E2E_BROWSER === "1";
// Test profiles only: POKEPETS_TEST_KEYCHAIN=block:<ms>,deny,unavailable,unreadable makes the
// in-memory key behave like a slow, refused or broken Keychain (see t3/test-keychain.js). It
// never wraps the real Keychain.
const TEST_KEYCHAIN = DEBUG && PROFILE.kind === "custom" ? process.env.POKEPETS_TEST_KEYCHAIN || null : null;
let testKeychain = null;
function credentialCipher() {
  if (TEST_KEYCHAIN) return (testKeychain = simulatedKeychain(testCipher(), TEST_KEYCHAIN));
  return TEST_BROWSER ? testCipher() : safeStorage;
}
const credentialCipherCalls = () => testKeychain?.calls.map((c) => ({ op: c.op, uptimeMs: Math.round(c.at - (Date.now() - process.uptime() * 1000)) })) ?? null;
function testCipher() {
  const crypto = require("node:crypto");
  const key = crypto.randomBytes(32);
  return {
    getSelectedStorageBackend: () => "gnome_libsecret", // Simulated for the isolated test profile.
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    decryptString(buf) {
      const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
    },
  };
}
// For agents and scripts testing the app: windows still "show" (so tests behave as usual) but
// are fully transparent, click-through and never take focus, and notifications are skipped.
const HEADLESS = process.env.POKEPETS_HEADLESS === "1";
// Development builds start with global shortcuts off. Turned on with the same combo as the
// installed app, both respond; Settings warns about that.
const DEV = PROFILE.dev;
// Older dev builds shared the installed app's settings file, so dev shortcuts keep their own key.
const SHORTCUTS_KEY = DEV ? "devShortcuts" : "shortcuts";

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const POKEDEX = require("../../data/pokedex.json");
// Starters and their evolution lines for the starter picker; built once.
const STARTER_VIEW = game.STARTERS.map((id) => ({ id, name: POKEDEX[id - 1]?.name ?? `#${id}`, line: game.evolutionLine(id, POKEDEX) }));
const RENDERER = path.join(__dirname, "..", "renderer");
// This app's bundle ids (installed, dev build, and plain Electron for `npm start`).
const OWN_BUNDLE_IDS = ["com.osirispatience.agent-pokepets", "com.osirispatience.agent-pokepets.dev", "com.github.Electron"];

const DEFAULT_SETTINGS = {
  petSize: "medium",
  animation: "calm",
  dragStyle: "walk",
  tray: "always",
  trayMax: 3,
  showSubagents: false,
  t3Browser: "off",
  sources: { t3: true, claude: true, codex: true, antigravity: true, copilot: true, cursor: true, opencode: true, kiro: true, junie: true, devin: true, cline: true, pi: true },
  readyRetentionMin: 60,
  encounterEvery: 100_000_000,
  tokensPerXp: 25_000,
  notifications: "off", // "off" | "needs-you" | "all"
  sounds: "off", // the pet's cry: "off" | "needs-you" | "all" (also catches and evolutions)
  soundVolume: 0.6,
  launchAtLogin: false,
  wakeWithAgents: true,
  petVisible: true,
  petAnchor: null,
  showOverFullScreen: true,
  menuBarCounts: true,
  // Off until you turn it on. commandCommand is null until the first time it's turned on.
  appshots: { enabled: false, commandCommand: null },
  // In-app updates (installed app only): include prereleases; install a ready update on Quit.
  betaUpdates: false,
  installUpdatesOnQuit: true,
  [SHORTCUTS_KEY]: shortcuts.defaultShortcutSettings({ dev: DEV }),
};
// The pet window is a transparent canvas holding the pet plus its thread cards.
// `petAnchor` is the bottom-centre of the pet in screen points; the window is placed around it.
const PET_STAGE = { small: 150, medium: 196, large: 240 };
const PET_WIN_W = 340;
const TRAY_SPACE = 360; // room for the expanded stack: 6 cards plus the "View all" chip
const PET_PAD = 8;

let settingsStore, gameStore, usageStore, uiStore;
let tracker, t3, hooks, codexRead, frontApp, t3Read, sprites, cries, shortcutManager, t3Connection, quickChat, composer, appshots, updater;
const agentFolders = onboarding.cachedAgentFolders({ home: require("node:os").homedir(), env: process.env });
// Counts Quick Chat closings, so an Appshot that finishes after its Quick Chat closed is dropped.
let composerSession = 0;
// Threads just started or messaged from Quick Chat, shown as a working card until T3's own
// database lists the new run (a couple of seconds). threadId → { title, project, at }.
const quickChatPending = new Map();
let petWin = null;
let panelWin = null;
let tray = null;
let sessions = [];
let sessionOpenError = null;
let sessionOpenAttempt = 0;
let pendingSessionOpens = 0;
const panelHold = new FocusHold(); // keeps Settings open through a Keychain prompt (throughKeychainPrompt)
let quitting = false;
let quittingForUpdate = false; // "Restart to update" already started the swap
let systemShuttingDown = false; // no swap that logout or shutdown could cut short
app.on("before-quit", () => {
  quitting = true;
  // A normal Quit installs a downloaded update (without reopening), unless turned off.
  if (!quittingForUpdate && !systemShuttingDown && updater && settingsStore) updater.onQuit({ installOnQuit: settings().installUpdatesOnQuit !== false });
});
let lastStatuses = new Map();
const activity = new bonus.ActivityTracker(); // finished runs and reply times
const waitingNotices = new WaitingNotices();
let broadcastTimer = null;
let drag = null;
let petLayout = null; // { placement, petX, stage, bounds }
let panelBlurredAt = 0;

const settings = () => settingsStore.data;
const WAKE_FILE = path.join(PROFILE.appDir, "wake");
const APP_PATH_FILE = path.join(PROFILE.appDir, "app-path");

/** The hook script opens the app on a new agent prompt while this file exists. */
function syncWakeFlag(on = settings().wakeWithAgents) {
  try {
    if (on && !IS_LINUX) fs.writeFileSync(WAKE_FILE, "");
    else fs.rmSync(WAKE_FILE, { force: true });
    // On Windows, hook.ps1 reads app-path to know which executable to launch when waking.
    if (IS_WIN && PROFILE.kind === "prod") fs.writeFileSync(APP_PATH_FILE, process.execPath);
  } catch {}
}

let loginItemCalls = 0; // POKEPETS_DEBUG exposes this so tests can prove other profiles never call it
/**
 * The only place that touches the macOS login item. Other profiles never call the API, not even
 * to turn it off: an unpackaged build would edit Electron.app's entry, and a throwaway packaged
 * run would edit the installed app's.
 */
function setLoginItem(on) {
  if (!PROFILE.manageLoginItem) return false;
  loginItemCalls++;
  app.setLoginItemSettings({ openAtLogin: Boolean(on) });
  return true;
}

function quitUntilReopened() {
  syncWakeFlag(false);
  app.quit();
}

// ---------- state ----------

function speciesName(id) {
  return POKEDEX[id - 1]?.name ?? `#${id}`;
}

// Pokémon whose evolution choice was put off with "Not now". Both windows stop asking until the
// next launch; the choice stays available in Party.
const evolveLater = new Set();

function petView(pet, gameState) {
  const level = game.levelForXp(pet.xp);
  const floor = game.xpForLevel(level);
  const next = level >= 100 ? floor : game.xpForLevel(level + 1);
  const species = POKEDEX[pet.speciesId - 1];
  const targets = game.evolutionTargets(pet, POKEDEX, gameState);
  const options = targets.filter((target) => target.level <= level);
  const evolution = game.evolutionProgress(pet, POKEDEX, gameState);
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
    favorite: pet.favorite === true,
    formId: pet.formId ?? pet.speciesId,
    stars: game.petStars(pet, POKEDEX),
    maxStars: game.petMaxStars(pet, POKEDEX),
    nextEvolutionStars: game.nextEvolutionStars(pet, POKEDEX),
    forms: game.formsOf(pet.speciesId, POKEDEX).map((id) => ({ id, name: speciesName(id) })),
    everstone: pet.everstone,
    awaitingChoice: Boolean(pet.awaitingChoice && options.length),
    evolveLater: evolveLater.has(pet.uid),
    evolvesAt: evolution?.level ?? null,
    evolutionProgress: evolution?.progress ?? null,
    tokensToEvolution: evolution ? Math.ceil(evolution.xpLeft * settings().tokensPerXp) : null,
    options: options.map((o) => ({ id: o.id, name: speciesName(o.id), method: o.method })),
    nextEvolution: targets.map((e) => ({ id: e.id, name: speciesName(e.id), level: e.level, method: e.method })),
    origin: pet.origin,
    caughtAt: pet.caughtAt,
  };
}

function view() {
  const g = gameStore.data;
  const s = settings();
  return {
    sessions,
    sessionOpenError,
    summary: summarize(sessions),
    settings: s,
    t3Browsers: IS_MAC ? T3_BROWSER_NAMES : [],
    game: {
      needsStarter: g.pets.length === 0,
      starters: STARTER_VIEW,
      equippedUid: g.equippedUid,
      pets: g.pets.map((pet) => petView(pet, g)),
      lifetimeTokens: g.lifetimeTokens,
      tokensToEncounter: g.nextEncounterAt == null ? s.encounterEvery : Math.max(0, g.nextEncounterAt - g.lifetimeTokens),
      encounterEvery: s.encounterEvery,
      stars: game.totalStars(g, POKEDEX),
      perks: (() => {
        const stars = game.totalStars(g, POKEDEX);
        return { list: game.PERKS.map((p) => ({ ...p, unlocked: stars >= p.stars })), next: game.perksFor(stars).next };
      })(),
      pendingEncounters: g.pendingEncounters ?? [],
      rareEncounter: game.isRareEncounter(g.pendingEncounters?.[0], POKEDEX),
      dexCaught: g.dex.caught.length,
      dexTotal: POKEDEX.length,
      caught: g.dex.caught,
      bonus: bonus.bonusView(g),
      journey: journey(g),
    },
    usage: {
      today: tracker.today(),
      lifetime: tracker.totals.lifetime,
      byProvider: tracker.totals.byProvider,
      since: usageStore.data.installedAt,
      byDay: usageStore.data.totals?.byDay ?? {},
      byHour: usageStore.data.totals?.byHour ?? {},
    },
    health: {
      t3: t3.available,
      hookEvents: hooks.lastEventAt,
      verifiedHooks: [...hooks.verifiedHooks],
      hooks: safeHookStatus(),
      agents: agentFolders(),
    },
    debug: DEBUG,
    dev: DEV,
    quiet: HEADLESS, // no sounds from invisible test windows
    profile: publicProfile(PROFILE),
    t3Connection: t3Connection?.view() ?? { status: "signed-out" },
    shortcuts: shortcutManager?.view() ?? [],
    shortcutsSuspended: Boolean(shortcutManager?.suspended),
    appshots: appshots?.view() ?? null,
    update: updater?.view() ?? null,
    layout: petLayout,
  };
}

/** Newest first: the starter, catches and evolutions, for the Trainer card. */
function journey(g) {
  const items = (g.log ?? [])
    .filter((e) => e.type === "caught" || e.type === "evolved")
    .map((e) => (e.type === "caught"
      ? { type: "caught", speciesId: e.speciesId, name: speciesName(e.speciesId), at: e.at }
      : { type: "evolved", speciesId: e.toId, name: speciesName(e.toId), fromName: speciesName(e.fromId), at: e.at }));
  for (const p of g.pets) {
    if (p.origin !== "starter") continue;
    // Saves from before caughtAsId: starters always begin as the base form.
    const id = p.caughtAsId ?? game.formsOf(p.speciesId, POKEDEX)[0];
    items.push({ type: "starter", speciesId: id, name: speciesName(id), at: p.caughtAt });
  }
  return items.filter((e) => e.at).sort((a, b) => b.at - a.at).slice(0, 30);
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
  broadcastTimer = setTimeout(broadcastNow, 60);
}

function broadcastNow() {
  clearTimeout(broadcastTimer);
  const v = view();
  for (const w of [petWin, panelWin]) if (w && !w.isDestroyed()) w.webContents.send("state", v);
  updateTray(v);
}

function sendEvent(evt) {
  for (const w of [petWin, panelWin]) if (w && !w.isDestroyed()) w.webContents.send("game-event", evt);
}

function withQuickChatPending(list) {
  if (!quickChatPending.size) return list;
  const now = Date.now();
  const extra = [];
  for (const [threadId, p] of quickChatPending) {
    const live = list.find((x) => x.id === `t3:${threadId}`);
    if (now - p.at > 20_000 || (live && !live.settled && live.updatedAt >= p.at - 1000)) {
      quickChatPending.delete(threadId);
      continue;
    }
    const env = t3.environmentId();
    extra.push({
      id: `t3:${threadId}`,
      source: "t3",
      agent: p.agent,
      title: p.title,
      project: p.project,
      status: "working",
      detail: p.queued ? "Queued after the current turn" : "Sending…",
      startedAt: p.at,
      updatedAt: p.at,
      open: env ? { kind: "url", url: `t3code://threads/${env}/${threadId}` } : { kind: "app", bundleId: "com.t3tools.t3code" },
    });
  }
  return [...extra, ...list.filter((x) => !extra.some((e) => e.id === x.id))];
}

function refreshSessions() {
  t3Read.browser = settings().t3Browser;
  const t3Sessions = t3Read.apply(t3.sessions);
  sessions = mergeSessions({
    t3: withQuickChatPending(t3Sessions),
    hooks: hooks.list(),
    t3Detail: (id) => hooks.t3Detail(id),
    subagents: (id) => hooks.subagents(id),
    codexRead: (s) => codexRead.hasRead(s),
    reviewed: uiStore.data.reviewed,
    settings: settings(),
  });
  frontApp.setActive(IS_MAC && (t3Read.needsFrontApp(t3.sessions) || codexRead.needsFrontApp(sessions)));
  // Notify on transitions into "waiting" (needs you) if the user opted in.
  const next = new Map(sessions.map((s) => [s.id, s.status]));
  if (sessionOpenError && !next.has(sessionOpenError.id)) sessionOpenError = null;
  if (alertsFor(settings().notifications).needsYou && Notification.isSupported()) {
    for (const s of sessions) {
      if (s.status === "waiting" && lastStatuses.get(s.id) !== "waiting") {
        const n = notify(`${s.title}`, "Needs your input", () => {
          waitingNotices.forget(s.id, n);
          openSession(s.id).catch(() => togglePanel(undefined, "agents"));
        });
        waitingNotices.add(s.id, n);
      }
    }
  }
  // Take back "Needs your input" for sessions that no longer need you (answered, settled in T3).
  waitingNotices.sync(sessions);
  const finished = sessions.some((s) => s.status === "ready" && lastStatuses.has(s.id) && lastStatuses.get(s.id) !== "ready");
  if (finished) sendEvent({ type: "session-finished" });
  trackRunsAndReplies(sessions);
  lastStatuses = next;
  broadcast();
}

/** Bonus XP for runs that finish, and how long you took to answer agents that needed you. */
function trackRunsAndReplies(list) {
  const { events, changed } = activity.update(gameStore.data, list, lastStatuses, { pokedex: POKEDEX });
  if (!changed) return;
  if (events.some((e) => e.type === "level-up" || e.type === "evolved")) gameStore.save();
  else gameStore.saveSoon();
  if (events.length) handleGameEvents(events);
}

function notify(title, body, onClick) {
  if (HEADLESS) return null;
  const n = new Notification({ title, body, silent: true });
  if (onClick) n.on("click", onClick);
  n.show();
  return n;
}

function pruneReviewed() {
  const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
  for (const [k, t] of Object.entries(uiStore.data.reviewed)) if (t < cutoff) delete uiStore.data.reviewed[k];
}

function onUsageCredit(credit) {
  const events = saveGameCredit(gameStore, credit, { pokedex: POKEDEX, settings: settings() });
  if (events === null) return;
  handleGameEvents(events);
  broadcast();
}

function applyTokens(tokens) {
  const events = game.addTokens(gameStore.data, tokens, { pokedex: POKEDEX, settings: settings() });
  if (events.some((e) => e.type === "encounter-ready")) gameStore.save();
  else gameStore.saveSoon();
  handleGameEvents(events);
  broadcast();
}

function handleGameEvents(events) {
  for (const e of events) {
    sendEvent(e);
    if (alertsFor(settings().notifications).game && Notification.isSupported()) {
      if (e.type === "evolved") notify(`${e.fromName} evolved!`, `It became ${e.toName}.`);
      if (e.type === "evolution-choice") notify(`${speciesName(e.speciesId)} is ready to evolve`, "Pick its evolution in the panel.");
      if (e.type === "encounter-ready") notify("Wild Pokémon is waiting", "Open the encounter card when you're ready.");
    }
  }
  const ids = events.flatMap((e) => [e.speciesId, e.toId, ...(e.options ?? []).map((o) => o.speciesId)].filter(Boolean));
  const shinyIds = new Set(events.flatMap((e) => [e, ...(e.options ?? [])]).filter((o) => o.shiny).map((o) => o.speciesId));
  if (ids.length) sprites.prefetch(ids, shinyIds).catch(() => {});
}

// ---------- opening sessions ----------

/**
 * Keeps the Start Menu shortcut (it carries our AppUserModelId, which toasts need) and the
 * opt-in Desktop shortcut pointing at this exe. Installed app only. See windows-shortcuts.js.
 */
function ensureWindowsShortcuts(argv = process.argv) {
  if (!IS_WIN || PROFILE.kind !== "prod") return;
  try {
    const { syncWindowsShortcuts } = require("./windows-shortcuts");
    const { installDir } = require("./update/platform-win");
    let desktopDir = null;
    try {
      desktopDir = app.getPath("desktop");
    } catch {}
    syncWindowsShortcuts({
      shell,
      execPath: process.execPath,
      installedExe: process.env.LOCALAPPDATA ? path.join(installDir(), "Agent PokePets.exe") : null,
      appId: APP_ID,
      startMenuDir: path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs"),
      desktopDir,
      stateFile: path.join(PROFILE.dataDir, "windows-shortcuts.json"),
      argv,
      log: (msg) => console.error("[shortcut]", msg),
    });
  } catch (err) {
    console.error("[shortcut]", err.message);
  }
}

async function openSession(id) {
  const s = sessions.find((x) => x.id === id);
  const attempt = ++sessionOpenAttempt;
  pendingSessionOpens++;
  try {
    await openSessionDestination(s, { shell });
  } catch (err) {
    if (attempt === sessionOpenAttempt && sessions.some((session) => session.id === id)) {
      sessionOpenError = { id, message: err.message };
      broadcast();
    }
    throw err;
  } finally {
    pendingSessionOpens--;
  }
  if (s.reviewKey && (s.status === "ready" || s.status === "error")) {
    uiStore.data.reviewed[s.reviewKey] = Date.now();
    uiStore.saveSoon();
  }
  if (s.subagentProgress?.failed) t3Read.lookedAt(s);
  if (attempt === sessionOpenAttempt) {
    sessionOpenError = null;
    if (panelWin?.isVisible()) panelWin.hide();
  }
  refreshSessions();
}

function dismissSession(id) {
  const s = sessions.find((x) => x.id === id);
  if (s?.reviewKey) uiStore.data.reviewed[s.reviewKey] = Date.now();
  uiStore.saveSoon();
  refreshSessions();
}

function clearFinished() {
  for (const s of sessions) {
    if ((s.status !== "ready" && s.status !== "error") || !s.reviewKey) continue;
    uiStore.data.reviewed[s.reviewKey] = Date.now();
  }
  uiStore.saveSoon();
  refreshSessions();
}

// ---------- windows ----------

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function defaultAnchor() {
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - 110, y: a.y + a.height - 16 };
}

/** How many cards fit in `tray` points (46-point cards, 6 apart, plus the "View all" chip). */
const cardsThatFit = (tray) => Math.max(1, Math.min(6, Math.floor((tray - 30) / 52)));

/**
 * Places the window so the pet sits at `anchor`, with cards above it (or below near the top).
 * `tray` is the room for cards; Quick Chat lowers it for a while when space is short.
 */
function computePetLayout(anchor, { tray = TRAY_SPACE } = {}) {
  const stage = PET_STAGE[settings().petSize] ?? PET_STAGE.medium;
  const w = PET_WIN_W;
  const h = stage + PET_PAD * 2 + tray;
  const want = anchor ?? defaultAnchor();
  const display = screen.getDisplayNearestPoint({ x: Math.round(want.x), y: Math.round(want.y) });
  const a = display.workArea;
  const ax = clamp(want.x, a.x + stage / 2, a.x + a.width - stage / 2);
  // Keep the whole window below the menu bar (macOS would push it down otherwise).
  const ay = clamp(want.y, a.y + stage + PET_PAD, a.y + a.height);
  const placement = ay - (h - PET_PAD) >= a.y ? "above" : "below";
  const x = Math.round(clamp(ax - w / 2, a.x, a.x + a.width - w));
  const y = Math.round(placement === "above" ? ay + PET_PAD - h : ay - stage - PET_PAD);
  return { placement, petX: Math.round(ax - x), stage, room: cardsThatFit(tray), anchor: { x: ax, y: ay }, bounds: { x, y, width: w, height: h } };
}

// While Quick Chat is open the pet may sit somewhere else for a while, so its cards fit above it
// and the composer right below it. This is never saved: closing Quick Chat goes back to the saved
// spot (or wherever you dragged the pet meanwhile). { from, anchor, tray } or null.
let quickChatLayout = null;

/** The pet's layout now: the saved spot, or Quick Chat's temporary one while it's open. */
function currentPetLayout(anchor = settings().petAnchor) {
  if (!quickChatLayout) return computePetLayout(anchor);
  return computePetLayout(quickChatLayout.anchor, { tray: quickChatLayout.tray });
}

/**
 * Plans Quick Chat's layout for a composer `height` points tall (window height). The pet only
 * ever moves up and the card area only shrinks while Quick Chat stays open, so typing, expanding
 * the options and collapsing them again never makes the pet bounce.
 */
function planQuickChatLayout(height, { from } = {}) {
  const start = from ?? quickChatLayout?.from ?? petLayout?.anchor ?? settings().petAnchor ?? defaultAnchor();
  const stage = PET_STAGE[settings().petSize] ?? PET_STAGE.medium;
  const display = screen.getDisplayNearestPoint({ x: Math.round(start.x), y: Math.round(start.y) });
  const prev = from ? null : quickChatLayout;
  const plan = planVertical({
    want: prev ? prev.anchor : start,
    stage,
    workArea: display.workArea,
    composerHeight: height - COMPOSER_INSET * 2,
    tray: prev ? prev.tray : TRAY_SPACE,
    minTray: 160,
    pad: PET_PAD,
  });
  // Doesn't fit even compacted (a very small display): keep the pet where it is.
  if (!plan) return prev ?? { from: start, anchor: start, tray: TRAY_SPACE, fallback: true };
  return { from: start, anchor: prev ? { x: plan.anchor.x, y: Math.min(plan.anchor.y, prev.anchor.y) } : plan.anchor, tray: prev ? Math.min(plan.tray, prev.tray) : plan.tray };
}

function applyQuickChatLayout(height, opts) {
  const next = planQuickChatLayout(height, opts);
  const same = quickChatLayout && next.anchor.x === quickChatLayout.anchor.x && next.anchor.y === quickChatLayout.anchor.y && next.tray === quickChatLayout.tray;
  quickChatLayout = next;
  if (!same) swapPetLayout(currentPetLayout());
}

/** Quick Chat closed: back to the saved spot and the normal card area. */
function endQuickChatLayout() {
  if (!quickChatLayout) return;
  quickChatLayout = null;
  applyPetLayout();
}

/** The pet's own rectangle on screen (used to anchor the panel). */
function petRect() {
  if (!petWin || !petLayout) return null;
  const [x, y] = petWin.getPosition();
  const { stage, petX, placement, bounds } = petLayout;
  const top = placement === "above" ? y + bounds.height - PET_PAD - stage : y + PET_PAD;
  return { x: x + petX - stage / 2, y: top, width: stage, height: stage };
}

/** The pet and the area its cards may use, for placing the Quick Chat composer. */
function composerAnchor() {
  const pet = petRect();
  if (!pet) return null;
  const [x, y] = petWin.getPosition();
  const { bounds, placement } = petLayout;
  const cards =
    settings().tray === "off"
      ? null
      : placement === "above"
        ? { x, y, width: bounds.width, height: pet.y - y }
        : { x, y: pet.y + pet.height, width: bounds.width, height: y + bounds.height - (pet.y + pet.height) };
  return { pet, cards };
}

function applyPetLayout(anchor = settings().petAnchor) {
  // Mid-drag the window follows the cursor; the drop lays it out again.
  if (drag) return petLayout;
  return swapPetLayout(currentPetLayout(anchor));
}

let pendingSwap = null;
/**
 * Moves the window to a new layout without the pet ever showing in two places: if the pet's
 * spot inside the window changes, the renderer hides it, applies the new layout, and asks us
 * to move the window; then it shows the pet again.
 */
function swapPetLayout(layout) {
  const prev = petLayout;
  petLayout = layout;
  if (!petWin) return layout;
  const [x, y] = petWin.getPosition();
  const same = prev && prev.placement === layout.placement && prev.petX === layout.petX && prev.stage === layout.stage;
  if (same) {
    const b = petWin.getBounds();
    if (x !== layout.bounds.x || y !== layout.bounds.y || b.height !== layout.bounds.height) petWin.setBounds(layout.bounds);
    petWin.webContents.send("pet-layout", layout);
    composer?.reposition();
    return layout;
  }
  pendingSwap = layout;
  petWin.webContents.send("pet-layout", { ...layout, swap: true });
  // Fallback in case the renderer doesn't answer (e.g. still loading).
  setTimeout(() => finishSwap(layout), 250);
  return layout;
}

function finishSwap(layout) {
  if (!petWin || pendingSwap !== layout) return;
  pendingSwap = null;
  petWin.setBounds(layout.bounds);
  petWin.webContents.send("pet-layout-shown");
  composer?.reposition();
}

const webPrefs = () => ({
  preload: path.join(__dirname, "preload.js"),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  backgroundThrottling: false,
});

function createPet() {
  petLayout = currentPetLayout();
  petWin = new BrowserWindow({
    ...petLayout.bounds,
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
  const win = petWin;
  const resetPetInput = () => {
    abortDrag();
    if (!IS_MAC) win.setIgnoreMouseEvents(true);
  };
  applyPetSpaces();
  petWin.setIgnoreMouseEvents(true, { forward: IS_MAC && !HEADLESS });
  if (HEADLESS) petWin.setOpacity(0);
  petWin.loadFile(path.join(RENDERER, "pet.html"));
  petWin.webContents.on("did-finish-load", () => petWin?.webContents.send("pet-layout", petLayout));
  petWin.webContents.on("did-start-loading", resetPetInput);
  petWin.webContents.on("render-process-gone", resetPetInput);
  // A crashed pet would leave an empty window until the app restarts, so it reloads, a few
  // times at most. After that the window is closed, so opening the app again, Show pet or the
  // next unlock or wake makes a fresh one.
  reloadAfterCrash(win, {
    isCurrent: () => petWin === win && !quitting,
    onGiveUp: () => {
      if (petWin === win && !quitting && !win.isDestroyed()) win.destroy();
    },
    log: (msg) => console.error("[pet]", msg),
  });
  // Shown once it has painted, with fallbacks for when that event never comes (screen locked
  // or display asleep at launch). Never shows a pet you hid.
  watchPetWindow(petWin, { wanted: () => Boolean(settingsStore?.data.petVisible), log: (msg) => console.error("[pet]", msg) });
  petWin.on("hide", resetPetInput);
  petWin.on("closed", () => {
    if (petWin === win) petWin = null; // not a replacement made since
    abortDrag();
  });
  if (!IS_MAC) watchPetCursor(win);
}

// Keeps the pet on every Space, and over full-screen apps unless turned off.
function applyPetSpaces() {
  petWin.setAlwaysOnTop(true, "floating");
  if (IS_MAC) petWin.setVisibleOnAllWorkspaces(true, petSpaces(settings().showOverFullScreen));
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
    ...(IS_MAC ? { vibrancy: "popover", visualEffectState: "active" } : {}),
    roundedCorners: true,
    webPreferences: webPrefs(),
  });
  panelWin.setAlwaysOnTop(true, "pop-up-menu");
  if (IS_MAC) panelWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (HEADLESS) {
    panelWin.setOpacity(0);
    panelWin.setIgnoreMouseEvents(true);
  }
  panelWin.loadFile(path.join(RENDERER, "panel.html"));
  // Shortcuts are released while Settings records one. Bring them back whenever the recorder
  // can no longer finish: the panel loses focus, hides, reloads, crashes or closes. The manager
  // also restores them on its own after a timeout.
  panelWin.on("blur", () => {
    endShortcutRecording();
    if (DEBUG && process.env.POKEPETS_KEEP_PANEL) return;
    if (panelHold.absorbBlur()) return;
    if (!pendingSessionOpens) {
      panelBlurredAt = Date.now();
      panelWin?.hide();
    }
  });
  panelWin.on("focus", () => panelHold.focused());
  panelWin.on("hide", endShortcutRecording);
  panelWin.webContents.on("did-start-navigation", endShortcutRecording);
  panelWin.webContents.on("render-process-gone", (_e, details) => {
    endShortcutRecording();
    // A crashed panel would stay blank until the app restarts.
    if (details?.reason !== "clean-exit") setTimeout(() => panelWin?.webContents.reload(), 300);
  });
  panelWin.webContents.on("unresponsive", endShortcutRecording);
  panelWin.on("closed", () => {
    panelWin = null;
    endShortcutRecording();
  });
}

function placePanel(anchor, { beside = false } = {}) {
  const { width, height } = panelWin.getBounds();
  const a = screen.getDisplayMatching(anchor).workArea;
  let x;
  let y;
  if (beside) {
    // Next to the pet so its cards stay visible: left if there's room, else right.
    x = anchor.x - width - 12 >= a.x ? anchor.x - width - 12 : anchor.x + anchor.width + 12;
    y = anchor.y + anchor.height - height;
  } else {
    x = anchor.x + anchor.width / 2 - width / 2;
    y = anchor.y - height - 8 >= a.y ? anchor.y - height - 8 : anchor.y + anchor.height + 8;
  }
  x = clamp(Math.round(x), a.x + 8, a.x + a.width - width - 8);
  y = clamp(Math.round(y), a.y + 8, a.y + a.height - height - 8);
  panelWin.setPosition(x, y);
}

function togglePanel(anchor, tab) {
  if (!panelWin) createPanel();
  if (panelWin.isVisible() && !tab) {
    panelWin.hide();
    return;
  }
  const fromPet = !anchor && petWin?.isVisible();
  const a = anchor ?? (fromPet ? petRect() : tray?.getBounds());
  if (a) placePanel(a, { beside: fromPet });
  if (tab) panelWin.webContents.send("panel-tab", tab);
  refreshShortcutConflicts();
  appshots?.refresh().catch(() => {});
  if (HEADLESS) {
    panelWin.showInactive();
  } else {
    panelWin.show();
    if (IS_MAC) app.focus({ steal: true });
    panelWin.focus();
  }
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

// ---------- Quick Chat ----------

/** Option+Space: opens Quick Chat, or closes it like Escape (draft kept, focus given back). */
function toggleQuickChat() {
  if (composer.isVisible() && !composer.opening) return composer.hide({ restoreFocus: true });
  return openQuickChat();
}

function openQuickChat() {
  if (!settings().petVisible) setPetVisible(true);
  else ensurePetVisible(); // Quick Chat sits under the pet, so make sure it's really there
  panelWin?.hide();
  return composer.show().catch((err) => console.error("[quick chat]", err.message));
}

function registerQuickChatIpc() {
  // Only the composer window may use these.
  const fromComposer = (e) => composer?.webContents && e.sender === composer.webContents;
  const qc = (ch, fn) =>
    ipcMain.handle(ch, async (e, ...args) => {
      if (!fromComposer(e)) return { ok: false, error: "not allowed" };
      try {
        return { ok: true, value: await fn(...args) };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });
  // Quick Chat only reads a locked sign-in on load; an unavailable one waits for Try again.
  qc("qc-load", (opts) => throughKeychainPrompt(holdComposer, ["locked"], () => quickChat.load({ refresh: opts?.refresh === true })));
  qc("qc-unlock", () => throughKeychainPrompt(holdComposer, ["locked", "unavailable"], () => quickChat.unlock()));
  qc("qc-threads", (projectId, opts) => quickChat.threads(String(projectId ?? ""), { refresh: opts?.refresh === true }));
  qc("qc-remember", (choice) => quickChat.remember(choice && typeof choice === "object" ? choice : {}));
  qc("qc-submit", (choice) => quickChat.submit(choice && typeof choice === "object" ? choice : {}));
  qc("qc-dismiss", () => composer.hide({ restoreFocus: true }));
  // The + button. Reads only the files you pick, only image types, and only up to 40 MB each
  // (the page shrinks large screenshots to T3's 10 MB limit; the main process checks again).
  qc("qc-pick-images", async () => {
    const paths = await composer.pickFiles(dialog, { title: "Add images", buttonLabel: "Add", properties: ["openFile", "multiSelections"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }] });
    const out = [];
    for (const p of paths.slice(0, 8)) {
      const st = await fs.promises.stat(p).catch(() => null);
      if (!st?.isFile()) continue;
      if (st.size > 40 * 1024 * 1024) {
        out.push({ name: path.basename(p), error: "too large" });
        continue;
      }
      const bytes = await fs.promises.readFile(p);
      out.push({ name: path.basename(p), bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), type: require("./quickchat/attachments").sniff(bytes) });
    }
    return out;
  });
  qc("qc-open-settings", () => {
    composer.hide({ restoreFocus: false });
    togglePanel(undefined, "settings");
  });
  qc("qc-open-t3", () => {
    composer.hide({ restoreFocus: false });
    activateT3().catch(() => {});
  });
  ipcMain.on("qc-draft", (e, text) => fromComposer(e) && quickChat.setDraft(text));
  ipcMain.on("qc-resize", (e, h) => fromComposer(e) && composer.resize(h));
}

// ---------- tray ----------

function updateTray(v) {
  if (!tray) return;
  const { counts } = v.summary;
  if (IS_MAC) tray.setTitle(menuBarTitle(counts, settings().menuBarCounts), { fontType: "monospacedDigit" });
  tray.setToolTip(`${DEV ? "Agent PokePets Dev · " : ""}${counts.working} working · ${counts.waiting} need you · ${counts.ready} ready`);
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: "Show agents", click: () => togglePanel(tray.getBounds(), "agents") },
    { label: settings().petVisible ? "Hide pet" : "Show pet", click: () => setPetVisible(!settings().petVisible) },
    { label: "Party", click: () => togglePanel(tray.getBounds(), "party") },
    { label: "Settings…", click: () => togglePanel(tray.getBounds(), "settings") },
    { type: "separator" },
    ...updateItems(),
    ...quitItems(),
  ]);
}

function updateItems() {
  const u = updater?.view();
  if (u?.status !== "ready") return [];
  return [{ label: u.restartPending ? `Update to ${u.version} (waiting for agents)` : `Update to ${u.version}…`, enabled: !u.restartPending, click: () => confirmUpdate() }, { type: "separator" }];
}

function quitItems() {
  // Shows the Quit shortcut next to the item it does the same thing as.
  const accelerator = shortcutManager?.activeAccelerator("quit") ?? undefined;
  return !IS_LINUX && settings().wakeWithAgents && PROFILE.manageHooks
    ? [
        { label: "Quit (wakes when an agent starts)", accelerator, click: () => app.quit() },
        { label: "Quit until I reopen it", click: () => quitUntilReopened() },
      ]
    : [{ label: "Quit Agent PokePets", accelerator, click: () => app.quit() }];
}

function createTray() {
  tray = new Tray(trayImage(nativeImage));
  tray.on("click", () => {
    // On Windows, clicking the tray icon blurs & hides the panel on mouse-down before click fires.
    if (IS_WIN && Date.now() - panelBlurredAt < 300) return;
    togglePanel(tray.getBounds());
  });
  tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
}

// ---------- updates ----------

/**
 * Checks GitHub for updates in the installed app only (update/policy.js). A test profile can
 * point at a fake release folder instead; see README → Updates.
 */
function createUpdater() {
  let policy = updatePolicy({ kind: PROFILE.kind, packaged: app.isPackaged, debug: DEBUG, env: process.env });
  const updatesDir = path.join(PROFILE.dataDir, "updates");
  let platform = null;
  if (policy.enabled) {
    if (IS_MAC) {
      // A test profile reopens with its own environment; `open` would start the installed profile.
      const launchEnv = policy.test ? Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "ELECTRON_RUN_AS_NODE")) : null;
      const launchArgs = policy.test ? process.argv.slice(1) : [];
      platform = require("./update/platform-mac").macPlatform({ pid: process.pid, execPath: process.execPath, updatesDir, profile: PROFILE, test: policy.test, launchEnv, launchArgs });
    } else {
      platform = require("./update/platform-win").winPlatform({ pid: process.pid, execPath: process.execPath, updatesDir, appRoot: app.getAppPath(), powershell: hooksInstall.windowsPowerShellPath(), test: policy.test });
    }
    const problem = platform.problem();
    // A Windows test profile still downloads and verifies; only its swap is refused.
    if (problem && !(IS_WIN && policy.test)) policy = { enabled: false, reason: problem };
  }
  updater = new Updater({
    current: app.getVersion(),
    policy,
    feed: !policy.enabled ? null : policy.feed === "github" ? githubFeed() : folderFeed(policy.feed.dir),
    platform,
    dir: updatesDir,
    settings: () => ({ beta: settings().betaUpdates === true }),
    activity: () => ({ sessions, quickChatOpen: Boolean(composer?.isVisible()) }),
    log: (m) => console.log(`[update] ${m}`),
  });
  updater.on("change", broadcast);
  powerMonitor.on("shutdown", () => (systemShuttingDown = true));
  updater.start({ firstCheckMs: policy.test ? 500 : undefined }).catch((err) => console.error("[update]", err.message));
  // A restart the user asked for waits until agents are idle and Quick Chat is closed.
  setInterval(() => updater.state.restartPending && updater.poke().then((go) => go && quitForUpdate()), 3000).unref();
}

async function restartToUpdate() {
  if (await updater.requestRestart()) quitForUpdate();
  return updater.view();
}

function quitForUpdate() {
  quittingForUpdate = true;
  app.quit();
}

/** From the menu-bar menu: asks first, since it quits the app. */
async function confirmUpdate() {
  const u = updater.view();
  if (u.status !== "ready") return;
  const busy = restartBlockers({ sessions, quickChatOpen: Boolean(composer?.isVisible()) });
  if (!HEADLESS) {
    app.focus({ steal: true });
    const { response } = await dialog.showMessageBox({
      type: "info",
      message: `Update to Agent PokePets ${u.version}?`,
      detail: `${busy.length ? `It restarts once ${busy.join(" and ")}.` : "It quits, installs the update and opens again."} Your Pokémon and settings are kept.`,
      buttons: ["Restart to Update", "Later"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
  }
  await restartToUpdate();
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
  handle("cry", (id) => {
    if (!Number.isInteger(id) || id < 1 || id > POKEDEX.length) throw new Error("bad id");
    return cries.get(id);
  });
  handle("pmd-anim", (id, anim, opts) => {
    if (!Number.isInteger(id) || id < 1 || id > POKEDEX.length) throw new Error("bad id");
    return sprites.getAnim(id, String(anim), { shiny: Boolean(opts?.shiny) });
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
  handle("evolve-later", (uid) => {
    evolveLater.add(String(uid));
    broadcast();
  });
  handle("choose-encounter", (id, speciesId, shiny) => {
    const previous = gameStore.data;
    const next = structuredClone(previous);
    const events = game.chooseEncounter(next, String(id), Number(speciesId), { pokedex: POKEDEX, shiny });
    gameStore.data = next;
    try {
      gameStore.save();
    } catch (err) {
      gameStore.data = previous;
      throw err;
    }
    const caught = events.some((event) => event.type === "encounter");
    if (caught) {
      if (!settings().petVisible) setPetVisible(true);
      panelWin?.hide();
      handleGameEvents(events);
    }
    // Deliver the replacement before the renderer re-enables the Catch button.
    broadcastNow();
    return caught;
  });
  handle("set-form", (uid, formId) => {
    game.setForm(gameStore.data, String(uid), Number(formId), { pokedex: POKEDEX });
    gameStore.save();
    broadcast();
  });
  handle("pet-menu", () => {
    Menu.buildFromTemplate([
      { label: "Show agents", click: () => togglePanel(undefined, "agents") },
      { label: "Party", click: () => togglePanel(undefined, "party") },
      { label: "Settings…", click: () => togglePanel(undefined, "settings") },
      { type: "separator" },
      { label: "Hide pet", accelerator: shortcutManager?.activeAccelerator("togglePet") ?? undefined, click: () => setPetVisible(false) },
      ...quitItems(),
    ]).popup({ window: petWin });
  });
  handle("update-pet", (uid, patch) => {
    const clean = {};
    const petUid = String(uid);
    if (patch && "nickname" in patch) clean.nickname = patch.nickname;
    if (patch && "everstone" in patch) clean.everstone = patch.everstone;
    if (typeof patch?.favorite === "boolean") clean.favorite = patch.favorite;
    const favoritePet = "favorite" in clean ? gameStore.data.pets.find((p) => p.uid === petUid) : null;
    const previousFavorite = favoritePet?.favorite;
    const events = game.updatePet(gameStore.data, petUid, clean, { pokedex: POKEDEX });
    try {
      gameStore.save();
    } catch (error) {
      if (favoritePet) favoritePet.favorite = previousFavorite;
      throw error;
    }
    handleGameEvents(events);
    broadcast();
  });
  handle("set-settings", (patch) => applySettings(patch ?? {}));
  handle("set-shortcut", (id, patch) => setShortcut(String(id), patch ?? {}));
  // Appshots change only here, so turning them on always goes with its permission request.
  handle("appshots-status", () => appshots.refresh());
  handle("set-appshots", async (patch) => {
    let v = appshots.view();
    if (typeof patch?.enabled === "boolean") v = await appshots.setEnabled(patch.enabled);
    if (typeof patch?.commandCommand === "boolean") v = await appshots.setCommandCommand(patch.commandCommand);
    shortcutManager.apply(settings()[SHORTCUTS_KEY]);
    broadcast();
    return v;
  });
  // Opens the matching pane of System Settings. Only these two fixed addresses.
  handle("open-privacy-settings", (kind) => {
    const pane = { screenRecording: "Privacy_ScreenCapture", inputMonitoring: "Privacy_ListenEvent" }[kind];
    if (!pane) throw new Error("Unknown setting.");
    return shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
  });
  // Shows this app in Finder, for adding it to that list with "+" when macOS didn't.
  handle("reveal-app-bundle", () => {
    const bundle = appshots.app;
    if (!bundle) throw new Error("Only the installed app can be added.");
    shell.showItemInFolder(bundle.path);
    return true;
  });
  handle("debug-appshots", async (op, arg) => {
    if (!DEBUG || PROFILE.kind === "prod") throw new Error("debug only");
    if (op === "trigger") return appshots.trigger({ source: "debug" });
    // The test helper (test/fixtures/fake-helper.js) sends a Command+Command event.
    if (op === "emit-gesture") return nativeHelper.call("emit", { event: "gesture", target: arg ?? null });
    // ...and can pretend a permission was taken away.
    if (op === "fake-permissions") {
      await nativeHelper.call("set-perms", arg ?? {});
      return appshots.refresh();
    }
    return { running: nativeHelper.running, watching: nativeHelper.watching, view: appshots.view() };
  });
  handle("record-shortcut", (on) => {
    // Release the shortcuts while Settings records one, so pressing an existing combo reaches it.
    shortcutManager.suspend(Boolean(on));
    broadcast();
  });
  // The hook script reports to the installed app only, so other profiles leave hooks alone.
  const hooksGuard = () => {
    if (!PROFILE.manageHooks) throw new Error("Only the installed app with its normal data changes agent hooks.");
  };
  const changeHooks = (operation, opts) => {
    hooksGuard();
    try {
      const provider = opts?.provider;
      const antigravity = opts?.antigravity === true;
      const result = operation({ provider, antigravity });
      if (provider) hooks.verifiedHooks.delete(provider);
      else hooks.resetVerification(antigravity);
      return result;
    } finally {
      broadcast();
    }
  };
  handle("install-hooks", (opts) => changeHooks(hooksInstall.install, opts));
  handle("uninstall-hooks", (opts) => changeHooks(hooksInstall.uninstall, opts));
  // T3 Code sign-in. The token stays in this process; the renderer only sees t3Connection.view().
  handle("t3-connect", async () => {
    await t3Connection.connect();
  });
  handle("t3-cancel-connect", () => t3Connection.cancelConnect());
  // Unlock / Try again in Settings: reads the stored sign-in from the Keychain (may prompt).
  handle("t3-unlock", () =>
    throughKeychainPrompt(holdPanel, ["locked", "unavailable"], () => {
      t3Connection.unlock({ retry: true });
    }),
  );
  // POKEPETS_DEBUG only, never in the installed profile: what tests need to check that the
  // pet, the menu bar icon and Settings come up whatever the Keychain does.
  handle("debug-startup", () => {
    if (!DEBUG || PROFILE.kind === "prod") throw new Error("debug only");
    return {
      uptimeMs: Math.round(process.uptime() * 1000),
      tray: Boolean(tray && !tray.isDestroyed()),
      pet: petWin && !petWin.isDestroyed() ? { visible: petWin.isVisible(), bounds: petWin.getBounds() } : null,
      panel: Boolean(panelWin && !panelWin.isDestroyed()),
      petVisibleSetting: settings().petVisible,
      t3: t3Connection.view().status,
      keychainCalls: credentialCipherCalls(),
    };
  });
  handle("debug-pet-window", (op) => {
    if (!DEBUG || PROFILE.kind === "prod") throw new Error("debug only");
    // Simulates a pet window that never got shown, or one that's gone, then what reopening does.
    if (op === "hide-window") petWin?.hide();
    else if (op === "destroy-window") petWin?.destroy();
    else if (op === "reopen") reopen();
    else throw new Error("bad op");
    return { exists: Boolean(petWin && !petWin.isDestroyed()), visible: Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible()), petVisibleSetting: settings().petVisible };
  });
  // POKEPETS_DEBUG only, never in the installed profile: lets scripts/verify-keychain.mjs check
  // that profiles can't decrypt each other's data with the real Keychain.
  handle("debug-quick-chat", (op, arg) => {
    if (!DEBUG || PROFILE.kind === "prod") throw new Error("debug only");
    if (op === "open") return openQuickChat();
    if (op === "toggle") return toggleQuickChat();
    if (op === "place-pet") {
      // Moves the pet (and so the composer) for placement tests: arg is { x, y, size }.
      const { x, y, size } = arg ?? {};
      if (size && size !== settings().petSize) applySettings({ petSize: size });
      // Like dragging the pet there: it becomes the saved spot.
      const layout = computePetLayout({ x: Number(x), y: Number(y) });
      settingsStore.data.petAnchor = layout.anchor;
      if (quickChatLayout) quickChatLayout = planQuickChatLayout(composer.height, { from: layout.anchor });
      applyPetLayout();
      return new Promise((r) => setTimeout(r, 150)).then(() => composer.reposition());
    }
    if (op === "geometry") {
      const anchor = composerAnchor();
      const b = composer.win?.getBounds() ?? null;
      return { composer: b, inset: COMPOSER_INSET, side: composer.side, pet: anchor?.pet ?? null, cards: anchor?.cards ?? null, petWindow: petWin.getBounds(), savedAnchor: settings().petAnchor ?? null, layoutAnchor: petLayout.anchor, tray: petLayout.bounds.height - petLayout.stage - 2 * PET_PAD, workArea: anchor ? screen.getDisplayMatching(anchor.pet).workArea : null };
    }
    if (op === "open-many") return Promise.all([openQuickChat(), openQuickChat(), openQuickChat()]).then(() => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().endsWith("/quickchat.html")).length);
    return { visible: composer.isVisible(), draft: quickChat.draft, pending: [...quickChatPending.keys()] };
  });
  handle("debug-safe-storage", (op, value) => {
    if (!DEBUG || PROFILE.kind === "prod") throw new Error("debug only");
    if (op === "encrypt") return safeStorage.encryptString(String(value)).toString("base64");
    if (op === "decrypt") {
      try {
        return { ok: true, value: safeStorage.decryptString(Buffer.from(String(value), "base64")) };
      } catch {
        return { ok: false };
      }
    }
    throw new Error("bad op");
  });
  handle("t3-disconnect", () => t3Connection.disconnect());
  handle("update-check", () => updater.check({ manual: true }));
  handle("update-restart", () => restartToUpdate());
  handle("update-cancel-restart", () => updater.cancelRestart());
  // Only this repository's release pages.
  handle("update-open-release", () => {
    const url = updater.view().releaseUrl ?? `${RELEASE_PAGE_PREFIX}latest`;
    if (!url.startsWith(RELEASE_PAGE_PREFIX)) throw new Error("Not a release page.");
    return shell.openExternal(url);
  });
  // POKEPETS_DEBUG only, never in the installed profile: lets scripts/e2e-update.mjs drive an
  // update against a fake release folder.
  handle("debug-update", (op) => {
    if (!DEBUG || PROFILE.kind === "prod") throw new Error("debug only");
    if (op === "check") return updater.check({ manual: true });
    if (op === "restart") return restartToUpdate();
    if (op === "quit") return void setTimeout(() => app.quit(), 50);
    return { ...updater.view(), appVersion: app.getVersion(), staged: updater.state.staged };
  });
  registerQuickChatIpc();
  handle("toggle-panel", (tab) => togglePanel(undefined, tab));
  handle("hide-panel", () => panelWin?.hide());
  handle("set-pet-visible", (v) => setPetVisible(Boolean(v)));
  handle("debug-cursor", (pt) => {
    if (!DEBUG) throw new Error("debug only");
    debugCursor = pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? { x: pt.x, y: pt.y } : null;
  });
  handle("debug-login-item-calls", () => {
    if (!DEBUG) throw new Error("debug only");
    return loginItemCalls;
  });
  handle("debug-shortcuts", () => {
    if (!DEBUG) throw new Error("debug only");
    return shortcuts.SHORTCUTS.map((d) => ({ id: d.id, registered: globalShortcut.isRegistered(settings()[SHORTCUTS_KEY][d.id].accelerator) }));
  });
  handle("debug-add-tokens", (n) => {
    if (!DEBUG) throw new Error("debug only");
    applyTokens(Number(n));
  });

  // Pet window pointer handling: click-through except over the pet and bubble.
  ipcMain.on("pet-hover", (e, over) => {
    if (HEADLESS || drag || !petWin?.isVisible() || e.sender !== petWin.webContents) return;
    petWin.setIgnoreMouseEvents(!over, { forward: IS_MAC });
  });
  ipcMain.on("pet-drag-start", (e) => {
    if (!petWin?.isVisible() || e.sender !== petWin.webContents || drag) return;
    const c = cursorPoint();
    if (!HEADLESS) petWin.setIgnoreMouseEvents(false);
    const [wx, wy] = petWin.getPosition();
    drag = { cx: c.x, cy: c.y, wx, wy, anchor: { ...petLayout.anchor }, dx: 0, dy: 0, moved: false, last: c, lastAt: Date.now(), vx: 0, vy: 0 };
    drag.timer = setInterval(dragTick, 16);
  });
  ipcMain.on("pet-drag-end", (_e, what) => endDrag(what));
  ipcMain.on("pet-layout-ready", () => pendingSwap && finishSwap(pendingSwap));
}

let debugCursor = null; // POKEPETS_DEBUG only: lets tests drive pointer interactions without real mouse input
const cursorPoint = () => debugCursor ?? screen.getCursorScreenPoint();

// Linux lacks forwarded moves. On Windows, forwarded mouse moves depend on a low-level hook that the OS can silently remove.
// Sample the cursor directly so the renderer can hit-test even while the window is click-through.
function watchPetCursor(win) {
  const contents = win.webContents;
  let timer = null;
  let inside = false;
  const stop = () => {
    clearInterval(timer);
    timer = null;
    inside = false;
  };
  win.on("show", () => {
    if (timer) return;
    timer = setInterval(() => {
      if (drag || contents.isLoadingMainFrame() || contents.isCrashed()) return;
      const cursor = HEADLESS ? debugCursor : cursorPoint();
      if (cursor) {
        const bounds = win.getContentBounds();
        const x = cursor.x - bounds.x;
        const y = cursor.y - bounds.y;
        if (x >= 0 && y >= 0 && x < bounds.width && y < bounds.height) {
          inside = true;
          contents.send("pet-cursor", { x, y });
          return;
        }
      }
      if (inside) contents.send("pet-cursor", null);
      inside = false;
    }, 32);
  });
  win.on("hide", () => {
    stop();
    if (!contents.isLoadingMainFrame() && !contents.isCrashed()) contents.send("pet-cursor", null);
  });
  win.once("closed", stop);
}

function dragTick() {
  if (!drag || !petWin) return;
  const c = cursorPoint();
  if (!drag.moved && Math.hypot(c.x - drag.cx, c.y - drag.cy) < 4) return;
  // Keep the pet on screen: it stops at the edge of the work area instead of following the
  // cursor under the Dock or off the bottom of the display.
  const a = screen.getDisplayNearestPoint(c).workArea;
  const { stage } = petLayout;
  const dx = clamp(drag.anchor.x + c.x - drag.cx, a.x + stage / 2, a.x + a.width - stage / 2) - drag.anchor.x;
  const dy = clamp(drag.anchor.y + c.y - drag.cy, a.y + stage + PET_PAD, a.y + a.height) - drag.anchor.y;
  if (!drag.moved) {
    drag.moved = true;
    petWin.webContents.send("pet-drag", { phase: "start" });
  }
  // Only move the window while dragging. Re-laying it out here (cards flipping, the pet
  // shifting inside the window at screen edges) moved the window a frame before its contents,
  // which briefly drew the pet in two places. The layout is settled on drop instead.
  drag.dx = dx;
  drag.dy = dy;
  if (!pendingSwap) {
    const wy = drag.wy + dy;
    // Near the top the window can't rise past the menu bar, so flip the cards below the pet
    // now (hidden for a frame or two) rather than letting the pet stall.
    if (petLayout.placement === "above" && wy < a.y) {
      const layout = computePetLayout({ x: drag.anchor.x + dx, y: drag.anchor.y + dy });
      if (layout.placement === "below") {
        drag.wx = layout.bounds.x - dx;
        drag.wy = layout.bounds.y - dy;
        swapPetLayout(layout);
      }
    }
    if (!pendingSwap) petWin.setPosition(Math.round(drag.wx + dx), Math.round(drag.wy + dy));
  }
  // Smoothed velocity (points per tick) drives the tilt and facing in the renderer.
  const now = Date.now();
  const dt = Math.max(8, now - drag.lastAt);
  const k = 0.35;
  drag.vx = drag.vx * (1 - k) + ((c.x - drag.last.x) / dt) * 16 * k;
  drag.vy = drag.vy * (1 - k) + ((c.y - drag.last.y) / dt) * 16 * k;
  drag.last = c;
  drag.lastAt = now;
  petWin.webContents.send("pet-drag", { phase: "move", vx: drag.vx, vy: drag.vy });
}

function endDrag(what) {
  const d = drag;
  if (!d) return;
  clearInterval(d.timer);
  drag = null;
  if (!petWin) return;
  if (d.moved) {
    const layout = computePetLayout({ x: d.anchor.x + d.dx, y: d.anchor.y + d.dy });
    // You moved the pet: that's its new saved spot, also after Quick Chat closes.
    settingsStore.data.petAnchor = layout.anchor;
    settingsStore.saveSoon();
    petWin.webContents.send("pet-drag", { phase: "end", interrupted: what?.interrupted });
    if (quickChatLayout) {
      quickChatLayout = planQuickChatLayout(composer.height, { from: layout.anchor });
      swapPetLayout(currentPetLayout());
    } else swapPetLayout(layout);
    return;
  }
  petWin.webContents.send("pet-drag", { phase: "cancel" });
  if (what?.sessionId) openSession(String(what.sessionId)).catch(() => {}); // the error is in state
  else togglePanel();
}

/**
 * Ends a drag the renderer can no longer finish (the window hides, reloads or crashes, so its
 * pointerup never comes). A pet that was moved is dropped where it is; a press is dropped
 * without counting as a click.
 */
function abortDrag() {
  if (!drag) return;
  if (drag.moved) return endDrag({ interrupted: true });
  clearInterval(drag.timer);
  drag = null;
  petWin?.webContents.send("pet-drag", { phase: "cancel", interrupted: true });
}

function applySettings(patch) {
  const s = settings();
  // Shortcuts change only through set-shortcut, which validates them.
  const allowed = Object.keys(DEFAULT_SETTINGS).filter((k) => !["settingsVersion", "shortcuts", "devShortcuts", "appshots"].includes(k));
  const next = { ...s };
  for (const [k, v] of Object.entries(patch)) if (allowed.includes(k)) next[k] = v;
  if (patch.sources) next.sources = { ...s.sources, ...patch.sources };
  next.encounterEvery = patchProgressNumber(patch, "encounterEvery", s.encounterEvery);
  next.tokensPerXp = patchProgressNumber(patch, "tokensPerXp", s.tokensPerXp);
  next.readyRetentionMin = Math.max(5, Math.min(24 * 60, Math.round(Number(next.readyRetentionMin) || 60)));
  if (!PET_STAGE[next.petSize]) next.petSize = "medium";
  if (!["still", "calm", "lively"].includes(next.animation)) next.animation = "calm";
  if (!["held", "walk"].includes(next.dragStyle)) next.dragStyle = "walk";
  if (!["always", "hover", "off"].includes(next.tray)) next.tray = "always";
  next.trayMax = clamp(Math.round(Number(next.trayMax) || 3), 1, 6);
  next.notifications = normalizeNotifications(next.notifications);
  next.t3Browser = normalizeT3Browser(next.t3Browser);
  if (!["off", "needs-you", "all"].includes(next.sounds)) next.sounds = "off";
  next.soundVolume = clamp(Number.isFinite(Number(next.soundVolume)) ? Number(next.soundVolume) : 0.6, 0, 1);
  next.showOverFullScreen = next.showOverFullScreen !== false;
  next.menuBarCounts = next.menuBarCounts !== false;
  next.betaUpdates = next.betaUpdates === true;
  next.installUpdatesOnQuit = next.installUpdatesOnQuit !== false;

  if (next.encounterEvery !== s.encounterEvery) {
    game.retargetEncounters(gameStore.data, s.encounterEvery, next.encounterEvery);
    gameStore.saveSoon();
  }
  settingsStore.data = next;
  settingsStore.save();
  if (next.petSize !== s.petSize && petWin) applyPetLayout();
  if (!PROFILE.manageLoginItem) next.launchAtLogin = false;
  if (next.launchAtLogin !== s.launchAtLogin) setLoginItem(next.launchAtLogin);
  next.wakeWithAgents = next.wakeWithAgents !== false;
  if (next.wakeWithAgents !== s.wakeWithAgents) syncWakeFlag(next.wakeWithAgents);
  if (next.petVisible !== s.petVisible) setPetVisible(next.petVisible);
  if (next.showOverFullScreen !== s.showOverFullScreen && petWin) applyPetSpaces();
  t3.recentMinutes = next.readyRetentionMin;
  // Turning beta updates on (or off) looks again straight away.
  if (next.betaUpdates !== s.betaUpdates && updater?.policy.enabled) updater.settingsChanged();
  refreshSessions();
  return next;
}

function setShortcut(id, patch) {
  const clean = {};
  if (typeof patch.enabled === "boolean") clean.enabled = patch.enabled;
  if (patch.reset === true) clean.reset = true;
  if (patch.keys && typeof patch.keys === "object") {
    const k = patch.keys;
    clean.keys = { code: String(k.code ?? ""), ctrlKey: k.ctrlKey === true, altKey: k.altKey === true, shiftKey: k.shiftKey === true, metaKey: k.metaKey === true };
  }
  const next = shortcuts.updateShortcut(settings()[SHORTCUTS_KEY], id, clean, { dev: DEV });
  settingsStore.data[SHORTCUTS_KEY] = next;
  settingsStore.save();
  shortcutManager.suspend(false);
  shortcutManager.apply(next);
  broadcast();
  return shortcutManager.view().find((s) => s.id === id);
}

function endShortcutRecording() {
  if (!shortcutManager?.suspended) return;
  shortcutManager.suspend(false);
  broadcast();
}

/** Refreshes conflict hints (running apps) when Settings is opened. */
function refreshShortcutConflicts() {
  shortcutManager
    ?.refreshConflicts()
    .then((changed) => changed && broadcast())
    .catch(() => {});
}

// ---------- boot ----------

/**
 * Shows the pet if you want it shown and it isn't (never shown, window gone). Used when the app
 * is opened again and when the screen unlocks or wakes.
 */
function ensurePetVisible() {
  if (!settingsStore || quitting) return "unwanted";
  return ensurePetShown({ wanted: () => Boolean(settings().petVisible), getWin: () => petWin, create: createPet });
}

// Reading a locked T3 sign-in can bring up a macOS Keychain prompt, which takes focus while the
// main thread waits for it. The blur that causes is handled once the prompt is answered, and
// would close the window you pressed Unlock in. So that window is held open across the read.
//
// The read is synchronous and comes first in `fn` (before any await), so only that part is
// held: network calls after it aren't. If the read returned at once, no prompt was shown and
// the hold ends on the next tick. If it blocked, the hold lasts a moment longer to take the
// queued blur. Then the window is focused again if Agent PokePets is in front, or brought back
// if macOS handed activation to the app that was behind it (this app has no Dock icon); if
// you've moved to any other app it's hidden (see focus-hold.js). Once focus has come back to
// the window, a later blur is handled as usual.
// `statuses`: the sign-in states in which `fn` reads the Keychain.
const KEYCHAIN_PROMPT_MS = 150; // a read that took longer waited on a prompt
const KEYCHAIN_SETTLE_MS = 750; // room for AppKit to deliver the blur queued while it waited
function throughKeychainPrompt(hold, statuses, fn) {
  // Only macOS shows a prompt for the read (Windows' DPAPI never does); the simulated Keychain
  // in test profiles behaves like macOS.
  if ((!IS_MAC && !TEST_KEYCHAIN) || !statuses.includes(t3Connection.view().status)) return fn();
  const release = hold();
  // Started before the read, so it sees the app order from before any prompt.
  const behind = HEADLESS || !IS_MAC ? null : appBehind().catch(() => null);
  const started = Date.now();
  try {
    return fn();
  } finally {
    const prompted = Date.now() - started >= KEYCHAIN_PROMPT_MS;
    setTimeout(() => release({ behind: prompted ? behind : null }), prompted ? KEYCHAIN_SETTLE_MS : 0);
  }
}
function holdComposer() {
  return composer ? composer.hold() : () => {};
}
function holdPanel() {
  const release = panelHold.acquire();
  return ({ behind = null } = {}) => {
    const blurred = release();
    if (!blurred || HEADLESS || !panelWin || panelWin.isDestroyed()) return;
    settleAfterHold({
      blurred,
      behind,
      isVisible: () => Boolean(panelWin && !panelWin.isDestroyed() && panelWin.isVisible()),
      isFocused: () => panelWin.isFocused(),
      isHeld: () => panelHold.held,
      stillBlurred: () => panelHold.noteBlur(),
      frontmost: () => frontmostApp(),
      ownIds: OWN_BUNDLE_IDS,
      focus: () => panelWin.focus(),
      reactivate: () => {
        if (IS_MAC) app.focus({ steal: true });
        panelWin.focus();
      },
      hide: () => {
        if (!pendingSessionOpens && (!DEBUG || !process.env.POKEPETS_KEEP_PANEL)) {
          panelBlurredAt = Date.now();
          panelWin.hide();
        }
      },
    });
  };
}

/** Opening the app while it runs: bring the pet back if hidden or missing, then show the agent list. */
function reopen() {
  if (!settingsStore) return;
  reopenAction({ wanted: () => Boolean(settings().petVisible), setPetVisible, ensure: ensurePetVisible, showAgents: () => togglePanel(undefined, "agents") });
}
app.on("second-instance", reopen);
// An installer may launch the app with --create-desktop-shortcut while it already runs.
app.on("second-instance", (_e, argv) => ensureWindowsShortcuts(argv));
// macOS: `open`, Spotlight, Launchpad and Finder activate the running app instead of starting
// a second one.
app.on("activate", reopen);
app.on("window-all-closed", (e) => e.preventDefault());

app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.hide();
  const dir = app.getPath("userData");
  settingsStore = new JsonStore(path.join(dir, "settings.json"), DEFAULT_SETTINGS);
  settingsStore.data = { ...DEFAULT_SETTINGS, ...settingsStore.data, sources: { ...DEFAULT_SETTINGS.sources, ...settingsStore.data.sources } };
  settingsStore.data.t3Browser = normalizeT3Browser(settingsStore.data.t3Browser);
  if (migrateSettings(settingsStore.data)) settingsStore.save();
  // An older build may have written the boolean back since.
  settingsStore.data.notifications = normalizeNotifications(settingsStore.data.notifications);
  // Launching the app always brings the pet back (a hidden pet with a hidden menu-bar icon
  // is hard to find).
  if (!settingsStore.data.petVisible) {
    settingsStore.data.petVisible = true;
    settingsStore.save();
  }
  if (!PROFILE.manageLoginItem && settingsStore.data.launchAtLogin) {
    settingsStore.data.launchAtLogin = false;
    settingsStore.save();
  }
  gameStore = new JsonStore(path.join(dir, "game.json"), game.initialState());
  usageStore = new JsonStore(path.join(dir, "usage.json"), {});
  uiStore = new JsonStore(path.join(dir, "ui.json"), { reviewed: {} });
  uiStore.data.reviewed ??= {};
  pruneReviewed();
  sprites = new SpriteCache(path.join(dir, "sprites"));
  cries = new CryCache(path.join(dir, "cries"));

  const { token, port } = hooksInstall.ensureAppDir({ dir: PROFILE.appDir, port: PROFILE.port, writeScript: PROFILE.writeHookScript });
  ensureWindowsShortcuts();
  // Re-arm on every launch: a "Quit until I reopen it" ends once you reopen the app.
  syncWakeFlag();
  // Keep the login item pointing at wherever the app lives now.
  if (settings().launchAtLogin) setLoginItem(true);
  hooks = new HookSource({ port, token, isT3Hosted: defaultIsT3Hosted, usageDir: PROFILE.appDir, claudeSessions: new ClaudeSessions() });
  frontApp = new FrontApp();
  codexRead = new CodexReadSource({
    frontApp: IS_MAC ? frontApp : null,
    // Keep checking for "mark unread", but skip dismissed, expired and disabled cards.
    sessions: () => mergeSessions({
      hooks: hooks.list().filter((s) => s.codexThreadId),
      reviewed: uiStore.data.reviewed,
      settings: settings(),
    }),
  });
  codexRead.on("change", refreshSessions);
  hooks.on("change", refreshSessions);
  hooks.on("error", (err) => console.error("[hooks]", err.message));
  hooks.on("listening", (actualPort) => {
    try {
      hooksInstall.writePort(PROFILE.appDir, actualPort);
    } catch (err) {
      console.error("[hooks] failed to write port:", err.message);
    }
  });
  hooks.start();

  t3Read = new T3ReadGuard({ frontApp });
  // Coming back to T3 can clear a card whose automatic read mark was held back, or a parent's
  // failed subagents you hadn't seen. Codex receipts held in the background are released too.
  frontApp.on("change", () => {
    if (codexRead.releasePending() || t3Read.pending.size || t3Read.failuresPending) refreshSessions();
  });
  t3 = new T3Source({ recentMinutes: settings().readyRetentionMin });
  t3.on("change", refreshSessions);
  t3.on("error", (err) => console.error("[t3]", err.message));
  t3.start(2000);
  codexRead.start();

  // Signed in per profile: the file lives in this profile's data folder and is encrypted with
  // the Keychain key Electron keeps under this profile's app name. Nothing runs until you
  // connect.
  //
  // The Keychain is never touched at launch. safeStorage is synchronous, so reading the sign-in
  // here would hold the main thread (and with it the pet, the menu bar icon and Settings) for
  // as long as macOS's Keychain prompt waits for an answer, which after an update, or with the
  // screen locked, can be minutes. init() only notes that a sign-in is stored ("locked"); it's
  // read when Quick Chat or a T3 call needs it, or from Unlock in Settings.
  t3Connection = new T3Connection({
    store: new CredentialStore({ file: path.join(dir, "t3-auth.bin"), service: PROFILE.credentialService, cipher: credentialCipher() }),
    clientName: PROFILE.clientName,
    clientVersion: app.getVersion(),
    home: t3Server.t3Home(),
    // Only T3's own approval page, on this Mac, is ever opened.
    openExternal: async (url) => {
      if (!t3Server.loopbackOrigin(new URL(url).origin)) throw new Error("Refusing to open a sign-in page that isn't on this Mac.");
      // End-to-end tests against a fake T3 play the browser themselves. Never in the installed profile.
      if (TEST_BROWSER) {
        const r = await fetch(url, { redirect: "manual" });
        const next = r.headers.get("location");
        if (next && new URL(next).hostname === "127.0.0.1") await fetch(next).catch(() => {});
        return;
      }
      return shell.openExternal(url);
    },
  });
  t3Connection.on("change", () => {
    broadcast();
    if (composer?.isVisible()) composer.webContents.send("qc-connection", t3Connection.view().status);
  });
  t3Connection.init();

  // Quick Chat's remembered choices live in this profile's settings; the draft never leaves memory.
  quickChat = new QuickChat({
    destination: new T3Destination(t3Connection),
    memory: {
      get: () => settingsStore.data.quickChat ?? {},
      set: (v) => {
        settingsStore.data.quickChat = v;
        settingsStore.saveSoon();
      },
    },
    onSent: ({ summary, result }) => {
      const threadId = result?.threadId ?? summary.threadId;
      if (typeof threadId !== "string") return;
      quickChatPending.set(threadId, { title: summary.thread ?? summary.title ?? "Quick Chat", project: summary.project, agent: agentName(summary.providerInstanceId), queued: summary.queued, at: Date.now() });
      t3.poll?.();
      refreshSessions();
    },
  });
  composer = new ComposerWindow({
    BrowserWindow,
    screen,
    app,
    preload: path.join(__dirname, "quickchat-preload.js"),
    html: path.join(RENDERER, "quickchat.html"),
    anchor: () => (settings().petVisible ? composerAnchor() : null),
    ownBundleIds: OWN_BUNDLE_IDS,
    headless: HEADLESS,
    // Cards above the pet, composer below it, for as long as it's open.
    beforePlace: (height) => settings().petVisible && applyQuickChatLayout(height, quickChatLayout ? undefined : { from: settings().petAnchor ?? petLayout?.anchor }),
    onHide: () => {
      composerSession++;
      quickChat.discardImages();
      endQuickChatLayout();
    },
  });

  appshots = new Appshots({
    helper: nativeHelper,
    store: {
      get: () => settingsStore.data.appshots,
      set: (v) => {
        settingsStore.data.appshots = v;
        settingsStore.save();
      },
    },
    composer: {
      open: () => openQuickChat(),
      isVisible: () => composer.isVisible(),
      session: () => composerSession,
      previousApp: () => composer.previousApp,
      send: (channel, payload) => composer.webContents?.send(channel, payload),
    },
    listApps: shortcuts.runningBundleIds,
    onChange: broadcast,
    app: appBundle({ packaged: app.isPackaged, execPath: process.execPath }),
    log: (msg) => console.error("[appshots]", msg),
  });

  tracker = new UsageTracker(usageStore, { applyCredit: onUsageCredit, hookDir: PROFILE.appDir });
  tracker.on("error", (err) => console.error("[usage]", err.message));

  registerIpc();
  createUpdater();
  createTray();
  createPet();
  createPanel();
  shortcutManager = new shortcuts.ShortcutManager({
    globalShortcut,
    dev: DEV,
    onChange: broadcast,
    handlers: { togglePet: () => setPetVisible(!settings().petVisible), quickChat: toggleQuickChat, appshot: () => appshots.trigger({ source: "shortcut" }).catch((err) => console.error("[appshots]", err.message)), quit: () => app.quit() },
    available: (def) => def.needs !== "appshots" || appshots.enabled,
  });
  // A shortcut added by an update starts on its fallback if a running app uses its default
  // (Quick Chat: ⌃⌥Q instead of ⌥Space when ChatGPT, Codex or Raycast is running).
  const storedShortcuts = settingsStore.data[SHORTCUTS_KEY];
  if (!DEV) {
    await shortcutManager.refreshConflicts({ maxAgeMs: 0 }).catch(() => {});
    for (const def of shortcuts.SHORTCUTS) {
      const fallback = shortcuts.firstRunAccelerator(def.id, storedShortcuts, shortcutManager.running);
      if (fallback) settingsStore.data[SHORTCUTS_KEY] = { ...(settingsStore.data[SHORTCUTS_KEY] ?? {}), [def.id]: { enabled: true, accelerator: fallback } };
    }
  }
  settingsStore.data[SHORTCUTS_KEY] = shortcuts.cleanShortcutSettings(settingsStore.data[SHORTCUTS_KEY], { dev: DEV });
  if (JSON.stringify(settingsStore.data[SHORTCUTS_KEY]) !== JSON.stringify(storedShortcuts)) settingsStore.saveSoon();
  shortcutManager.apply(settingsStore.data[SHORTCUTS_KEY]);
  refreshShortcutConflicts();
  screen.on("display-metrics-changed", () => applyPetLayout());
  screen.on("display-removed", () => applyPetLayout());
  // A pet that missed being shown while the screen was locked or asleep comes back with it.
  for (const ev of ["unlock-screen", "resume"]) powerMonitor.on(ev, () => setTimeout(ensurePetVisible, 500)); // a no-op once quitting

  await tracker.start();
  const g = gameStore.data;
  const owned = g.pets.flatMap((p) => [p.speciesId, ...(POKEDEX[p.speciesId - 1]?.evolvesTo ?? []).map((e) => e.id)]);
  sprites.prefetch([...game.STARTERS, ...owned], new Set(g.pets.filter((p) => p.shiny).map((p) => p.speciesId))).catch(() => {});
  setInterval(refreshSessions, 30_000); // expire finished sessions on time
  broadcast();
  if (g.pets.length === 0) setTimeout(() => togglePanel(), 900);
  if (process.env.POKEPETS_HELPER_PROBE && PROFILE.kind !== "prod") probeHelper(process.env.POKEPETS_HELPER_PROBE);
  // Command+Command, if you turned it on.
  else appshots.apply();
});

// The native helper (permissions, Command+Command, window capture). Started only by a feature
// that needs it, and stopped with the app. Tests may point a throwaway profile at a stand-in.
const HELPER_OVERRIDE = DEBUG && PROFILE.kind === "custom" ? process.env.POKEPETS_HELPER_PATH : null;
const nativeHelper = new Helper({
  path: HELPER_OVERRIDE || helperPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, root: path.join(__dirname, "..", "..") }),
  log: (msg) => console.error("[native]", msg),
});

// Development only (never the installed profile): checks what the helper can do from this build
// and writes the result as JSON to `file`. With POKEPETS_HELPER_PROBE_REQUEST=1 it first asks
// for Input Monitoring and Screen Recording, which shows macOS's prompts. Window capture is
// checked against a window id that doesn't exist, so no pixels are ever read.
async function probeHelper(file) {
  const result = { at: new Date().toISOString(), profile: PROFILE.kind, appPath: app.getAppPath(), helper: nativeHelper.binary };
  const step = async (name, fn) => {
    try {
      result[name] = await fn();
    } catch (err) {
      result[name] = { error: err.code ?? err.message };
    }
  };
  await step("hello", async () => {
    const r = await nativeHelper.call("hello");
    return { version: r.version, build: r.build, permissions: r.permissions };
  });
  if (process.env.POKEPETS_HELPER_PROBE_REQUEST === "1") {
    await step("requestInputMonitoring", async () => (await nativeHelper.call("request", { permission: "inputMonitoring" }, { timeoutMs: 120_000 })).granted);
    await step("requestScreenRecording", async () => (await nativeHelper.call("request", { permission: "screenRecording" }, { timeoutMs: 120_000 })).granted);
  }
  await step("status", async () => (await nativeHelper.call("status")).permissions);
  // Can the event tap actually be created? Stopped again right away.
  await step("watch", async () => {
    await nativeHelper.call("watch");
    await nativeHelper.call("unwatch");
    return "ok";
  });
  // "not-found" means ScreenCaptureKit listed the windows, which needs Screen Recording.
  await step("capture", async () => {
    await nativeHelper.call("capture", { windowId: 4294967040 });
    return "captured";
  });
  // POKEPETS_HELPER_PROBE_LIVE=<seconds>: the real thing, in this throwaway profile. Turns
  // Appshots and Command+Command on and waits for you to press both Command keys; then takes the
  // ⌃⌥A path too (no key needed). Reports what reached Quick Chat; never sends anything.
  const live = Number(process.env.POKEPETS_HELPER_PROBE_LIVE);
  if (live > 0) await step("live", () => liveAppshotProbe(live * 1000, process.env.POKEPETS_HELPER_PROBE_SHOTS || null));
  nativeHelper.stop();
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  if (process.env.POKEPETS_HELPER_PROBE_QUIT === "1") app.quit();
}

// Development only, from probeHelper. `shotsDir`, if set, gets the captured PNGs so they can be
// checked by eye; otherwise only their sizes are reported.
async function liveAppshotProbe(waitMs, shotsDir) {
  const out = { app: appshots.app, shots: [] };
  const deliveries = [];
  const realSend = appshots.composer.send;
  appshots.composer.send = (channel, payload) => {
    if (channel === "qc-appshot") deliveries.push(payload);
    return realSend(channel, payload);
  };
  const shot = (label, result, target) => {
    const done = deliveries.find((d) => d.key === result?.key && d.phase === "done");
    const errors = deliveries.filter((d) => d.phase === "error").map((d) => d.error);
    const bytes = done ? Buffer.from(done.bytes) : null;
    const entry = { label, result, target, name: done?.name ?? null, png: bytes ? { bytes: bytes.length, ...pngSize(bytes) } : null, errors };
    if (bytes && shotsDir) {
      entry.file = path.join(shotsDir, `${label}.png`);
      fs.writeFileSync(entry.file, bytes);
    }
    deliveries.length = 0;
    return entry;
  };
  // What the helper said it was about to capture (no window title, only app and bounds).
  let gestureTarget = null;
  const onGesture = (e) => {
    const t = e?.target ?? {};
    gestureTarget = { app: t.app ?? null, bundleId: t.bundleId ?? null, windowId: t.windowId ?? null, bounds: t.bounds ?? null };
  };
  nativeHelper.on("gesture", onGesture);
  const realTrigger = appshots.trigger.bind(appshots);
  try {
    out.enable = await appshots.setEnabled(true);
    out.commandCommand = await appshots.setCommandCommand(true);
    out.watching = appshots.watching;
    out.watchError = appshots.watchError;
    if (!appshots.watching) return out;
    console.error(`[probe] Press both Command keys together within ${Math.round(waitMs / 1000)} s.`);
    const started = Date.now();
    const gesture = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), waitMs);
      appshots.trigger = async (o) => {
        const r = await realTrigger(o);
        if (o?.source === "gesture") {
          clearTimeout(timer);
          resolve(r);
        }
        return r;
      };
    });
    appshots.trigger = realTrigger;
    if (!gesture) {
      out.gesture = "timed-out";
      return out;
    }
    out.gestureAfterMs = Date.now() - started;
    out.shots.push(shot("command-command", gesture, gestureTarget));
    out.quickChatOpen = composer.isVisible();
    out.previousApp = composer.previousApp ?? null;
    // The ⌃⌥A path, with Quick Chat open: it should pick the app you were in, not Quick Chat.
    // (Headless test windows never take focus, so previousApp stays null and the app in front is
    // still yours.)
    out.shots.push(shot("shortcut", await appshots.trigger({ source: "shortcut" }), null));
    return out;
  } finally {
    appshots.trigger = realTrigger;
    appshots.composer.send = realSend;
    nativeHelper.off("gesture", onGesture);
    composer.hide({ restoreFocus: false });
  }
}

app.on("will-quit", () => {
  updater?.stop();
  composer?.close();
  shortcutManager?.stop();
  globalShortcut.unregisterAll();
  tracker?.stop();
  t3?.stop();
  codexRead?.stop();
  frontApp?.stop();
  hooks?.stop();
  nativeHelper.stop();
  for (const s of [settingsStore, gameStore, usageStore, uiStore]) s?.flush();
});
