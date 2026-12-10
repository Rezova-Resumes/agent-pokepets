"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { CryCache, BASE } = require("../src/main/cries");

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-cries-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "cries");
}
const ogg = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(100)]);
const reply = (status, body = Buffer.alloc(0)) => async () => ({ status, ok: status >= 200 && status < 300, arrayBuffer: async () => body });

test("downloads a cry once and serves it from the cache", async (t) => {
  const dir = tmp(t);
  const urls = [];
  const cache = new CryCache(dir, { fetchImpl: async (url) => (urls.push(url), reply(200, ogg)()) });
  const url = await cache.get(5);
  assert.equal(url, pathToFileURL(path.join(dir, "5.ogg")).href);
  assert.equal(await cache.get(5), url);
  assert.deepEqual(urls, [`${BASE}/5.ogg`]);
});

test("a missing cry is null and isn't cached", async (t) => {
  const dir = tmp(t);
  const cache = new CryCache(dir, { fetchImpl: reply(404) });
  assert.equal(await cache.get(9999), null);
  assert.equal(fs.existsSync(path.join(dir, "9999.ogg")), false);
});

test("server errors and non-Ogg bodies reject without writing a file", async (t) => {
  const dir = tmp(t);
  await assert.rejects(new CryCache(dir, { fetchImpl: reply(500) }).get(1), /HTTP 500/);
  await assert.rejects(new CryCache(dir, { fetchImpl: reply(200, Buffer.from("<html>")) }).get(1), /Invalid cry/);
  assert.equal(fs.existsSync(path.join(dir, "1.ogg")), false);
});

test("rejects bad ids", async (t) => {
  const cache = new CryCache(tmp(t), { fetchImpl: reply(200, ogg) });
  await assert.rejects(cache.get(0), /bad id/);
  await assert.rejects(cache.get("5"), /bad id/);
});
