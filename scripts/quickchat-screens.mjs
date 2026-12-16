// Renders the Quick Chat composer in light and dark mode with long project, thread, model and
// mode names, saves screenshots and checks that nothing overflows. Uses a throwaway headless
// profile and a fake T3 Code, like the e2e test.
//
//   node scripts/quickchat-screens.mjs [outDir]     (default: dist/quickchat-screens)

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createOwnership } from "./lib/owned-processes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON_APP = path.join(ROOT, "node_modules/electron/dist/Electron.app/");
const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, "dist/quickchat-screens"));
const require = createRequire(import.meta.url);
const { startFakeT3 } = require("../test/fixtures/fake-t3.js");

const LONG_PROJECT = "Customer Onboarding Platform — Mobile and Web Monorepo (2026 rewrite)";
const LONG_THREAD = "Investigate intermittent payment webhook failures in staging and production after the queue migration";
const LONG_MODEL = "Claude Opus 5.5 Extended Context Preview (1M tokens, research build)";

const t3 = await startFakeT3({ access: "auto-accept-edits" });
t3.state.tools.orchestrator_capabilities = (_a, tok) => ({
  runtimeMode: tok.access,
  providers: [
    { providerInstanceId: "claudeAgent", displayName: "Claude", models: [{ id: "claude-opus-5-5-1m-preview", label: LONG_MODEL, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "ultrathink"], default: "medium" }, { id: "fastMode", values: [false, true] }] }, { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" }], constraints: [] },
    { providerInstanceId: "codex_personal", displayName: "ChatGPT - Personal", models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" }, { id: "serviceTier", values: ["default", "priority"], default: "default" }] }], constraints: [] },
  ],
});
t3.state.tools.t3_project_list = () => ({ projects: [{ id: "p1", title: LONG_PROJECT, workspaceRoot: `/Users/someone/Desktop/Code/${"very-long-folder-name/".repeat(4)}app`, updatedAt: "2026-12-01T00:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" }, { id: "p2", title: "Small", workspaceRoot: "/tmp/small", updatedAt: "2026-11-01T00:00:00Z" }] });
t3.state.tools.t3_thread_list = () => ({ threads: [{ threadId: "t1", title: LONG_THREAD, status: "running", runtimeMode: "approval-required", model: LONG_MODEL }, { threadId: "t2", title: "Full access thread", status: "completed", runtimeMode: "full-access" }] });

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pp-qc-screens-")));
const dataDir = path.join(tmp, "data");
const procs = createOwnership(ELECTRON_APP);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k) && k !== "ELECTRON_RUN_AS_NODE"));
Object.assign(env, { HOME: tmp, T3CODE_HOME: t3.home, POKEPETS_DATA_DIR: dataDir, POKEPETS_DEBUG: "1", POKEPETS_HEADLESS: "1", POKEPETS_KEEP_PANEL: "1", POKEPETS_KEEP_COMPOSER: "1", POKEPETS_E2E_BROWSER: "1" });
const child = spawn(path.join(ELECTRON_APP, "Contents/MacOS/Electron"), [ROOT, "--remote-debugging-port=0", `--user-data-dir=${dataDir}`], { env, stdio: "ignore" });
procs.add(child);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(150);
  }
  throw new Error(`timed out: ${what}`);
}

