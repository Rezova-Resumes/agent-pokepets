// A pinned, project-local NSIS for building the Windows installer on macOS (or Linux). Nothing is
// installed system-wide: the bundle is downloaded once into dist/tools/, checked against the
// SHA-256 below before it's unpacked, and run from there.
//
// The bundle is electron-builder's cross-platform NSIS build (native makensis for macOS and Linux,
// plus the Windows stubs, plugins and includes). To move to a newer NSIS, change NSIS below and
// run `npm run downloads -- --windows`; the checksum must be updated by hand after checking the
// release on GitHub.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NSIS = {
  version: "3.13",
  url: "https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis%402.0.4/nsis-bundle-3.13.tar.gz",
  sha256: "c18e9ad9684cf4c5bbd7b768cbf1b056d40771d7bd9ae1b513346452decf89d2",
};

/** The makensis binary inside the bundle for this machine, relative to the bundle folder. */
export function makensisPath(platform = process.platform, arch = process.arch) {
  const a = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (platform === "darwin" && a) return path.join("mac", a, "makensis");
  if (platform === "linux" && a) return path.join("linux", a, "makensis");
  if (platform === "win32") return path.join("windows", "makensis.exe");
  throw new Error(`No pinned makensis for ${platform}-${arch}`);
}

const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/**
 * Returns { makensis, nsisDir } for the pinned bundle under `toolsDir`, downloading and unpacking
 * it first if needed. A bundle that's already there is reused only if its marker records the
 * same checksum.
 */
export async function ensureNsis(toolsDir, { log = console.log, fetchImpl = fetch } = {}) {
  const dir = path.join(toolsDir, `nsis-${NSIS.version}-${NSIS.sha256.slice(0, 12)}`);
  const marker = path.join(dir, ".verified-sha256");
  const result = () => {
    const makensis = path.join(dir, "nsis-bundle", makensisPath());
    const nsisDir = path.join(dir, "nsis-bundle", "windows");
    if (!fs.existsSync(makensis) || !fs.existsSync(path.join(nsisDir, "Stubs"))) throw new Error(`${dir} is incomplete. Delete it and run again.`);
    return { makensis, nsisDir, version: NSIS.version };
  };
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === NSIS.sha256) return result();

  fs.mkdirSync(toolsDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(toolsDir, ".nsis-"));
  try {
    log(`  downloading NSIS ${NSIS.version} (pinned) from ${new URL(NSIS.url).host}`);
    const res = await fetchImpl(NSIS.url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`Downloading NSIS failed: HTTP ${res.status}`);
    const archive = path.join(tmp, "nsis.tar.gz");
    fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
    const actual = sha256File(archive);
    if (actual !== NSIS.sha256) throw new Error(`The NSIS download doesn't match its pinned checksum (got ${actual}). Nothing was unpacked.`);
    const unpacked = path.join(tmp, "out");
    fs.mkdirSync(unpacked);
    const tar = spawnSync("tar", ["-xzf", archive, "-C", unpacked], { encoding: "utf8" });
    if (tar.status !== 0) throw new Error(`Unpacking NSIS failed: ${tar.stderr}`);
    fs.writeFileSync(path.join(unpacked, ".verified-sha256"), `${NSIS.sha256}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(unpacked, dir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const tools = result();
  if (os.platform() !== "win32") fs.chmodSync(tools.makensis, 0o755);
  return tools;
}
