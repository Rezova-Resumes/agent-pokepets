"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { SpriteCache } = require("../src/main/sprites");

const XML = `<AnimData><Anims><Anim><Name>Idle</Name><FrameWidth>2</FrameWidth><FrameHeight>2</FrameHeight><Durations><Duration>30</Duration></Durations></Anim></Anims></AnimData>`;
const IMAGE = { getSize: () => ({ width: 2, height: 2 }), toBitmap: () => Buffer.alloc(16, 255) };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-sprites-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = () => new SpriteCache(dir, { loadImage: () => IMAGE });
  return { dir, cache };
}

test("still sprites coalesce requests, retry timeout and HTTP errors, and reuse disk hits after restart", async (t) => {
  const { cache } = fixture(t);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    requests++;
    if (requests === 1) throw new DOMException("fixture timeout", "TimeoutError");
    if (requests === 2) return new Response(null, { status: 503 });
    return new Response("fixture still");
  });
  const sprites = cache();
  const coalesced = await Promise.allSettled([sprites.get(1), sprites.get(1)]);
  assert.deepEqual(coalesced.map(({ reason }) => reason.name), ["TimeoutError", "TimeoutError"]);
  assert.equal(requests, 1);
  await assert.rejects(sprites.get(1), /503/);
  const url = await sprites.get(1);
  assert.match(url, /^file:/);
  assert.equal(await cache().get(1), url);
  assert.equal(requests, 3);
});

test("PMD rechecks old missing markers and recovers from DNS and sheet failures across cache instances", async (t) => {
  const { dir, cache } = fixture(t);
  const pmd = path.join(dir, "pmd-v2");
  fs.mkdirSync(pmd);
  const meta = path.join(pmd, "1-Idle.json");
  fs.writeFileSync(meta, JSON.stringify({ missing: true }));
  let xmlRequests = 0;
  let sheetRequests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("AnimData.xml")) {
      if (++xmlRequests === 1) throw new TypeError("fixture DNS failure");
      return new Response(XML);
    }
    if (++sheetRequests === 1) return new Response(null, { status: 502 });
    return new Response("fixture sheet");
  });

  await assert.rejects(cache().getAnim(1, "Idle"), /DNS failure/);
  const restarted = cache();
  await assert.rejects(restarted.getAnim(1, "Idle"), /502/);
  const recovered = await restarted.getAnim(1, "Idle");
  assert.match(recovered.url, /1-Idle\.png$/);
  assert.deepEqual(await cache().getAnim(1, "Idle"), recovered);
  assert.deepEqual([xmlRequests, sheetRequests], [2, 2]);
  assert.equal(JSON.parse(fs.readFileSync(meta)).missing, undefined);
});

test("PMD rebuilds corrupt metadata from valid cached assets", async (t) => {
  const { dir, cache } = fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url) => new Response(url.endsWith(".xml") ? XML : "fixture sheet"));
  const expected = await cache().getAnim(1, "Idle");
  const meta = path.join(dir, "pmd-v2", "1-Idle.json");
  for (const broken of ['{"durations":', '{}']) {
    fs.writeFileSync(meta, broken);
    assert.deepEqual(await cache().getAnim(1, "Idle"), expected);
    assert.deepEqual(JSON.parse(fs.readFileSync(meta)).durations, expected.durations);
  }
  assert.equal(fetch.mock.callCount(), 2, "valid XML and sheet are reused");
});

test("PMD caches confirmed misses and distinguishes a retryable shiny fallback from an absent shiny", async (t) => {
  const { cache } = fixture(t);
  let shinyRequests = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/0000/0001/") && url.endsWith("AnimData.xml")) {
      shinyRequests++;
      return new Response(null, { status: shinyRequests === 1 ? 429 : 404 });
    }
    return new Response(url.endsWith("AnimData.xml") ? XML : "fixture sheet");
  });
  const sprites = cache();
  const normal = await sprites.getAnim(1, "Idle");
  assert.deepEqual(await sprites.getAnim(1, "Idle", { shiny: true }), { ...normal, retry: true });
  assert.deepEqual(await sprites.getAnim(1, "Idle", { shiny: true }), normal);
  assert.equal(await sprites.getAnim(1, "Walk"), null);

  const requests = fetch.mock.callCount();
  const restarted = cache();
  assert.deepEqual(await restarted.getAnim(1, "Idle", { shiny: true }), normal);
  assert.equal(await restarted.getAnim(1, "Walk"), null);
  assert.equal(fetch.mock.callCount(), requests);
});

