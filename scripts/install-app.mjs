#!/usr/bin/env node
// Installs the release-signed app in /Applications, staged and reversible (lib/install-core.mjs).
//
//   npm run install-app                        package, sign and install the working tree's app
//   node scripts/install-app.mjs install [--from <app|zip>] [--launch] [--allow-downgrade]
//   node scripts/install-app.mjs rollback [<backup id>] [--launch]
//   node scripts/install-app.mjs status       the installed app, whether it runs, and the backups
//
// Before replacing anything it checks the new app: bundle id and name, no dev marker, valid
// signatures, this Mac's release identity (exact designated requirement) on the app and its
// helper, and no signing material inside. A zip is checked against the SHA256SUMS next to it.
// Then it quits the running app gracefully (never force-quits), backs up the app's data folder,
// the hook folder and the agents' hook configs, keeps the previous app, and only then swaps.
// Backups go to ~/Library/Application Support/Agent PokePets Backups/<id>/. Only the newest is
// kept: once an install succeeds, older backups are deleted.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backups, install, InstallError, rollback } from "./lib/install-core.mjs";
import { CHANNEL_FILE, CHANNELS, findSigningMaterial, loadIdentity, requirementFor, signingSecrets } from "./lib/local-signing.mjs";
import mac from "../src/main/update/mac-install.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const release = CHANNELS.release;
const TARGET = process.env.POKEPETS_INSTALL_TARGET || `/Applications/${release.appName}.app`;
const BACKUP_ROOT = process.env.POKEPETS_INSTALL_BACKUPS || path.join(HOME, "Library/Application Support/Agent PokePets Backups");
const DATA_DIR = path.join(HOME, "Library/Application Support", release.appName);
const HOOK_DIR = path.join(HOME, ".agent-pokepets");
const AGENT_CONFIGS = [".claude/settings.json", ".codex/hooks.json", ".codex/config.toml", ".gemini/config/hooks.json", ".copilot/hooks/agent-pokepets.json", ".cursor/hooks.json", ".kiro/hooks/agent-pokepets.json", ".config/opencode/plugins/agent-pokepets.js", ".junie/config.json", ".config/devin/config.json", ".cline/hooks", ".pi/agent/extensions/agent-pokepets.js", `Library/Preferences/${release.bundleId}.plist`];

const log = (m) => console.log(`▸ ${m}`);

// ---------- checks ----------

/** Throws unless `app` is signed with this Mac's release identity (exactly) and safe to install. */
async function validate(app, { scan = false } = {}) {
  const identity = loadIdentity(release).sha1;
  const requirement = requirementFor(release, identity);
  const facts = await mac.checkApp(app, { bundleId: release.bundleId, appName: release.appName, requirement, helperRequirement: requirementFor(release, identity, release.helperId) });
  // Satisfying the requirement isn't enough here: a local build must carry exactly this one.
  if (facts.requirement !== requirement) throw new InstallError(`${app}: signed as "${facts.requirement}", not with this Mac's release identity ("${requirement}")`);
  if (fs.existsSync(path.join(app, "Contents/Resources", CHANNEL_FILE))) throw new InstallError(`${app}: it has the dev channel marker`);
  if (scan) {
    const found = findSigningMaterial(app, { secrets: [...signingSecrets(release), ...signingSecrets(CHANNELS.dev)] });
    if (found.length) throw new InstallError(`${app}: contains signing material: ${found.join("; ")}`);
  }
  return facts;
}

// ---------- processes ----------

const exe = `${TARGET}/Contents/MacOS/${release.appName}`;
const running = () => mac.runningPids(exe);

let quitHappened = false;
async function quit(pids) {
  const ok = await mac.quitPids(pids);
  if (ok) quitHappened = true;
  return ok;
}

const launch = () => mac.openApp(TARGET);

async function waitForLaunch(ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const pids = await running();
    if (pids.length) return pids;
    await new Promise((r) => setTimeout(r, 250));
  }
  return [];
}

