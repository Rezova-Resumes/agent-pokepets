"use strict";
// Staged installs (scripts/lib/install-core.mjs) with plain folders standing in for apps: the
// previous app is kept, a failed swap puts it back, and rollback restores it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const load = () => import("../scripts/lib/install-core.mjs");
const ID = "com.osirispatience.agent-pokepets";

/** A fake app: a folder whose version file stands in for Info.plist and the signature. */
function makeApp(dir, version, { bundleId = ID, extra = "" } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ version, bundleId, extra }));
  return dir;
}
const read = (app) => JSON.parse(fs.readFileSync(path.join(app, "meta.json"), "utf8"));
const facts = (app) => {
  const m = read(app);
  return { version: m.version, bundleId: m.bundleId, cdhash: `${m.version}-${m.extra}` };
};

function setup(t, { installed = "0.1.0" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-install-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const apps = path.join(root, "Applications");
  fs.mkdirSync(apps);
  const target = path.join(apps, "Agent PokePets.app");
  if (installed) makeApp(target, installed);
  const source = makeApp(path.join(root, "dist/Agent PokePets.app"), "0.2.0");
  const events = [];
  let alive = [4707];
  const deps = {
    target,
    source,
    backupRoot: path.join(root, "Backups"),
    id: "20261207-150000",
    validate: (app) => {
      events.push(`validate ${path.relative(root, app)}`);
      return facts(app);
    },
    describe: (app) => facts(app),
    copy: (a, b) => fs.cpSync(a, b, { recursive: true }),
    running: () => alive,
    quit: (pids) => {
      events.push(`quit ${pids}`);
      alive = [];
      return true;
    },
    pauseWake: () => {
      events.push("pause wake");
      return () => events.push("resume wake");
    },
    backupData: (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "game.json"), "{}");
      events.push("backup data");
      return { files: 1 };
    },
  };
  return { root, target, source, deps, events, setAlive: (a) => (alive = a) };
}

test("install stages, quits, backs up, keeps the previous app and swaps in the new one", async (t) => {
  const { install, PREVIOUS, backups } = await load();
  const { target, deps, events } = setup(t);
  const r = await install(deps);
  assert.equal(read(target).version, "0.2.0");
  assert.equal(r.previous.version, "0.1.0");
  assert.equal(read(path.join(r.backupDir, PREVIOUS)).version, "0.1.0");
  assert.ok(fs.existsSync(path.join(r.backupDir, "data/game.json")));
  assert.deepEqual(r.quit, [4707]);
  // Order: check the source and the staged copy before quitting; quit before backing up data and swapping.
  assert.deepEqual(events, [
    "validate dist/Agent PokePets.app",
    "validate Applications/.pokepets-install-20261207-150000/Agent PokePets.app",
    "pause wake",
    "quit 4707",
    "backup data",
    "validate Applications/Agent PokePets.app",
    "resume wake",
  ]);
  // No staging folder is left behind; the manifest records every step.
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ["Agent PokePets.app"]);
  const [b] = backups(deps.backupRoot);
  assert.equal(b.state, "installed");
  assert.deepEqual(b.steps.map((s) => s.state), ["started", "staged", "quit", "data-backed-up", "swapping", "previous-moved", "installed"]);
  assert.equal(fs.statSync(r.backupDir).mode & 0o777, 0o700);
});

test("a successful install keeps only its own backup; older ones are deleted", async (t) => {
  const { install, backups, MANIFEST } = await load();
  const { root, deps } = setup(t);
  const old = (id, state) => {
    const dir = path.join(deps.backupRoot, id);
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ id, state, steps: [] }));
    return dir;
  };
  old("20261101-090000", "installed");
  old("20261201-090000", "rolled-back");
  // Not ours: no manifest, a stray file, and a symlink to a folder outside that must survive.
  fs.mkdirSync(path.join(deps.backupRoot, "notes"));
  fs.writeFileSync(path.join(deps.backupRoot, "README.txt"), "mine");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, MANIFEST), "{}");
  fs.symlinkSync(outside, path.join(deps.backupRoot, "20261202-090000"));
  const r = await install(deps);
  assert.deepEqual(r.pruned.sort(), ["20261101-090000", "20261201-090000"]);
  assert.deepEqual(backups(deps.backupRoot).map((b) => b.id), ["20261207-150000"]);
  assert.deepEqual(fs.readdirSync(deps.backupRoot).sort(), ["20261202-090000", "20261207-150000", "README.txt", "notes"]);
  assert.ok(fs.existsSync(path.join(outside, MANIFEST)), "a symlinked folder isn't followed");
});

