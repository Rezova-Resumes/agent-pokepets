// Builds and checks the Windows installer (scripts/windows-installer/installer.nsi) around a
// release's portable ZIP, with the pinned NSIS from lib/nsis.mjs. Runs on the release Mac; nothing
// here runs the installer.
//
// The check after building doesn't trust makensis: the installer must be a Windows executable with
// an NSIS header, and must hold the ZIP (already extracted and validated by release.mjs) and the
// install scripts byte for byte, exactly once each. They're stored uncompressed for that reason.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureNsis } from "./nsis.mjs";

export const INSTALLER_SOURCES = "scripts/windows-installer";
/** What the installer embeds uncompressed, relative to the repository root. (The uninstaller's
 * uninstall.ps1 is compressed with the rest of the uninstaller, so it isn't checked this way.) */
export const EMBEDDED_SCRIPTS = ["scripts/install-win.ps1", `${INSTALLER_SOURCES}/setup.ps1`];
const NSIS_MAGIC = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from("NullsoftInst", "latin1")]);

/** Windows' four-part numeric file version for a semver: 1.2.3-beta.4 → 1.2.3.0. */
export function viVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-.+)?$/.exec(version);
  if (!m || m.slice(1).some((n) => Number(n) > 65535)) throw new Error(`Can't make a Windows file version from ${version}`);
  return `${m[1]}.${m[2]}.${m[3]}.0`;
}

/** The makensis command line. Pure. */
export function makensisArgs({ root, version, arch, zip, zipSha256, estimatedKb, outFile }) {
  if (!["x64", "arm64"].includes(arch)) throw new Error(`Unknown Windows architecture ${arch}`);
  if (!/^[0-9a-f]{64}$/.test(zipSha256)) throw new Error("The payload needs a SHA-256");
  const defines = {
    VERSION: version,
    VI_VERSION: viVersion(version),
    ARCH: arch,
    PAYLOAD_ZIP: zip,
    PAYLOAD_SHA256: zipSha256,
    ESTIMATED_KB: String(Math.max(1, Math.round(estimatedKb))),
    OUTFILE: outFile,
    ICON: path.join(root, "assets/icon.ico"),
    SCRIPTS: path.join(root, INSTALLER_SOURCES),
    INSTALL_PS1: path.join(root, "scripts/install-win.ps1"),
  };
  for (const [k, v] of Object.entries(defines)) if (/["\r\n]/.test(v)) throw new Error(`${k} can't contain quotes or line breaks`);
  return ["-V2", "-WX", "-NOCD", "-INPUTCHARSET", "UTF8", ...Object.entries(defines).map(([k, v]) => `-D${k}=${v}`), path.join(root, INSTALLER_SOURCES, "installer.nsi")];
}

/** Every place `needle` occurs in `hay`. */
function occurrences(hay, needle) {
  const found = [];
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) found.push(i);
  return found;
}

/**
 * Throws unless `installer` is a Windows PE executable with an NSIS header that holds `zip` and
 * each of `scripts` exactly once, byte for byte. Returns the facts it checked.
 */
export function verifyWinInstaller(installer, { zip, scripts = [] }) {
  const bin = fs.readFileSync(installer);
  const name = path.basename(installer);
  if (bin.length < 0x40 || bin.toString("latin1", 0, 2) !== "MZ") throw new Error(`${name} isn't a Windows executable`);
  const pe = bin.readUInt32LE(0x3c);
  if (pe + 4 > bin.length || bin.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error(`${name} has no PE header`);
  if (occurrences(bin, NSIS_MAGIC).length < 1) throw new Error(`${name} has no NSIS installer data`);
  const payload = fs.readFileSync(zip);
  const zipAt = occurrences(bin, payload);
  if (zipAt.length !== 1) throw new Error(`${name} holds ${path.basename(zip)} ${zipAt.length} times, expected exactly once`);
  for (const script of scripts) {
    const count = occurrences(bin, fs.readFileSync(script)).length;
    if (count !== 1) throw new Error(`${name} holds ${path.basename(script)} ${count} times, expected exactly once`);
  }
  return { size: bin.length, payloadSha256: crypto.createHash("sha256").update(payload).digest("hex") };
}

/** Total size of the files under `dir`, in KB (for Apps & features). */
export function folderKb(dir) {
  let bytes = 0;
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) bytes += fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size;
  }
  return bytes / 1024;
}

/**
 * Builds `outFile` from the release ZIP for `arch` and checks it. `unpackedDir` is the validated
 * package folder the ZIP was made from (for the installed size).
 */
export async function buildWinInstaller({ root, version, arch, zip, unpackedDir, outFile, toolsDir, log = console.log }) {
  const { makensis, nsisDir, version: nsisVersion } = await ensureNsis(toolsDir, { log });
  const zipSha256 = crypto.createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
  fs.rmSync(outFile, { force: true });
  const args = makensisArgs({ root, version, arch, zip, zipSha256, estimatedKb: folderKb(unpackedDir), outFile });
  const env = { ...process.env, NSISDIR: nsisDir };
  delete env.NSISCONFDIR;
  const r = spawnSync(makensis, args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`makensis failed (${r.status ?? r.signal}):\n${(r.stdout + r.stderr).trim().split("\n").slice(-25).join("\n")}`);
  const facts = verifyWinInstaller(outFile, { zip, scripts: EMBEDDED_SCRIPTS.map((f) => path.join(root, f)) });
  if (facts.payloadSha256 !== zipSha256) throw new Error("The ZIP changed while the installer was built");
  return { ...facts, nsisVersion };
}
