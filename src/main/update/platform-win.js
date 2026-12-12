"use strict";
// Windows updates. Builds aren't code-signed yet, so a download is trusted only because it
// matches the SHA256SUMS published with the same release, both fetched over https from GitHub.
// That's weaker than macOS, where the build must also be signed by whoever signed the running app.
//
// The swap runs in PowerShell, not in the app's own binary: Windows won't move a folder while a
// program inside it is running, and the app's binary lives in the folder being replaced.
// apply-win.ps1 waits for the app to quit, checks the kept zip against the hash SHA256SUMS gave
// it, unpacks it into a fresh folder, and installs that with the same scripts/install-win.ps1
// that `npm run install-app:win` uses (staged copy, verified, previous build kept, rolled back
// on failure), then reopens the app. So what gets installed is always the checksummed zip, never
// files that sat unpacked on disk since the download.

const { execFile, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const EXE = "Agent PokePets.exe";
const CHANNEL_FILE = "pokepets-channel.json";

/** The folder install-win.ps1 installs into. */
const installDir = (env = process.env) => path.win32.join(env.LOCALAPPDATA ?? "", "Programs", "Agent PokePets");

/** Why the running app can't update itself in place, or null. Pure. */
function winTargetProblem({ execPath, env, test }) {
  if (test) return "Test profiles stop before the swap on Windows";
  if (!env.LOCALAPPDATA) return "Windows couldn't locate your local app folder. Download updates manually.";
  if (path.win32.resolve(execPath).toLowerCase() !== path.win32.join(installDir(env), EXE).toLowerCase()) {
    return "For automatic updates, run the Windows installer or place the folder containing Agent PokePets.exe at %LOCALAPPDATA%\\Programs\\Agent PokePets.";
  }
  return null;
}

/** The folder in an unpacked zip that holds the app: the top, or its one subfolder. */
function packageRoot(dir) {
  if (fs.existsSync(path.join(dir, EXE))) return dir;
  const subs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (subs.length === 1 && fs.existsSync(path.join(dir, subs[0].name, EXE))) return path.join(dir, subs[0].name);
  throw new Error(`The download doesn't contain ${EXE}`);
}

/** Throws unless `root` is a release build of `version`. */
function checkPackage(root, version) {
  const exe = path.join(root, EXE);
  if (!fs.existsSync(exe) || fs.statSync(exe).size === 0) throw new Error(`The download is missing ${EXE}`);
  // Electron shows app.asar as a folder, so only its presence is checked here.
  if (!fs.existsSync(path.join(root, "resources", "app.asar"))) throw new Error("The download is missing resources/app.asar");
  if (fs.existsSync(path.join(root, "resources", CHANNEL_FILE))) throw new Error("The download is a development build");
  // Electron reads inside app.asar like a folder.
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "resources", "app.asar", "package.json"), "utf8"));
  } catch {
    throw new Error("Couldn't read the download's version");
  }
  if (pkg.version !== version) throw new Error(`The download is version ${pkg.version}, expected ${version}`);
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file).on("error", reject).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex")));
  });
}

function untar(zip, dest) {
  // tar.exe ships with Windows 10 1803 and later and reads zip files.
  const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return new Promise((resolve, reject) => execFile(tar, ["-xf", zip, "-C", dest], (err, _o, stderr) => (err ? reject(new Error(`Couldn't unpack the download: ${String(stderr).trim() || err.message}`)) : resolve())));
}

/**
 * @param {object} o
 * @param {number} o.pid, o.execPath, o.updatesDir
 * @param {string} o.appRoot        app.getAppPath(): where scripts/install-win.ps1 ships
 * @param {string} o.powershell     full path to Windows PowerShell
 */
function winPlatform({ pid, execPath, updatesDir, appRoot, powershell, test = false, env = process.env }) {
  return {
    os: "win32",
    arch: process.arch,
    problem: () => winTargetProblem({ execPath, env, test }),

    async prepare({ zip, dir, release }) {
      // The updater has already checked the zip against SHA256SUMS. Keep it and its hash: the
      // swap installs from the zip, rechecked, not from this unpacked copy.
      const sha256 = await sha256File(zip);
      const out = path.join(dir, "app");
      fs.mkdirSync(out, { recursive: true });
      await untar(zip, out);
      const root = packageRoot(out);
      checkPackage(root, release.version);
      return { app: root, version: release.version, zip, sha256 };
    },

    async verify(staged) {
      if (!staged?.zip || !fs.existsSync(staged.zip)) throw new Error("The downloaded update is gone");
      if (!/^[0-9a-f]{64}$/.test(String(staged.sha256))) throw new Error("The downloaded update has no checksum");
      if ((await sha256File(staged.zip)) !== staged.sha256) throw new Error("The downloaded update changed since it was checked");
      if (!staged.app || !fs.existsSync(staged.app)) throw new Error("The downloaded update is gone");
      checkPackage(staged.app, staged.version);
    },

    apply(staged, { relaunch, version }) {
      const problem = winTargetProblem({ execPath, env, test });
      if (problem) throw new Error(problem);
      if (!staged?.zip || !/^[0-9a-f]{64}$/.test(String(staged.sha256))) throw new Error("The downloaded update has no checksum");
      const work = path.join(updatesDir, "applier");
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true });
      // PowerShell can't run scripts from inside app.asar, so copy them out.
      const installer = path.join(work, "install-win.ps1");
      const applier = path.join(work, "apply-win.ps1");
      fs.writeFileSync(installer, fs.readFileSync(path.join(appRoot, "scripts", "install-win.ps1")));
      fs.writeFileSync(applier, fs.readFileSync(path.join(__dirname, "apply-win.ps1")));
      const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", applier, "-AppPid", String(pid), "-Zip", staged.zip, "-Sha256", staged.sha256, "-Installer", installer, "-Exe", execPath, "-Version", version, "-ResultFile", path.join(updatesDir, "last-apply.json"), "-LogFile", path.join(updatesDir, "apply.log")];
      if (relaunch) args.push("-Relaunch");
      const childEnv = { ...env };
      delete childEnv.ELECTRON_RUN_AS_NODE;
      const child = spawn(powershell, args, { detached: true, stdio: "ignore", windowsHide: true, env: childEnv });
      child.unref();
    },
  };
}

module.exports = { winPlatform, winTargetProblem, packageRoot, checkPackage, installDir };