test("a failed install deletes no backups", async (t) => {
  const { install, MANIFEST } = await load();
  const { target, deps } = setup(t);
  const dir = path.join(deps.backupRoot, "20261101-090000");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ id: "20261101-090000", state: "installed", steps: [] }));
  const validate = deps.validate;
  deps.validate = (app) => {
    if (app === target) throw new Error("bad signature after the move");
    return validate(app);
  };
  await assert.rejects(install(deps), /bad signature/);
  assert.ok(fs.existsSync(path.join(dir, MANIFEST)));
});

test("pruneBackups without keep keeps the newest", async (t) => {
  const { pruneBackups, MANIFEST } = await load();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-prune-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const id of ["20261101-090000", "20261203-090000", "20261202-090000"]) {
    fs.mkdirSync(path.join(root, id));
    fs.writeFileSync(path.join(root, id, MANIFEST), "{}");
  }
  assert.deepEqual(pruneBackups(root).sort(), ["20261101-090000", "20261202-090000"]);
  assert.deepEqual(fs.readdirSync(root), ["20261203-090000"]);
  assert.deepEqual(pruneBackups(path.join(root, "missing")), []);
});

test("a full disk while recording the move still puts the previous app back", async (t) => {
  const { install, backups } = await load();
  const { root, target, deps } = setup(t);
  // Fail the manifest write right after the previous app was moved out (ENOSPC).
  const real = fs.writeFileSync;
  t.after(() => (fs.writeFileSync = real));
  let failed = false;
  fs.writeFileSync = function (file, data, ...rest) {
    if (!failed && String(file).endsWith("install.json.tmp") && String(data).includes('"previous-moved"')) {
      failed = true; // once: the disk frees up in time to record the rollback
      const err = new Error("ENOSPC: no space left on device");
      err.code = "ENOSPC";
      throw err;
    }
    return real.call(this, file, data, ...rest);
  };
  await assert.rejects(install(deps), /ENOSPC/);
  fs.writeFileSync = real;
  assert.equal(read(target).version, "0.1.0", "the previous app is back in place");
  assert.deepEqual(fs.readdirSync(path.join(root, "Applications")), ["Agent PokePets.app"]);
  assert.equal(backups(deps.backupRoot)[0].state, "rolled-back");
});

test("an installer that died mid-swap is undone by the next install", async (t) => {
  const { install, backups, PREVIOUS, MANIFEST } = await load();
  const { root, target, deps } = setup(t);
  // What a killed installer leaves: the previous app moved into its backup, nothing in place.
  const dead = path.join(deps.backupRoot, "20261206-120000");
  fs.mkdirSync(dead, { recursive: true });
  fs.renameSync(target, path.join(dead, PREVIOUS));
  fs.writeFileSync(path.join(dead, MANIFEST), JSON.stringify({ id: "20261206-120000", state: "previous-moved", steps: [] }));
  const logs = [];
  const r = await install({ ...deps, log: (m) => logs.push(m) });
  assert.ok(logs.some((m) => /didn't finish; put the previous app back first/.test(m)));
  assert.equal(r.previous.version, "0.1.0", "the recovered app is what got replaced and backed up");
  assert.equal(read(target).version, "0.2.0");
  assert.equal(read(path.join(r.backupDir, PREVIOUS)).version, "0.1.0");
  assert.deepEqual(backups(deps.backupRoot).map((b) => b.id), ["20261207-150000"], "the old backup is pruned after success");
  assert.deepEqual(fs.readdirSync(path.join(root, "Applications")), ["Agent PokePets.app"]);
});

test("a second install of the same target waits its turn; a dead installer's lock is ignored", async (t) => {
  const { install, LOCK } = await load();
  const { target, deps } = setup(t);
  const lock = path.join(path.dirname(target), LOCK);
  // A live installer (this test process) holds it.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: "now" }));
  await assert.rejects(install(deps), /Another install of Agent PokePets.app is running/);
  assert.equal(read(target).version, "0.1.0");
  // A lock from a process that's gone doesn't block.
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: "then" }));
  await install(deps);
  assert.equal(read(target).version, "0.2.0");
  assert.equal(fs.existsSync(lock), false, "released afterwards");
});

