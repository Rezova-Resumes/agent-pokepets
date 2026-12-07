"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveProfile, realPath, overlaps } = require("../src/main/profile");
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
  const dir = path.join(os.tmpdir(), "pp-custom-x");
  for (const packaged of [true, false]) {
    const p = resolveProfile({ packaged, env: { POKEPETS_DATA_DIR: dir }, home, appData });
    assert.equal(p.kind, "custom");
    assert.equal(p.dataDir, realPath(dir)); // /var/folders/… → /private/var/folders/…
    assert.equal(p.appDir, path.join(realPath(dir), "app-dir"));
    assert.equal(p.port, 0);
    assert.equal(p.manageHooks, false); // even a packaged build: it's a throwaway run
    assert.equal(p.manageLoginItem, false);
    assert.equal(p.appName, packaged ? "Agent PokePets Test" : "Agent PokePets Dev");
  }
});

test("the signed dev app has its own name, data, hook dir, port and credentials, and counts as development", () => {
  const p = resolveProfile({ packaged: true, channel: "devapp", home, appData });
  assert.equal(p.kind, "devapp");
  assert.equal(p.dev, true); // shortcuts start off and use the dev settings key
  assert.equal(p.appName, "Agent PokePets Dev App"); // its own Keychain item, tied to its own signature
  assert.equal(p.dataDir, `${appData}/Agent PokePets Dev App`);
  assert.equal(p.appDir, `${home}/.agent-pokepets-devapp`);
  assert.equal(p.port, 47623);
  assert.equal(p.credentialService, "com.osirispatience.agent-pokepets.devapp");
  assert.deepEqual([p.manageHooks, p.manageLoginItem, p.writeHookScript], [false, false, false]);
  const others = [resolveProfile({ packaged: true, home, appData }), resolveProfile({ packaged: false, home, appData })];
  for (const o of others) for (const k of ["appName", "dataDir", "appDir", "port", "credentialService"]) assert.notEqual(p[k], o[k], `${o.kind} ${k}`);
  // With a throwaway folder it keeps its own name, so it never uses another build's Keychain item.
  const t = resolveProfile({ packaged: true, channel: "devapp", env: { POKEPETS_DATA_DIR: "/tmp/pp-devapp" }, home, appData });
  assert.equal(t.kind, "custom");
  assert.equal(t.appName, "Agent PokePets Dev App");
  assert.equal(t.manageHooks, false);
  // It can't point at the installed app's folders either.
  assert.throws(() => resolveProfile({ packaged: true, channel: "devapp", env: { POKEPETS_DATA_DIR: `${appData}/Agent PokePets` }, home, appData }), /overlaps the installed app/);
});

test("the dev channel only counts in a packaged build, and only the known value", () => {
  assert.equal(resolveProfile({ packaged: false, channel: "devapp", home, appData }).kind, "dev");
  assert.equal(resolveProfile({ packaged: true, channel: "something-else", home, appData }).kind, "prod");
  assert.equal(resolveProfile({ packaged: true, channel: null, home, appData }).kind, "prod");
});

test("every profile has its own credential service; throwaway dirs get one each", () => {
  const prod = resolveProfile({ packaged: true, home, appData });
  const dev = resolveProfile({ packaged: false, home, appData });
  const a = resolveProfile({ packaged: true, env: { POKEPETS_DATA_DIR: "/tmp/pp-a" }, home, appData });
  const b = resolveProfile({ packaged: true, env: { POKEPETS_DATA_DIR: "/tmp/pp-b" }, home, appData });
  const names = [prod, dev, a, b].map((p) => p.credentialService);
  assert.equal(new Set(names).size, 4, names.join(" "));
  assert.equal(prod.credentialService, "com.osirispatience.agent-pokepets.prod");
  // A packaged throwaway run doesn't share the installed app's name, which keys Electron's Keychain item.
  assert.notEqual(a.appName, prod.appName);
});

test("development profiles refuse the installed app's folders, however they're spelled", () => {
  const prodData = `${appData}/Agent PokePets`;
  for (const [packaged, dir] of [
    [false, prodData],
    [false, `${prodData}/`],
    [false, `${appData}/x/../Agent PokePets`],
    [false, `${prodData}/sub`], // inside it
    [false, appData], // contains it
    [false, `${home}/.agent-pokepets`], // the hook folder
    [true, prodData], // a packaged throwaway run too
  ]) {
    assert.throws(() => resolveProfile({ packaged, env: { POKEPETS_DATA_DIR: dir }, home, appData }), /overlaps the installed app/, dir);
  }
});

test("symbolic links to the installed app's folders are refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-link-"));
  const fakeHome = path.join(root, "home");
  const fakeAppData = path.join(fakeHome, "Library/Application Support");
  fs.mkdirSync(path.join(fakeAppData, "Agent PokePets"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".agent-pokepets"));
  fs.symlinkSync(path.join(fakeAppData, "Agent PokePets"), path.join(root, "data-link"));
  fs.symlinkSync(path.join(fakeHome, ".agent-pokepets"), path.join(root, "hooks-link"));
  fs.symlinkSync(fakeAppData, path.join(root, "parent-link"));
  for (const dir of ["data-link", "hooks-link", "parent-link/Agent PokePets", "data-link/not-yet-created"]) {
    assert.throws(
      () => resolveProfile({ packaged: false, env: { POKEPETS_DATA_DIR: path.join(root, dir) }, home: fakeHome, appData: fakeAppData }),
      /overlaps the installed app/,
      dir,
    );
  }
  // The dev default folder being a symlink to production is refused too.
  fs.symlinkSync(path.join(fakeAppData, "Agent PokePets"), path.join(fakeAppData, "Agent PokePets Dev"));
  assert.throws(() => resolveProfile({ packaged: false, home: fakeHome, appData: fakeAppData }), /overlaps the installed app/);
  // A real separate folder is fine.
  assert.doesNotThrow(() => resolveProfile({ packaged: false, env: { POKEPETS_DATA_DIR: path.join(root, "own") }, home: fakeHome, appData: fakeAppData }));
  fs.rmSync(root, { recursive: true, force: true });
});

test("realPath and overlaps", () => {
  assert.equal(realPath("/definitely/not/here"), "/definitely/not/here");
  assert.ok(overlaps("/a/b", "/a/b"));
  assert.ok(overlaps("/a/b", "/a/b/c"));
  assert.ok(overlaps("/a/b/c", "/a/b"));
  assert.ok(!overlaps("/a/b", "/a/bc"));
  assert.ok(!overlaps("/a/b", "/a/c"));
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
