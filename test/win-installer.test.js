"use strict";
// The Windows installer: the pinned NSIS download, the makensis command line, the post-build check,
// and the contract between installer.nsi, its PowerShell steps, install-win.ps1, the updater and
// the app's shortcut code. No network. If the pinned NSIS is already in dist/tools (after
// `npm run downloads -- --windows`), it also compiles a small installer and checks it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const loadNsis = () => import("../scripts/lib/nsis.mjs");
const loadInstaller = () => import("../scripts/lib/win-installer.mjs");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const NSI = read("scripts/windows-installer/installer.nsi");
const SETUP = read("scripts/windows-installer/setup.ps1");
const UNINSTALL = read("scripts/windows-installer/uninstall.ps1");
const define = (name) => (NSI.match(new RegExp(`^!define ${name} "([^"]*)"`, "m")) ?? NSI.match(new RegExp(`^!define ${name} (\\S+)`, "m")))?.[1];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-win-installer-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("the pinned makensis is picked per build machine", async () => {
  const { makensisPath, NSIS } = await loadNsis();
  assert.equal(makensisPath("darwin", "arm64"), path.join("mac", "arm64", "makensis"));
  assert.equal(makensisPath("darwin", "x64"), path.join("mac", "x64", "makensis"));
  assert.equal(makensisPath("linux", "x64"), path.join("linux", "x64", "makensis"));
  assert.throws(() => makensisPath("darwin", "ia32"), /No pinned makensis/);
  assert.match(NSIS.sha256, /^[0-9a-f]{64}$/);
  assert.match(NSIS.url, /^https:\/\/github\.com\//);
});

test("an NSIS download that doesn't match the pinned checksum is never unpacked", async () => {
  const { ensureNsis } = await loadNsis();
  const tools = path.join(tmp, "tools-bad");
  const fetchImpl = async () => new Response("not the bundle");
  await assert.rejects(ensureNsis(tools, { fetchImpl, log: () => {} }), /doesn't match its pinned checksum/);
  assert.deepEqual(fs.readdirSync(tools), [], "no partial download or unpacked files are left");
  await assert.rejects(ensureNsis(path.join(tmp, "tools-404"), { fetchImpl: async () => new Response("", { status: 404 }), log: () => {} }), /HTTP 404/);
});

test("a verified NSIS bundle is reused without downloading", async () => {
  const { ensureNsis, makensisPath, NSIS } = await loadNsis();
  const tools = path.join(tmp, "tools-cached");
  const dir = path.join(tools, `nsis-${NSIS.version}-${NSIS.sha256.slice(0, 12)}`);
  fs.mkdirSync(path.join(dir, "nsis-bundle", "windows", "Stubs"), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(dir, "nsis-bundle", makensisPath())), { recursive: true });
  fs.writeFileSync(path.join(dir, "nsis-bundle", makensisPath()), "");
  fs.writeFileSync(path.join(dir, ".verified-sha256"), `${NSIS.sha256}\n`);
  const got = await ensureNsis(tools, { fetchImpl: () => assert.fail("downloaded again"), log: () => {} });
  assert.equal(got.makensis, path.join(dir, "nsis-bundle", makensisPath()));
  assert.equal(got.nsisDir, path.join(dir, "nsis-bundle", "windows"));
});

test("Windows file versions and the makensis command line", async () => {
  const { viVersion, makensisArgs } = await loadInstaller();
  assert.equal(viVersion("1.2.3"), "1.2.3.0");
  assert.equal(viVersion("0.3.0-beta.2"), "0.3.0.0");
  assert.throws(() => viVersion("1.2"), /file version/);
  assert.throws(() => viVersion("70000.0.0"), /file version/);
  const sha = "a".repeat(64);
  const args = makensisArgs({ root: "/r", version: "1.2.3", arch: "arm64", zip: "/out/a.zip", zipSha256: sha, estimatedKb: 1234.4, outFile: "/out/Setup.exe" });
  assert.ok(args.includes("-WX"), "warnings fail the build");
  for (const d of ["-DVERSION=1.2.3", "-DVI_VERSION=1.2.3.0", "-DARCH=arm64", "-DPAYLOAD_ZIP=/out/a.zip", `-DPAYLOAD_SHA256=${sha}`, "-DESTIMATED_KB=1234", "-DOUTFILE=/out/Setup.exe", "-DINSTALL_PS1=/r/scripts/install-win.ps1"]) assert.ok(args.includes(d), d);
  assert.equal(args.at(-1), "/r/scripts/windows-installer/installer.nsi");
  assert.throws(() => makensisArgs({ root: "/r", version: "1.2.3", arch: "ia32", zip: "a", zipSha256: sha, estimatedKb: 1, outFile: "o" }), /architecture/);
  assert.throws(() => makensisArgs({ root: "/r", version: "1.2.3", arch: "x64", zip: 'a"b', zipSha256: sha, estimatedKb: 1, outFile: "o" }), /quotes/);
  assert.throws(() => makensisArgs({ root: "/r", version: "1.2.3", arch: "x64", zip: "a", zipSha256: "nope", estimatedKb: 1, outFile: "o" }), /SHA-256/);
});

/** A minimal file shaped like an NSIS installer: MZ, a PE header, the NSIS magic, then data. */
function fakeInstaller(file, ...data) {
  const head = Buffer.alloc(0x48);
  head.write("MZ", 0, "latin1");
  head.writeUInt32LE(0x40, 0x3c);
  head.write("PE\0\0", 0x40, "latin1");
  const magic = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from("NullsoftInst", "latin1")]);
  fs.writeFileSync(file, Buffer.concat([head, magic, ...data]));
  return file;
}