const pauseWake = () => mac.pauseWake(HOOK_DIR);
const backupData = (dest) => mac.backupData(dest, { dataDir: DATA_DIR, hookDir: HOOK_DIR, home: HOME, agentConfigs: AGENT_CONFIGS, exclude: ["updates"] });

// ---------- sources ----------

/** Unpacks a release zip after checking it against the SHA256SUMS beside it. Returns { app, cleanup }. */
async function fromZip(zip) {
  const sums = path.join(path.dirname(zip), "SHA256SUMS");
  if (fs.existsSync(sums)) {
    await mac.checkSum(zip, path.basename(zip), fs.readFileSync(sums, "utf8"));
    log(`${path.basename(zip)} matches SHA256SUMS`);
  } else {
    log(`No SHA256SUMS next to ${zip}; relying on the signature checks`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-install-"));
  try {
    return { app: await mac.unzipApp(zip, path.join(tmp, "app")), cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

// ---------- main ----------

const [cmd = "status", ...rest] = process.argv.slice(2);
const opt = (name) => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};
const deps = { describe: (app) => mac.describe(app), running, quit, pauseWake, log };

try {
  if (process.platform !== "darwin") throw new InstallError("macOS only.");
  if (cmd === "install") {
    const from = path.resolve(opt("--from") ?? path.join(ROOT, `dist/${release.appName}-darwin-arm64/${release.appName}.app`));
    const src = from.endsWith(".zip") ? await fromZip(from) : { app: from, cleanup: () => {} };
    let result;
    try {
      await validate(src.app, { scan: true });
      result = await install({
        ...deps,
        source: src.app,
        target: TARGET,
        backupRoot: BACKUP_ROOT,
        allowDowngrade: rest.includes("--allow-downgrade"),
        validate: (app) => validate(app),
        copy: (a, b) => mac.run("/usr/bin/ditto", [a, b]),
        backupData,
      });
    } catch (err) {
      // Whatever happened, don't leave the app quit: start whichever app is in place.
      if (quitHappened && fs.existsSync(TARGET)) {
        log("Starting the app that's in place again");
        await launch();
      }
      throw err;
    } finally {
      src.cleanup();
    }
    console.log(`\n✔ ${result.previous ? `${result.previous.version} → ` : ""}${result.installed.version} installed at ${TARGET}`);
    console.log(`  signed: ${result.installed.requirement}`);
    console.log(`  backup: ${result.backupDir}${result.previous ? " (previous app and data)" : ""}`);
    console.log(`  undo:   node scripts/install-app.mjs rollback ${result.id}`);
    if (rest.includes("--launch") || result.quit.length) {
      await launch();
      const pids = await waitForLaunch();
      console.log(pids.length ? `  running: pid ${pids.join(", ")}` : "  ⚠ it didn't start within 20 s; open it from Applications");
    }
  } else if (cmd === "rollback") {
    const id = rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined;
    const r = await rollback({ ...deps, target: TARGET, backupRoot: BACKUP_ROOT, id });
    console.log(`\n✔ Restored ${r.restored.version} from backup ${r.id}${r.replaced ? `; the replaced app is in ${r.replaced}` : ""}`);
    if (rest.includes("--launch")) await launch();
  } else if (cmd === "status") {
    const d = fs.existsSync(TARGET) ? await mac.describe(TARGET) : null;
    console.log(d ? `${TARGET}: ${d.version}, ${d.requirement ?? "unsigned"}` : `${TARGET}: not installed`);
    console.log(`  running: ${(await running()).join(", ") || "no"}`);
    for (const b of backups(BACKUP_ROOT)) console.log(`  backup ${b.id}: ${b.state}, ${b.previous?.version ?? "-"} → ${b.next?.version ?? "-"}${b.hasPrevious ? ", previous app kept" : ""}`);
  } else {
    throw new InstallError("Usage: install-app.mjs install [--from <app|zip>] [--launch] [--allow-downgrade] | rollback [<id>] [--launch] | status");
  }
} catch (err) {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
}
