"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const load = () => import("../scripts/lib/package-policy.mjs");

test("only the runtime files ship", async () => {
  const { shouldIgnore } = await load();
  for (const f of ["/package.json", "/src", "/src/main", "/src/main/main.js", "/data/pokedex.json", "/assets", "/assets/hook.sh", "/assets/hook.ps1", "/assets/icon.ico", "/scripts", "/scripts/install-win.ps1", "/src/main/update/applier.js", "/src/main/update/apply-win.ps1"]) assert.equal(shouldIgnore(f), false, f);
  for (const f of ["/README.md", "/test", "/test/game.test.js", "/scripts/release.mjs", "/scripts/install-app.mjs", "/scripts/lib/local-signing.mjs", "/dist", "/node_modules", "/node_modules/electron", "/assets/icon-1024.png", "/.gitignore", "/package-lock.json", "/notes.txt"]) assert.equal(shouldIgnore(f), true, f);
});

test("credentials and local files never ship, even inside src/", async () => {
  const { shouldIgnore, deniedReason } = await load();
  for (const f of ["/.env", "/src/.env", "/src/.env.local", "/src/main/.npmrc", "/src/id_ed25519", "/src/key.pem", "/src/cert.p12", "/data/tokens.json", "/src/credentials", "/src/.DS_Store", "/src/.git/config", "/src/.vscode/settings.json", "/src/debug.log", "/data/save.sqlite", "/src/settings.json.pokepets-backup-123"]) {
    assert.equal(shouldIgnore(f), true, f);
    assert.ok(deniedReason(f), f);
  }
  // Code that merely has these words in its name is fine.
  for (const f of ["/src/main/auth.js", "/src/main/token.js", "/src/main/keys.js", "/src/main/environment.js"]) assert.equal(shouldIgnore(f), false, f);
});

test("secret scanner", async () => {
  const { secretsIn } = await load();
  assert.equal(secretsIn("const x = 1; // token handling").length, 0);
  assert.equal(secretsIn(`gh ${"ghp_" + "a".repeat(36)}`).length, 1);
  assert.equal(secretsIn(`${"github_pat_" + "A1_".repeat(20)}`).length, 1);
  assert.equal(secretsIn(`key=${"sk-ant-" + "x".repeat(40)}`).length, 1);
  assert.equal(secretsIn("AKIAABCDEFGHIJKLMNOP").length, 1);
  assert.equal(secretsIn("-----BEGIN OPENSSH PRIVATE KEY-----").length, 1);
});

test("the package audit wants exactly the tracked, allowed files", async () => {
  const { auditPackage } = await load();
  const tracked = ["/package.json", "/src/a.js", "/README.md", "/test/x.test.js"];
  assert.deepEqual(auditPackage(["/package.json", "/src/a.js"], tracked), []);
  assert.match(auditPackage(["/package.json"], tracked).join(), /src\/a\.js is missing/);
  assert.match(auditPackage(["/package.json", "/src/a.js", "/src/local.js"], tracked).join(), /local\.js isn't a tracked/);
  assert.match(auditPackage(["/package.json", "/src/a.js", "/src/.env"], tracked).join(), /\.env must not ship/);
});

test("this repo's tracked files have nothing denied in the shipped folders", async () => {
  const { shouldIgnore, deniedReason } = await load();
  const tracked = execFileSync("git", ["ls-files"], { cwd: path.join(__dirname, ".."), encoding: "utf8" }).split("\n").filter(Boolean).map((f) => `/${f}`);
  const shipped = tracked.filter((f) => !shouldIgnore(f));
  assert.ok(shipped.includes("/src/main/main.js") && shipped.includes("/assets/hook.sh") && shipped.includes("/data/pokedex.json"));
  assert.deepEqual(shipped.filter((f) => !/^\/(package\.json|src\/|data\/|assets\/(?:hook\.(?:sh|ps1)|icon\.ico)$|scripts\/install-win\.ps1$)/.test(f)), []);
  // The updater's files ship with the app.
  for (const f of ["/src/main/update/applier.js", "/src/main/update/install-core.js", "/src/main/update/mac-install.js", "/src/main/update/semver.js", "/src/main/update/apply-win.ps1", "/scripts/install-win.ps1"]) assert.ok(shipped.includes(f), f);
  assert.deepEqual(tracked.filter((f) => /^\/(src|data)\//.test(f) && deniedReason(f)), []);
});
