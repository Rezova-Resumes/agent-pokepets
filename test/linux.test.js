"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { openSessionDestination } = require("../src/main/session-destination");
const { CredentialStore } = require("../src/main/t3/credentials");

test("Linux hands off T3 URLs and falls back to the project for app-only destinations", async () => {
  const opened = [];
  const deps = {
    platform: "linux",
    openApp: async () => opened.push("macOS"),
    shell: {
      openExternal: async (url) => opened.push(url),
      openPath: async (folder) => { opened.push(folder); return ""; },
    },
  };
  const url = "t3code://threads/env/thread";
  await openSessionDestination({ open: { kind: "url", url } }, deps);
  await openSessionDestination({ open: { kind: "app", bundleId: "com.apple.Terminal" }, cwd: __dirname }, deps);
  assert.deepEqual(opened, [url, __dirname]);
});

test("Linux sign-in requires a keyring even when Electron reports encryption available", () => {
  for (const backend of ["basic_text", "unknown", "gnome_libsecret", "kwallet6"]) {
    const cipher = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => backend };
    const store = new CredentialStore({ platform: "linux", cipher });
    const allowed = backend === "gnome_libsecret" || backend === "kwallet6";
    assert.equal(store.canEncrypt(), allowed);
    if (!allowed) assert.throws(() => store.save({}), /keyring/);
  }
});
