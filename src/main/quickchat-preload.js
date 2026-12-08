"use strict";
// The Quick Chat window's bridge. It can only read composer state and submit choices; the main
// process checks every value against what T3 returned before sending anything.
const { contextBridge, ipcRenderer } = require("electron");

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

contextBridge.exposeInMainWorld("quickChat", {
  load: (opts) => call("qc-load", opts),
  unlock: () => call("qc-unlock"),
  threads: (projectId, opts) => call("qc-threads", projectId, opts),
  remember: (choice) => call("qc-remember", choice),
  setDraft: (text) => ipcRenderer.send("qc-draft", String(text ?? "")),
  submit: (choice) => call("qc-submit", choice),
  dismiss: () => call("qc-dismiss"),
  resize: (height) => ipcRenderer.send("qc-resize", Number(height)),
  openSettings: () => call("qc-open-settings"),
  openT3: () => call("qc-open-t3"),
  onOpen: (fn) => ipcRenderer.on("qc-open", () => fn()),
  onFocus: (fn) => ipcRenderer.on("qc-focus", () => fn()),
  onConnection: (fn) => ipcRenderer.on("qc-connection", (_e, v) => fn(v)),
  onPlace: (fn) => ipcRenderer.on("qc-place", (_e, v) => fn(v)),
  onHidden: (fn) => ipcRenderer.on("qc-hidden", () => fn()),
  pickImages: () => call("qc-pick-images"),
  // Appshots: { key, phase: "pending", app } then { key, phase: "done", name, bytes } or { key, phase: "error", error }.
  onAppshot: (fn) => ipcRenderer.on("qc-appshot", (_e, v) => fn(v)),
});
