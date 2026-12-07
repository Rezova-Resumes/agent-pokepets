"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveProfile } = require("../src/main/profile");
const hooksInstall = require("../src/main/hooks-install");

const home = "/Users/me";
const appData = "/Users/me/Library/Application Support";

test("installed app keeps today's paths and manages hooks", () => {
  const p = resolveProfile({ packaged: true, home, appData });
  assert.equal(p.dev, false);
  assert.equal(p.appName, "Agent PokePets");
  assert.equal(p.dataDir, `${appData}/Agent PokePets`);
  assert.equal(p.appDir, `${home}/.agent-pokepets`);
  assert.equal(p.port, 47621);
  assert.deepEqual([p.manageHooks, p.manageLoginItem, p.writeHookScript], [true, true, true]);
});

test("npm start uses its own name, data, hook dir and port, and leaves hooks alone", () => {
  const p = resolveProfile({ packaged: false, home, appData });
  assert.equal(p.appName, "Agent PokePets Dev"); // also keys Electron's Keychain item
  assert.equal(p.dataDir, `${appData}/Agent PokePets Dev`);
  assert.equal(p.appDir, `${home}/.agent-pokepets-dev`);
  assert.equal(p.port, 47622);
  assert.deepEqual([p.manageHooks, p.manageLoginItem, p.writeHookScript], [false, false, false]);
  const prod = resolveProfile({ packaged: true, home, appData });
  for (const k of ["appName", "dataDir", "appDir", "port", "clientName"]) assert.notEqual(p[k], prod[k], k);
});

test("a custom data dir keeps everything inside it, with a random port", () => {
  for (const packaged of [true, false]) {
    const p = resolveProfile({ packaged, env: { POKEPETS_DATA_DIR: "/tmp/pp" }, home, appData });
    assert.equal(p.dataDir, "/tmp/pp");
    assert.equal(p.appDir, "/tmp/pp/app-dir");
    assert.equal(p.port, 0);
    assert.equal(p.manageHooks, false); // even a packaged build: it's a throwaway run
    assert.equal(p.manageLoginItem, false);
  }
});

test("a dev build refuses the installed app's data dir", () => {
  assert.throws(() => resolveProfile({ packaged: false, env: { POKEPETS_DATA_DIR: `${appData}/Agent PokePets/` }, home, appData }), /installed app's data/);
});

test("ensureAppDir for another profile writes only its own dir and no hook script", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-appdir-"));
  const target = path.join(dir, "dev");
  const { token, port } = hooksInstall.ensureAppDir({ dir: target, port: 47622, writeScript: false });
  assert.equal(port, 47622);
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.deepEqual(fs.readdirSync(target).sort(), ["port", "token"]);
  assert.equal(fs.statSync(path.join(target, "token")).mode & 0o777, 0o600);
  hooksInstall.writePort(target, 51234);
  assert.equal(fs.readFileSync(path.join(target, "port"), "utf8"), "51234");
  // A second call keeps the token.
  assert.equal(hooksInstall.ensureAppDir({ dir: target, port: 47622, writeScript: false }).token, token);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("hook source reports the real port when asked for a random one", async () => {
  const { HookSource } = require("../src/main/sources/hooks");
  const h = new HookSource({ port: 0, token: "t" });
  const port = await new Promise((resolve) => {
    h.on("listening", resolve);
    h.start();
  });
  assert.ok(port > 0);
  assert.equal(h.port, port);
  h.stop();
});