test("the built installer must be an NSIS executable holding the ZIP and scripts exactly once", async () => {
  const { verifyWinInstaller } = await loadInstaller();
  const zip = path.join(tmp, "app.zip");
  const script = path.join(tmp, "setup.ps1");
  fs.writeFileSync(zip, Buffer.from(`PK\x03\x04 the release zip ${"z".repeat(500)}`, "latin1"));
  fs.writeFileSync(script, "param($Zip)\n# setup\n");
  const z = fs.readFileSync(zip);
  const s = fs.readFileSync(script);
  const ok = verifyWinInstaller(fakeInstaller(path.join(tmp, "ok.exe"), z, Buffer.from("gap"), s), { zip, scripts: [script] });
  assert.match(ok.payloadSha256, /^[0-9a-f]{64}$/);
  assert.throws(() => verifyWinInstaller(fakeInstaller(path.join(tmp, "twice.exe"), z, z, s), { zip, scripts: [script] }), /2 times/);
  assert.throws(() => verifyWinInstaller(fakeInstaller(path.join(tmp, "nozip.exe"), z.subarray(0, 100), s), { zip, scripts: [script] }), /0 times/);
  assert.throws(() => verifyWinInstaller(fakeInstaller(path.join(tmp, "noscript.exe"), z), { zip, scripts: [script] }), /setup\.ps1 0 times/);
  fs.writeFileSync(path.join(tmp, "plain.exe"), Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100), z]));
  assert.throws(() => verifyWinInstaller(path.join(tmp, "plain.exe"), { zip }), /PE header|NSIS/);
  fs.writeFileSync(path.join(tmp, "zip.exe"), z);
  assert.throws(() => verifyWinInstaller(path.join(tmp, "zip.exe"), { zip }), /isn't a Windows executable/);
});

// ---------- the contract between the installer, the updater and the app ----------

test("the installer is per-user and installs where the in-app updater expects the app", () => {
  const { installDir } = require("../src/main/update/platform-win");
  assert.match(NSI, /^RequestExecutionLevel user$/m);
  assert.doesNotMatch(NSI, /HKLM|\$PROGRAMFILES|UAC|RequestExecutionLevel admin/i);
  assert.equal(define("APP_DIR"), installDir({ LOCALAPPDATA: "$LOCALAPPDATA" }));
  assert.match(NSI, /^InstallDir "\$\{APP_DIR\}"$/m);
  assert.doesNotMatch(NSI, /MUI_PAGE_DIRECTORY/, "the folder can't be changed, or updates would stop working");
  assert.equal(define("APP_EXE"), require("../src/main/windows-shortcuts").EXE_NAME);
});

