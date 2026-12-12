"use strict";
// Windows shortcuts for the installed app: "Agent PokePets.lnk" in Start Menu\Programs and,
// if the user opted in, on the Desktop.
//
// - Start Menu: always kept, because Windows shows our toast notifications only when a Start
//   Menu shortcut carries the app's AppUserModelId. install-win.ps1 creates it (without the id)
//   and the app adds the id, target, icon and working folder on launch.
// - Desktop: opt-in. The installer launches the app once with --create-desktop-shortcut. After
//   that the app keeps the shortcut pointing at itself, and if the user deletes it, it stays
//   deleted on ordinary launches and updates. A fresh explicit opt-in can restore it.
//
// A shortcut counts as ours if it carries our AppUserModelId or targets "Agent PokePets.exe".
// Anything else with the same name is left alone. An owned shortcut is repaired only if its
// target is gone (the app moved), already is this exe, or this exe is the standard install;
// so a second copy (an unzipped build, say) never takes the shortcuts from the installed app.
//
// Only the installed app's prod profile calls this (main.js); dev and throwaway profiles never
// touch shortcuts.

const fs = require("node:fs");
const path = require("node:path");

const LINK_NAME = "Agent PokePets.lnk";
const EXE_NAME = "Agent PokePets.exe";
const DESKTOP_FLAG = "--create-desktop-shortcut";
const DESCRIPTION = "Desktop Pokémon pet for your coding agents";

const norm = (p) => (p ? path.resolve(String(p)).toLowerCase() : "");
const samePath = (a, b) => Boolean(a) && Boolean(b) && norm(a) === norm(b);

/** True if argv asks for a Desktop shortcut. */
const wantsDesktopShortcut = (argv = []) => argv.some((a) => String(a).toLowerCase() === DESKTOP_FLAG);

/** The fields every shortcut of ours should have, for the running exe. */
function desiredLink({ execPath, appId }) {
  return { target: execPath, cwd: path.dirname(execPath), args: "", icon: execPath, iconIndex: 0, description: DESCRIPTION, appUserModelId: appId };
}

/** True if a shortcut (from shell.readShortcutLink) is one this app made or the installer made. */
function isOwned(link, { appId }) {
  if (!link) return false;
  if (link.appUserModelId && link.appUserModelId === appId) return true;
  return path.win32.basename(String(link.target ?? "")).toLowerCase() === EXE_NAME.toLowerCase();
}

/** True if an owned shortcut differs from what this exe would write. */
function isStale(link, want) {
  return (
    !samePath(link.target, want.target) ||
    !samePath(link.cwd, want.cwd) ||
    !samePath(link.icon, want.icon) ||
    Number(link.iconIndex ?? 0) !== want.iconIndex ||
    (link.args ?? "") !== "" ||
    link.appUserModelId !== want.appUserModelId
  );
}

/**
 * What to do with one shortcut. Pure.
 * @param {{ link: object|null|undefined, present: boolean, execPath: string, installedExe: string|null, appId: string, exists: (p: string) => boolean }} o
 *   `link` is the parsed shortcut (null if present but unreadable). `installedExe` is the
 *   standard install's exe (%LOCALAPPDATA%\Programs\Agent PokePets\Agent PokePets.exe).
 * @returns {"create"|"replace"|"keep"|"foreign"|"other-copy"}
 */
function planLink({ link, present, execPath, installedExe, appId, exists }) {
  if (!present) return "create";
  if (!isOwned(link, { appId })) return "foreign";
  const want = desiredLink({ execPath, appId });
  if (!isStale(link, want)) return "keep";
  const mayTake = !link.target || !exists(link.target) || samePath(link.target, execPath) || samePath(execPath, installedExe);
  return mayTake ? "replace" : "other-copy";
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * Creates or repairs the shortcuts. Never throws; returns what happened per shortcut.
 * @param {object} o
 * @param {{ readShortcutLink: Function, writeShortcutLink: Function }} o.shell  Electron's shell
 * @param {string} o.execPath       the running exe
 * @param {string|null} o.installedExe the standard install's exe
 * @param {string} o.appId          AppUserModelId
 * @param {string} o.startMenuDir   %APPDATA%\Microsoft\Windows\Start Menu\Programs
 * @param {string|null} o.desktopDir  the user's Desktop (app.getPath("desktop")), null to skip
 * @param {string} o.stateFile      where the Desktop opt-in is remembered
 * @param {string[]} [o.argv]       launch arguments, checked for --create-desktop-shortcut
 * @param {(p: string) => boolean} [o.exists]
 * @param {(msg: string) => void} [o.log]
 */
function syncWindowsShortcuts({ shell, execPath, installedExe, appId, startMenuDir, desktopDir, stateFile, argv = [], exists = fs.existsSync, log = () => {} }) {
  const result = { startMenu: null, desktop: null };
  const want = desiredLink({ execPath, appId });

  const inspect = (lnk) => {
    const present = exists(lnk);
    let link = null;
    if (present) {
      try {
        link = shell.readShortcutLink(lnk);
      } catch {
        link = null; // unreadable: treat as not ours
      }
    }
    return { present, link };
  };
  const write = (lnk, op) => {
    fs.mkdirSync(path.dirname(lnk), { recursive: true });
    if (!shell.writeShortcutLink(lnk, op, want)) throw new Error(`couldn't ${op} ${lnk}`);
  };
  const apply = (lnk, plan) => {
    if (plan === "create" || plan === "replace") write(lnk, plan);
    if (plan === "foreign") log(`left ${lnk} alone: it isn't an Agent PokePets shortcut`);
    if (plan === "other-copy") log(`left ${lnk} alone: it opens another copy of Agent PokePets`);
    return plan;
  };

  try {
    const lnk = path.join(startMenuDir, LINK_NAME);
    result.startMenu = apply(lnk, planLink({ ...inspect(lnk), execPath, installedExe, appId, exists }));
  } catch (err) {
    result.startMenu = "error";
    log(`Start Menu shortcut: ${err.message}`);
  }

  if (!desktopDir) return result;
  try {
    const lnk = path.join(desktopDir, LINK_NAME);
    const state = readState(stateFile);
    const { present, link } = inspect(lnk);
    const requested = wantsDesktopShortcut(argv);
    if (!requested && state.desktop === "removed") {
      result.desktop = "removed";
    } else if (!requested && state.desktop === "created" && !present) {
      // The user deleted it. Remember that, and don't bring it back.
      writeState(stateFile, { ...state, desktop: "removed" });
      result.desktop = "removed";
    } else if (state.desktop === "created" || requested) {
      result.desktop = apply(lnk, planLink({ present, link, execPath, installedExe, appId, exists }));
      // A foreign file with our name doesn't use up the opt-in.
      if (state.desktop !== "created" && result.desktop !== "foreign") writeState(stateFile, { ...state, desktop: "created" });
    } else {
      result.desktop = "not-requested";
    }
  } catch (err) {
    result.desktop = "error";
    log(`Desktop shortcut: ${err.message}`);
  }
  return result;
}

module.exports = { syncWindowsShortcuts, planLink, isOwned, isStale, desiredLink, wantsDesktopShortcut, LINK_NAME, EXE_NAME, DESKTOP_FLAG };
