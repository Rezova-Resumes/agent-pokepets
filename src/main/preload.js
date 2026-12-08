"use strict";
const { contextBridge, ipcRenderer } = require("electron");

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

contextBridge.exposeInMainWorld("pokepets", {
  platform: process.platform,
  state: () => call("state"),
  pokedex: () => call("pokedex"),
  sprite: (id, opts) => call("sprite", id, opts),
  pmdAnim: (id, anim, opts) => call("pmd-anim", id, anim, opts),
  openSession: (id) => call("open-session", id),
  dismissSession: (id) => call("dismiss-session", id),
  clearFinished: () => call("clear-finished"),
  chooseStarter: (id) => call("choose-starter", id),
  equip: (uid) => call("equip", uid),
  evolve: (uid, target) => call("evolve", uid, target),
  updatePet: (uid, patch) => call("update-pet", uid, patch),
  setForm: (uid, formId) => call("set-form", uid, formId),
  chooseEncounter: (id, speciesId) => call("choose-encounter", id, speciesId),
  petMenu: () => call("pet-menu"),
  setSettings: (patch) => call("set-settings", patch),
  setShortcut: (id, patch) => call("set-shortcut", id, patch),
  recordShortcut: (on) => call("record-shortcut", on),
  t3Connect: () => call("t3-connect"),
  t3CancelConnect: () => call("t3-cancel-connect"),
  t3Disconnect: () => call("t3-disconnect"),
  installHooks: (opts) => call("install-hooks", opts),
  uninstallHooks: (opts) => call("uninstall-hooks", opts),
  togglePanel: (tab) => call("toggle-panel", tab),
  hidePanel: () => call("hide-panel"),
  setPetVisible: (v) => call("set-pet-visible", v),
  debugAddTokens: (n) => call("debug-add-tokens", n),
  debugShortcuts: () => call("debug-shortcuts"),
  debugLoginItemCalls: () => call("debug-login-item-calls"),
  debugCursor: (pt) => call("debug-cursor", pt),
  debugSafeStorage: (op, value) => call("debug-safe-storage", op, value),
  debugQuickChat: (op, arg) => call("debug-quick-chat", op, arg),
  appshots: () => call("appshots-status"),
  setAppshots: (patch) => call("set-appshots", patch),
  openPrivacySettings: (kind) => call("open-privacy-settings", kind),
  revealAppBundle: () => call("reveal-app-bundle"),
  debugAppshots: (op, arg) => call("debug-appshots", op, arg),
  petHover: (over) => ipcRenderer.send("pet-hover", over),
  petDragStart: () => ipcRenderer.send("pet-drag-start"),
  petDragEnd: (what) => ipcRenderer.send("pet-drag-end", what),
  onState: (fn) => ipcRenderer.on("state", (_e, v) => fn(v)),
  onGameEvent: (fn) => ipcRenderer.on("game-event", (_e, v) => fn(v)),
  onPanelTab: (fn) => ipcRenderer.on("panel-tab", (_e, v) => fn(v)),
  onPetLayout: (fn) => ipcRenderer.on("pet-layout", (_e, v) => fn(v)),
  onPetLayoutShown: (fn) => ipcRenderer.on("pet-layout-shown", () => fn()),
  petLayoutReady: () => ipcRenderer.send("pet-layout-ready"),
  onPetDrag: (fn) => ipcRenderer.on("pet-drag", (_e, v) => fn(v)),
});