test("the uninstaller lives outside the app folder, which every update replaces", () => {
  const appDir = define("APP_DIR");
  const uninstDir = define("UNINST_DIR");
  assert.ok(!`${uninstDir}\\`.toLowerCase().startsWith(`${appDir}\\`.toLowerCase()));
  assert.match(NSI, /WriteUninstaller "\$\{UNINST_DIR\}\\\$\{UNINST_EXE\}"/);
  assert.match(NSI, /UninstallString" '"\$\{UNINST_DIR\}\\\$\{UNINST_EXE\}"'/);
  assert.match(NSI, /^!define UNINST_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Agent PokePets"$/m);
  // Written only after setup.ps1 succeeded.
  assert.ok(NSI.indexOf("WriteUninstaller") > NSI.indexOf("setup.ps1\" -Zip"));
});

test("the desktop shortcut is opt-in and made by the app through --create-desktop-shortcut", () => {
  const { DESKTOP_FLAG } = require("../src/main/windows-shortcuts");
  assert.equal(define("DESKTOP_FLAG"), DESKTOP_FLAG);
  assert.match(NSI, /^!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED$/m, "unchecked by default");
  assert.match(NSI, /Exec '"\$INSTDIR\\\$\{APP_EXE\}" \$\{DESKTOP_FLAG\}'/);
  assert.doesNotMatch(NSI, /CreateShortcut|\$DESKTOP/, "the installer itself makes no shortcuts");
});

test("the installer checks the embedded ZIP and installs it with install-win.ps1, like the updater", () => {
  assert.match(NSI, /^SetCompressor lzma$/m, "not solid, so the payload can be checked byte for byte");
  assert.match(NSI, /SetCompress off\s+File "\/oname=app\.zip" "\$\{PAYLOAD_ZIP\}"\s+File "\/oname=install-win\.ps1" "\$\{INSTALL_PS1\}"\s+File "\/oname=setup\.ps1"[^\n]*\s+SetCompress auto/);
  assert.match(NSI, /-Sha256 \$\{PAYLOAD_SHA256\} -Installer "\$PLUGINSDIR\\install-win\.ps1"/);
  assert.match(SETUP, /Get-FileHash -LiteralPath \$Zip -Algorithm SHA256/);
  assert.match(SETUP, /& \$Installer -From \$top\[0\]\.FullName/);
  assert.match(read("scripts/install-win.ps1"), /\[Parameter\(Mandatory, ParameterSetName = "From"\)\]/);
  // One exit code for "the app is open" across the installer, setup.ps1 and uninstall.ps1.
  assert.equal(define("EXIT_APP_OPEN"), "2");
  assert.match(SETUP, /tray icon menu, then try again\."\s+exit 2/);
  assert.match(UNINSTALL, /tray icon menu, then try again\."\s+exit 2/);
  // 64-bit PowerShell from the 32-bit installer, so it sees the app's process path.
  assert.match(NSI, /Sysnative\\WindowsPowerShell\\v1\.0\\powershell\.exe/);
});

test("uninstall removes only the app, its rollback copies and our shortcuts, never user data", () => {
  const { LINK_NAME } = require("../src/main/windows-shortcuts");
  const removed = [...UNINSTALL.matchAll(/^\s*Remove-OwnedFolder (\$\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(removed, ["$target", "$backups"]);
  assert.match(UNINSTALL, /\$target = Join-Path \$programs "Agent PokePets"$/m);
  assert.match(UNINSTALL, /\$backups = Join-Path \$programs "Agent PokePets Backups"$/m);
  assert.match(read("scripts/install-win.ps1"), /\$backupRoot = Join-Path \$programs "Agent PokePets Backups"/);
  const code = UNINSTALL.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /\.agent-pokepets\\|\$env:APPDATA "Agent PokePets"|USERPROFILE/, "no path into the user's data");
  const links = [...UNINSTALL.matchAll(/Remove-OwnedShortcut \$shell \(Join-Path (.+)\) \$exe$/gm)];
  assert.equal(links.length, 2, "Start Menu and Desktop");
  for (const lnk of links) assert.ok([`"${LINK_NAME}"`, `\\${LINK_NAME}"`].some((end) => lnk[1].endsWith(end)), lnk[1]);
  // The same lock install-win.ps1 takes, so an update can't run halfway through an uninstall.
  assert.match(read("scripts/install-win.ps1"), /"\.agent-pokepets-install\.lock"/);
  assert.match(UNINSTALL, /"\.agent-pokepets-install\.lock"/);
  assert.match(NSI, /MUI_UNCONFIRMPAGE_TEXT_TOP "[^"]*Your Pokémon, settings and agent hooks stay/);
});

// ---------- an actual build, when the pinned NSIS is already here ----------

const cachedNsis = (() => {
  const tools = path.join(ROOT, "dist/tools");
  try {
    return fs.readdirSync(tools).some((d) => fs.existsSync(path.join(tools, d, ".verified-sha256"))) ? tools : null;
  } catch {
    return null;
  }
})();

test("makensis compiles the installer for x64 and arm64 and the result passes the check", { skip: !cachedNsis && "run npm run downloads -- --windows once to fetch the pinned NSIS" }, async () => {
  const { buildWinInstaller } = await loadInstaller();
  const pkg = path.join(tmp, "Agent PokePets-win32-x64");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "Agent PokePets.exe"), "x".repeat(4096));
  const zip = path.join(tmp, "payload.zip");
  fs.writeFileSync(zip, Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), require("node:crypto").randomBytes(64 * 1024)]));
  for (const arch of ["x64", "arm64"]) {
    const outFile = path.join(tmp, `Setup-${arch}.exe`);
    const facts = await buildWinInstaller({ root: ROOT, version: "1.2.3-beta.1", arch, zip, unpackedDir: pkg, outFile, toolsDir: cachedNsis, log: () => {} });
    assert.ok(facts.size > 64 * 1024);
    assert.ok(fs.readFileSync(outFile).includes(Buffer.from(`Agent PokePets Setup (${arch})`, "utf16le")), "version resource names the architecture");
  }
});
