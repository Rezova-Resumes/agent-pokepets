"use strict";
// The macOS update swap. The app copies this file (and the three it needs) into
// <data folder>/updates/applier/, writes job.json beside it, starts
//
//   ELECTRON_RUN_AS_NODE=1 "<app>/Contents/MacOS/Agent PokePets" applier.js job.json
//
// detached, and quits. This then:
//   1. waits for the app's pid to exit (never signals it; gives up after 2 minutes, changing nothing)
//   2. runs install-core's staged install, the same one scripts/install-app.mjs runs: checks the
//      new app against the running app's designated requirement, stages it next to the app,
//      pauses "Wake with agents", backs up the data and hook configs, swaps, and rolls back if
//      anything fails
//   3. writes last-apply.json for the app to read at its next launch
//   4. reopens whichever app is in place, if the user chose "Restart to update"
// Everything it needs is required up front, so moving the old app (and this binary) into the
// backup can't break it halfway.

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { install } = require("./install-core");
const mac = require("./mac-install");

// The same rule as platform-mac.js's inApplications; kept here so the applier needs no more files.
function inApplications(bundle, home) {
  const parent = path.dirname(bundle);
  const dirs = ["/Applications", path.join(home, "Applications")];
  if (dirs.some((d) => d.toLowerCase() === parent.toLowerCase())) return true;
  let st;
  try {
    st = fs.statSync(parent);
  } catch {
    return false;
  }
  return dirs.some((d) => {
    try {
      const x = fs.statSync(d);
      return x.dev === st.dev && x.ino === st.ino;
    } catch {
      return false;
    }
  });
}

const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

function writeResult(file, result) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(result, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

async function reopen(job) {
  if (job.launchEnv) {
    // A test profile: start the binary directly, with its throwaway profile's environment.
    const child = spawn(path.join(job.target, "Contents/MacOS", job.expect.appName), job.launchArgs ?? [], { env: job.launchEnv, detached: true, stdio: "ignore" });
    child.unref();
  } else {
    await mac.openApp(job.target);
  }
}

async function main(jobFile) {
  const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  const result = { version: job.version, ok: false };
  log(`update to ${job.version}: waiting for pid ${job.pid} to quit`);
  try {
    if (!(await mac.waitForExit([job.pid], 120_000))) throw new Error("Agent PokePets didn't quit, so nothing was changed.");
    // A test profile never replaces an app in /Applications or ~/Applications, checked on disk
    // again here (not by spelling) in case the job and the app disagree.
    if (job.test && inApplications(job.target, job.data.home)) throw new Error("Test profiles never update the installed app.");
    const exe = path.join(job.target, "Contents/MacOS", job.expect.appName);
    const r = await install({
      source: job.source,
      target: job.target,
      backupRoot: job.backupRoot,
      validate: (app) => mac.checkApp(app, job.expect),
      describe: (app) => mac.describe(app),
      copy: (a, b) => mac.run("/usr/bin/ditto", [a, b]),
      // Normally nothing: the app already quit. A hook may have woken it again meanwhile.
      // This process runs the same binary, so it's left out.
      running: async () => (await mac.runningPids(exe)).filter((p) => p !== process.pid),
      quit: (pids) => mac.quitPids(pids),
      pauseWake: () => mac.pauseWake(job.data.hookDir),
      backupData: (dest) => mac.backupData(dest, job.data),
      log,
    });
    Object.assign(result, { ok: true, id: r.id, backupDir: r.backupDir, previous: r.previous?.version ?? null });
    log(`installed ${job.version}; backup ${r.backupDir}`);
  } catch (err) {
    result.error = err.message;
    log(`update failed: ${err.message}`);
  }
  result.at = new Date().toISOString();
  try {
    writeResult(job.resultFile, result);
  } catch (err) {
    log(`couldn't write the result: ${err.message}`);
  }
  if (job.relaunch && fs.existsSync(job.target)) {
    try {
      await reopen(job);
      log("reopened");
    } catch (err) {
      log(`couldn't reopen: ${err.message}`);
    }
  }
}

if (require.main === module) {
  main(process.argv[2]).then(
    () => process.exit(0),
    (err) => {
      log(`applier crashed: ${err.stack || err.message}`);
      process.exit(1);
    },
  );
}

module.exports = { main, inApplications };
