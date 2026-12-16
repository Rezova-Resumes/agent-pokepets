"use strict";
// macOS updates: unpack a downloaded release zip, check it against the running app's own
// designated requirement, and hand the swap to applier.js, which runs after the app quits.

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const mac = require("./mac-install");
const installCore = require("./install-core");

const APPLIER_FILES = ["applier.js", "install-core.js", "mac-install.js", "semver.js"];
// Agents' hook configs kept in each backup, as scripts/install-app.mjs does.
const agentConfigs = (bundleId) => [".claude/settings.json", ".codex/hooks.json", ".codex/config.toml", ".gemini/config/hooks.json", ".copilot/hooks/agent-pokepets.json", ".cursor/hooks.json", ".kiro/hooks/agent-pokepets.json", ".config/opencode/plugins/agent-pokepets.js", ".junie/config.json", ".config/devin/config.json", ".cline/hooks", ".pi/agent/extensions/agent-pokepets.js", `Library/Preferences/${bundleId}.plist`];

/**
 * Whether `dir` is the same folder as one of `others`, by device and inode, so spelling (case on
 * a case-insensitive volume, symlinks, "..") can't make an Applications folder look different.
 */
function sameFolderAsAny(dir, others) {
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    return false;
  }
  return others.some((o) => {
    try {
      const x = fs.statSync(o);
      return x.dev === st.dev && x.ino === st.ino;
    } catch {
      return false;
    }
  });
}

/** True if `bundle` sits in /Applications or ~/Applications, however the path is spelled. */
function inApplications(bundle, home, sameFolder = sameFolderAsAny) {
  const dirs = ["/Applications", path.join(home, "Applications")];
  const parent = path.dirname(bundle);
  return dirs.some((d) => d.toLowerCase() === parent.toLowerCase()) || sameFolder(parent, dirs);
}

/**
 * Why the running app can't update itself in place, or null.
 *   bundle  the running .app; home  the user's home; test  a throwaway test profile
 *   writable(dir) → whether the app may create and rename things in `dir`
 *   sameFolder(dir, dirs) → whether dir is one of dirs on disk (default: by device and inode)
 */
function macTargetProblem({ bundle, home, test, writable, sameFolder = sameFolderAsAny }) {
  if (!bundle.endsWith(".app")) return "Not running from an app, so it can't update itself";
  if (bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/")) return "Move Agent PokePets to Applications to get updates";
  if (test && inApplications(bundle, home, sameFolder)) return "Test profiles never update the installed app";
  if (!writable(path.dirname(bundle))) return `Can't write to ${path.dirname(bundle)}; install updates by hand`;
  return null;
}

function writable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {object} o
 * @param {number} o.pid          this process
 * @param {string} o.execPath     the app's executable (runs the applier with ELECTRON_RUN_AS_NODE)
 * @param {string} o.updatesDir   <data folder>/updates
 * @param {object} o.profile      profile.js's profile: dataDir, appDir, manageHooks, kind
 * @param {boolean} o.test        a throwaway test profile (relaunches with launchEnv, not `open`)
 * @param {object} [o.launchEnv]  the environment (and launchArgs, the arguments) to reopen a test app with
 */
function macPlatform({ pid, execPath, updatesDir, profile, test = false, launchEnv = null, launchArgs = [], home = os.homedir(), bundleId = "com.osirispatience.agent-pokepets", appName = "Agent PokePets" }) {
  const bundle = path.resolve(execPath, "../../..");
  const backupRoot = test ? path.join(profile.dataDir, "install-backups") : path.join(home, "Library/Application Support/Agent PokePets Backups");
  let required = null;

  /** The running app's requirements, read once: a new build must satisfy them. */
  async function expectFor(version) {
    required ??= await mac.runningRequirements({ pid, bundle });
    return { bundleId, appName, version, ...required };
  }

  return {
    os: "darwin",
    arch: process.arch,
    bundle,
    problem: () => macTargetProblem({ bundle, home, test, writable }),
    /** Another installer (npm run install-app, or an earlier swap) holds this app's install lock. */
    busy: () => Boolean(installCore.lockHolder(bundle)),

    async prepare({ zip, dir, release }) {
      const app = await mac.unzipApp(zip, path.join(dir, "app"));
      await mac.checkApp(app, await expectFor(release.version));
      // The zip has served its purpose: the unpacked app is checked again before the swap.
      fs.rmSync(zip, { force: true });
      return { app, version: release.version };
    },

    async verify(staged) {
      if (!staged?.app || !fs.existsSync(staged.app)) throw new Error("The downloaded update is gone");
      await mac.checkApp(staged.app, await expectFor(staged.version));
    },

    /** Copies the applier out of app.asar (the app is about to be moved), writes its job and starts it detached. */
    apply(staged, { relaunch, version }) {
      if (!required) throw new Error("The update hasn't been verified");
      const work = path.join(updatesDir, "applier");
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true, mode: 0o700 });
      for (const f of APPLIER_FILES) fs.writeFileSync(path.join(work, f), fs.readFileSync(path.join(__dirname, f)), { mode: 0o600 });
      const job = {
        pid,
        version,
        source: staged.app,
        target: bundle,
        expect: { bundleId, appName, version, ...required },
        backupRoot,
        data: {
          dataDir: profile.dataDir,
          hookDir: profile.appDir,
          home,
          agentConfigs: profile.manageHooks ? agentConfigs(bundleId) : [],
          exclude: ["updates", "install-backups", "DevToolsActivePort", "SingletonLock", "SingletonSocket", "SingletonCookie"],
        },
        relaunch: Boolean(relaunch),
        test: Boolean(test),
        launchEnv: test ? launchEnv : null,
        launchArgs: test ? launchArgs : [],
        resultFile: path.join(updatesDir, "last-apply.json"),
      };
      const jobFile = path.join(work, "job.json");
      fs.writeFileSync(jobFile, JSON.stringify(job, null, 2), { mode: 0o600 });
      const logFd = fs.openSync(path.join(updatesDir, "apply.log"), "a", 0o600);
      try {
        const child = spawn(execPath, [path.join(work, "applier.js"), jobFile], {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: { ...mac.finderEnv(), ELECTRON_RUN_AS_NODE: "1" },
        });
        child.unref();
      } finally {
        fs.closeSync(logFd);
      }
    },
  };
}

module.exports = { macPlatform, macTargetProblem, inApplications, sameFolderAsAny, APPLIER_FILES };