async function page(port, file) {
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.url.endsWith(`/${file}`)), file);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    pending.get(d.id)?.(d);
    pending.delete(d.id);
  };
  const send = (method, params = {}) => new Promise((r) => (pending.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

// Everything that must stay inside the card and the window.
const LAYOUT_CHECK = `(() => {
  const problems = [];
  const win = { w: window.innerWidth, h: window.innerHeight };
  const card = document.querySelector("#card").getBoundingClientRect();
  if (card.right > win.w + 0.5 || card.bottom > win.h + 0.5 || card.left < -0.5 || card.top < -0.5) problems.push("card outside the window");
  for (const el of document.querySelectorAll("#card button, #prompt, .pill, .row, .menu-item, #notice:not(.hidden), #error:not(.hidden)")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || el.closest(".hidden")) continue;
    if (r.right > card.right + 0.5 || r.left < card.left - 0.5 || r.bottom > card.bottom + 0.5) problems.push((el.id || el.className) + " sticks out of the card");
  }
  const bar = document.querySelector(".bar").getBoundingClientRect();
  if (bar.height > 30) problems.push("the bottom bar wrapped");
  return { problems, model: document.querySelector("#model .v").textContent, access: document.querySelector("#access").classList.contains("hidden") ? "hidden" : document.querySelector("#access .v").textContent, pills: [...document.querySelectorAll("#dest .pill .t")].map((e) => e.textContent), rows: [...document.querySelectorAll("#advanced .row")].map((r) => r.innerText.replace(/\\s+/g, " ")), side: document.querySelector("#root").dataset.side, card: Math.round(card.width) + "×" + Math.round(card.height) };
})()`;

let failed = 0;
try {
  const portFile = path.join(dataDir, "DevToolsActivePort");
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "app start", 20_000);
  const panel = await page(port, "panel.html");
  await until(() => panel.evaluate("typeof window.pokepets === 'object'"), "panel bridge");
  await panel.evaluate("window.pokepets.t3Connect()");
  await panel.evaluate("window.pokepets.debugQuickChat('open')");
  const qc = await page(port, "quickchat.html");
  await until(() => qc.evaluate("document.querySelector('#model .v').textContent.length > 0 && !document.querySelector('#model').classList.contains('hidden')"), "composer ready");
  fs.mkdirSync(OUT, { recursive: true });

  const keyDown = async (code, meta = false) => {
    const k = { Digit1: ["1", 49], Digit2: ["2", 50], Digit3: ["3", 51], Digit5: ["5", 53], Comma: [",", 188], Escape: ["Escape", 27], ArrowDown: ["ArrowDown", 40], Enter: ["Enter", 13] }[code];
    for (const type of ["rawKeyDown", "keyUp"]) await qc.send("Input.dispatchKeyEvent", { type, key: k[0], code, windowsVirtualKeyCode: k[1], modifiers: meta ? 4 : 0 });
  };
  const menuReady = () => until(() => qc.evaluate("Boolean(document.querySelector('.menu-item.active'))"), "menu");
  const openMenu = async (digit) => {
    await keyDown(digit, true);
    await menuReady();
    await sleep(150);
  };
  const closeMenu = async () => {
    await keyDown("Escape");
    await until(() => qc.evaluate("document.querySelector('#menu').classList.contains('hidden')"), "menu closed");
  };
  const pickRow = async (digit, text) => {
    await openMenu(digit);
    await qc.evaluate(`[...document.querySelectorAll('.menu-item')].find((r) => r.innerText.includes(${JSON.stringify(text)}))?.click()`);
    await until(() => qc.evaluate("document.querySelector('#menu').classList.contains('hidden')"), "picked");
  };
  const setText = (t) => qc.evaluate(`(() => { const p = document.querySelector('#prompt'); p.value = ${JSON.stringify(t)}; p.dispatchEvent(new Event('input')); return true; })()`);
  const capture = async (name) => {
    await sleep(250); // let the window resize and placement settle
    const layout = await qc.evaluate(LAYOUT_CHECK);
    const { result } = await qc.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(result.data, "base64"));
    const ok = layout.problems.length === 0;
    if (!ok) failed++;
    console.log(`${ok ? "✔" : "✖"} ${name} (${layout.card}, ${layout.side})${ok ? "" : `: ${layout.problems.join("; ")}`}\n    access: ${layout.access} | model: ${layout.model} | pills: ${layout.pills.join(" | ") || "none"}${layout.rows.length ? ` | rows: ${layout.rows.join(" | ")}` : ""}`);
  };
  const geo = () => panel.evaluate("window.pokepets.debugQuickChat('geometry')");
  const wa = (await geo()).workArea;
  // Pet near the bottom with cards above: the composer goes under the pet.
  await panel.evaluate(`window.pokepets.debugQuickChat('place-pet', { x: ${wa.x + wa.width / 2}, y: ${wa.y + wa.height * 0.8} })`);

  const paste = (hue, w, h) => qc.evaluate(`(async () => { const c = new OffscreenCanvas(${w}, ${h}); const g = c.getContext("2d"); const gr = g.createLinearGradient(0, 0, ${w}, ${h}); gr.addColorStop(0, "hsl(${hue},70%,60%)"); gr.addColorStop(1, "hsl(${hue + 60},70%,40%)"); g.fillStyle = gr; g.fillRect(0, 0, ${w}, ${h}); const f = new File([await c.convertToBlob({ type: "image/png" })], "Screenshot ${hue}.png", { type: "image/png" }); const dt = new DataTransfer(); dt.items.add(f); document.querySelector("#prompt").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()`);
  const thumbs = (n) => until(() => qc.evaluate(`document.querySelectorAll('.thumb').length === ${n}`), `${n} thumbnails`);
  for (const scheme of ["light", "dark"]) {
    await qc.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await setText("");
    await capture(`${scheme}-1-collapsed-empty`);
    await paste(200, 1600, 1000);
    await thumbs(1);
    await setText("What's wrong with this layout?");
    await capture(`${scheme}-1b-one-image`);
    for (const [i, hue] of [20, 90, 150, 260, 320, 0, 45].entries()) {
      await paste(hue, 400 + i * 40, 300);
      await thumbs(i + 2);
    }
    await capture(`${scheme}-1c-eight-images`);
    await qc.evaluate("[...document.querySelectorAll('.thumb')].forEach((b) => b.click())");
    await thumbs(0);
    await setText("Please look into why the nightly export job sometimes writes duplicate rows, and propose a fix with tests. Keep the change small.");
    await capture(`${scheme}-2-collapsed-long-text`);
    await openMenu("Digit3");
    await capture(`${scheme}-3-model-menu`);
    await closeMenu();
    await openMenu("Digit5");
    await capture(`${scheme}-3b-access-menu`);
    await closeMenu();
    await keyDown("Comma", true);
    await until(() => qc.evaluate("!document.querySelector('#advanced').classList.contains('hidden')"), "expanded");
    await capture(`${scheme}-4-expanded-defaults`);
    await pickRow("Digit1", "Customer Onboarding");
    await pickRow("Digit5", "Auto-accept");
    await capture(`${scheme}-5-expanded-long-project-and-mode`);
    await keyDown("Comma", true);
    await capture(`${scheme}-6-collapsed-with-pills`);
    await pickRow("Digit2", "Investigate");
    await keyDown("Comma", true);
    await capture(`${scheme}-7-existing-thread`);
    // Back to the defaults for the next scheme.
    await qc.evaluate("[...document.querySelectorAll('#dest .pill button')].reverse().forEach((b) => b.click())");
    await qc.evaluate("[...document.querySelectorAll('#dest .pill button')].forEach((b) => b.click())");
    await pickRow("Digit5", "Approval required");
    await setText("");
  }

  // Where it goes: bottom corner (beside the pet), and the top (cards below the pet).
  await qc.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await setText("Where am I?");
  for (const [name, fx, fy] of [["bottom-right", 1, 1], ["bottom-left", 0, 1], ["top-middle", 0.5, 0.1]]) {
    await panel.evaluate(`window.pokepets.debugQuickChat('place-pet', { x: ${wa.x + wa.width * fx}, y: ${wa.y + wa.height * fy} })`);
    await capture(`light-8-placed-${name}`);
  }
  await setText("");

  // Signed out, for the notice layout.
  await panel.evaluate("window.pokepets.t3Disconnect()");
  await until(() => qc.evaluate("document.querySelector('#notice').innerText.includes('Connect')"), "signed-out notice");
  for (const scheme of ["light", "dark"]) {
    await qc.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await capture(`${scheme}-9-signed-out`);
  }
  qc.close();
  panel.close();
} catch (err) {
  failed++;
  console.error(`✖ ${err.message}`);
} finally {
  procs.killAllSync();
  await t3.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : `\nall passed; screenshots in ${OUT}`);
process.exit(failed ? 1 : 0);