test("a failed check of the installed app puts the previous one back", async (t) => {
  const { install, backups } = await load();
  const { root, target, deps } = setup(t);
  const validate = deps.validate;
  deps.validate = (app) => {
    if (app === target) throw new Error("bad signature after the move");
    return validate(app);
  };
  await assert.rejects(install(deps), /bad signature after the move/);
  assert.equal(read(target).version, "0.1.0");
  const [b] = backups(deps.backupRoot);
  assert.equal(b.state, "rolled-back");
  assert.ok(fs.existsSync(path.join(b.dir, "rejected.app-backup")));
  assert.deepEqual(fs.readdirSync(path.join(root, "Applications")), ["Agent PokePets.app"]);
});

test("nothing changes if the app won't quit, the staged copy differs, or it's a downgrade", async (t) => {
  const { install } = await load();
  {
    const { target, deps } = setup(t);
    deps.quit = () => false;
    await assert.rejects(install(deps), /didn't quit, so nothing was changed/);
    assert.equal(read(target).version, "0.1.0");
  }
  {
    const { target, deps } = setup(t);
    deps.copy = (a, b) => {
      fs.cpSync(a, b, { recursive: true });
      makeApp(b, "0.2.0", { extra: "tampered" });
    };
    await assert.rejects(install(deps), /staged copy differs/);
    assert.equal(read(target).version, "0.1.0");
  }
  {
    const { target, deps } = setup(t, { installed: "0.3.0" });
    await assert.rejects(install(deps), /older than the installed 0\.3\.0/);
    assert.equal(read(target).version, "0.3.0");
    assert.equal((await install({ ...deps, allowDowngrade: true })).installed.version, "0.2.0");
  }
});

test("upgradeProblems refuses another bundle id and non-release versions", async () => {
  const { upgradeProblems } = await load();
  assert.deepEqual(upgradeProblems({ version: "0.2.0", bundleId: ID }, { version: "0.1.0", bundleId: ID }), []);
  assert.deepEqual(upgradeProblems({ version: "0.2.0", bundleId: ID }, null), []);
  assert.match(upgradeProblems({ version: "0.2.0", bundleId: ID }, { version: "0.1.0", bundleId: `${ID}.dev` }).join(), /installed app is .*\.dev/);
  assert.match(upgradeProblems({ version: "banana", bundleId: ID }, null).join(), /isn't a release version/);
});

test("a first install has no previous app; rollback restores the previous app and keeps the replaced one", async (t) => {
  const { install, rollback, backups, PREVIOUS } = await load();
  {
    const { target, deps } = setup(t, { installed: null });
    const r = await install(deps);
    assert.equal(r.previous, null);
    assert.equal(read(target).version, "0.2.0");
    assert.equal(fs.existsSync(path.join(r.backupDir, PREVIOUS)), false);
  }
  const { target, deps, setAlive } = setup(t);
  const r = await install(deps);
  setAlive([5000]);
  const quits = [];
  const rb = await rollback({ ...deps, quit: (p) => (quits.push(p), true), id: undefined });
  assert.equal(rb.id, r.id);
  assert.deepEqual(quits, [[5000]]);
  assert.equal(read(target).version, "0.1.0");
  assert.equal(read(rb.replaced).version, "0.2.0");
  assert.equal(backups(deps.backupRoot)[0].state, "rolled-back");
  await assert.rejects(rollback({ ...deps, id: r.id }), /has no previous app/);
});