function renderer(api, name, globals = { setTimeout, clearTimeout }) {
  const window = { pokepets: api };
  const filename = path.join(__dirname, "../src/renderer", `${name}.js`);
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), { window, ...globals }, { filename });
  return window;
}

test("renderer evicts rejected sprites, preserves the animated-to-still fallback, and caches confirmed misses", async () => {
  let animatedRequests = 0;
  let stillRequests = 0;
  const { PP } = renderer({
    sprite: async (_id, { animated }) => {
      if (!animated) { stillRequests++; return "file:///still.png"; }
      if (++animatedRequests === 1) throw new Error("offline");
      return null;
    },
  }, "common");
  const img = { dataset: {}, classList: { remove() {} } };
  for (let i = 0; i < 3; i++) await PP.setSprite(img, 1, { animated: true });
  assert.equal(img.src, "file:///still.png");
  assert.deepEqual([animatedRequests, stillRequests], [2, 1]);
});

test("renderer retries a sprite that failed to download while its image still wants it", async () => {
  let timers = [];
  let requests = 0;
  let answer = () => { throw new Error("HTTP 503"); };
  const { PP } = renderer({ sprite: async () => { requests++; return answer(); } }, "common", {
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: (t) => { timers = timers.filter((x) => x !== t); },
  });
  const image = () => ({ dataset: {}, isConnected: true, classList: { add() {}, remove() {} }, removeAttribute() { delete this.src; } });
  const retry = async () => { timers.shift().fn(); await new Promise(setImmediate); };

  const img = image();
  await PP.setSprite(img, 1, { animated: false });
  assert.equal(img.src, undefined);
  await PP.setSprite(img, 1, { animated: false });
  assert.equal(timers.length, 1, "one waiting retry per image, however often it renders");
  const first = timers[0].ms;
  await retry();
  assert.ok(timers[0].ms > first, "waits longer each time");
  answer = () => "file:///1.png";
  await retry();
  assert.equal(img.src, "file:///1.png");
  assert.deepEqual([requests, timers.length], [4, 0]);

  // Not for an image that was removed or moved on to another Pokémon, or a sprite that doesn't exist.
  answer = () => { throw new Error("HTTP 503"); };
  const removed = image();
  const reused = image();
  await PP.setSprite(removed, 2, { animated: false });
  await PP.setSprite(reused, 3, { animated: false });
  removed.isConnected = false;
  answer = () => null;
  await PP.setSprite(reused, 4, { animated: false });
  requests = 0;
  await retry(); // the reused image's was dropped when it moved on
  assert.deepEqual([requests, timers.length], [0, 0]);
});

test("pet actor displays a still while PMD is unavailable and retries in the same renderer", async () => {
  let idleRequests = 0;
  const { PmdActor } = renderer({
    pmdAnim: async (_id, anim) => {
      if (anim !== "Idle") return null;
      if (++idleRequests === 1) throw new Error("offline");
      return { fw: 2, fh: 2, sheetW: 2, sheetH: 2, durations: [30], rows: [{ foot: 1, cx: 1, top: 0, left: 0, right: 1 }], url: "file:///idle.png" };
    },
  }, "pmd");
  const element = { style: {} };
  const actor = new PmdActor.Actor(element);
  const load = () => actor.setSpecies(1, false, () => 4, async () => "file:///still.png");
  await load();
  assert.match(element.style.backgroundImage, /still\.png/);
  assert.ok(Number.isFinite(actor.retryAt));
  await load();
  assert.match(element.style.backgroundImage, /idle\.png/);
  assert.equal(actor.retryAt, Infinity);
  assert.equal(idleRequests, 2);
});
