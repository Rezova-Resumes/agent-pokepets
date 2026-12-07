"use strict";
// Downloads Pokémon sprites from the PokeAPI/sprites repo on first use and caches them locally.
// Black/White sprites: a still 96×96 PNG and a gently animated GIF for every Gen 1–5 Pokémon.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const BASE = "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon";
// Walking sheets from PMD SpriteCollab (CC BY-NC 4.0): 8 rows, one per direction.
const PMD = "https://raw.githubusercontent.com/PMDCollab/SpriteCollab/master/sprite";
const FETCH_TIMEOUT_MS = 10_000;
const readImage = (file) => require("electron").nativeImage.createFromPath(file);

/** Reads one animation's frame size and durations from a SpriteCollab AnimData.xml. */
function parseAnim(xml, name, depth = 0) {
  const blocks = xml.match(/<Anim>[\s\S]*?<\/Anim>/g) ?? [];
  const block = blocks.find((b) => new RegExp(`<Name>${name}</Name>`).test(b));
  if (!block) return null;
  const copy = /<CopyOf>(\w+)<\/CopyOf>/.exec(block);
  if (copy && depth < 3) return parseAnim(xml, copy[1], depth + 1);
  const num = (tag) => Number(new RegExp(`<${tag}>(\\d+)</${tag}>`).exec(block)?.[1]);
  const durations = [...block.matchAll(/<Duration>(\d+)<\/Duration>/g)].map((m) => Number(m[1]));
  const fw = num("FrameWidth");
  const fh = num("FrameHeight");
  if (!fw || !fh || durations.length === 0) return null;
  return { name, fw, fh, durations };
}

/** Opaque bounds of frame 0 in each direction row (feet = bottom), in sheet pixels. */
function measureRows(bitmap, width, height, fw, fh) {
  const rows = Math.floor(height / fh);
  const out = [];
  for (let r = 0; r < rows; r++) {
    let top = fh;
    let bottom = -1;
    let left = fw;
    let right = -1;
    for (let y = 0; y < fh; y++) {
      for (let x = 0; x < fw; x++) {
        if (bitmap[((r * fh + y) * width + x) * 4 + 3] > 16) {
          if (y < top) top = y;
          if (y > bottom) bottom = y;
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
    }
    if (bottom < 0) out.push({ foot: fh - 1, cx: fw / 2, top: 0, left: 0, right: fw - 1 });
    else out.push({ foot: bottom, cx: (left + right + 1) / 2, top, left, right });
  }
  return out;
}

function remotePath(id, { animated, shiny }) {
  // Black/White sprites stop at #649; later Pokémon use the default front sprite.
  if (id > 649) return `${shiny ? "shiny/" : ""}${id}.png`;
  const bw = "versions/generation-v/black-white";
  if (animated) return `${bw}/animated/${shiny ? "shiny/" : ""}${id}.gif`;
  return `${bw}/${shiny ? "shiny/" : ""}${id}.png`;
}

class SpriteCache {
  constructor(dir, { loadImage = readImage } = {}) {
    this.dir = dir;
    this.loadImage = loadImage;
    this.pending = new Map();
    fs.mkdirSync(dir, { recursive: true });
  }

  localFile(id, opts) {
    return path.join(this.dir, remotePath(id, opts).replace(/\//g, "_"));
  }

  /** Resolves to a file:// URL or null for a missing asset. Temporary failures reject. */
  async get(id, opts = {}) {
    const o = { animated: Boolean(opts.animated), shiny: Boolean(opts.shiny) };
    const file = this.localFile(id, o);
    return (await this.#download(`${BASE}/${remotePath(id, o)}`, file)) ? pathToFileURL(file).href : null;
  }

  async #download(url, file) {
    if (fs.existsSync(file)) return true;
    if (this.pending.has(file)) return this.pending.get(file);
    const job = (async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status === 404 || res.status === 410) return false;
      if (!res.ok) throw new Error(`Sprite server returned HTTP ${res.status}.`);
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
      await fsp.rename(tmp, file);
      return true;
    })().finally(() => this.pending.delete(file));
    this.pending.set(file, job);
    return job;
  }

  /**
   * A PMD animation sheet plus metadata ({ fw, fh, durations, sheetW, sheetH, rows, url }),
   * or null if this Pokémon doesn't have it. Shiny falls back to normal colours.
   */
  async getAnim(id, anim, { shiny = false } = {}) {
    if (!/^[A-Z][A-Za-z]+$/.test(anim)) return null;
    const key = `pmd:${id}:${anim}:${shiny ? 1 : 0}`;
    if (!this.pending.has(key)) {
      const job = this.#loadAnim(id, anim, shiny).finally(() => this.pending.delete(key));
      this.pending.set(key, job);
    }
    const job = this.pending.get(key);
    if (!shiny) return job;
    return job.then(
      (meta) => meta ?? this.getAnim(id, anim),
      async (err) => {
        const normal = await this.getAnim(id, anim);
        if (!normal) throw err;
        return { ...normal, retry: true };
      },
    );
  }

  async #loadAnim(id, anim, shiny) {
    const dir = path.join(this.dir, "pmd-v2");
    await fsp.mkdir(dir, { recursive: true });
    const tag = `${id}${shiny ? "s" : ""}`;
    const metaFile = path.join(dir, `${tag}-${anim}.json`);
    const pngFile = path.join(dir, `${tag}-${anim}.png`);
    let cached;
    try {
      cached = JSON.parse(await fsp.readFile(metaFile, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
    }
    // Older missing:true entries also recorded network failures, so recheck those.
    if (cached?.missing === "confirmed") return null;
    if (Array.isArray(cached?.rows) && Array.isArray(cached.durations) && fs.existsSync(pngFile)) {
      return { ...cached, url: pathToFileURL(pngFile).href };
    }
    const saveMeta = async (meta) => {
      const tmp = `${metaFile}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(meta));
      await fsp.rename(tmp, metaFile);
    };
    const markMissing = async () => {
      await saveMeta({ missing: "confirmed" });
      return null;
    };
    const base = `${PMD}/${String(id).padStart(4, "0")}${shiny ? "/0000/0001" : ""}`;
    const xmlFile = path.join(dir, `${tag}-anim.xml`);
    if (!(await this.#download(`${base}/AnimData.xml`, xmlFile))) return markMissing();
    const xml = await fsp.readFile(xmlFile, "utf8");
    if (!/<AnimData[\s>]/.test(xml) || !xml.trimEnd().endsWith("</AnimData>")) {
      await fsp.rm(xmlFile, { force: true });
      throw new Error("Invalid sprite animation data.");
    }
    const spec = parseAnim(xml, anim);
    if (!spec) return markMissing();
    // A CopyOf animation shares another animation's sheet; parseAnim resolves the name.
    if (!(await this.#download(`${base}/${spec.name}-Anim.png`, pngFile))) return markMissing();
    const img = this.loadImage(pngFile);
    const { width, height } = img.getSize();
    if (width < spec.fw || height < spec.fh) {
      await fsp.rm(pngFile, { force: true });
      throw new Error("Invalid sprite animation sheet.");
    }
    const { name: _name, ...frames } = spec;
    const meta = { ...frames, sheetW: width, sheetH: height, rows: measureRows(img.toBitmap(), width, height, spec.fw, spec.fh) };
    await saveMeta(meta);
    return { ...meta, url: pathToFileURL(pngFile).href };
  }

  /** Fetches both still and animated sprites for each id, a few at a time. */
  async prefetch(ids, shinyIds = new Set()) {
    const jobs = [...new Set(ids)].flatMap((id) => [
      { id, animated: false, shiny: shinyIds.has(id) },
      { id, animated: true, shiny: shinyIds.has(id) },
    ]);
    for (let i = 0; i < jobs.length; i += 6) {
      await Promise.allSettled(jobs.slice(i, i + 6).map((j) => this.get(j.id, j)));
    }
  }
}

module.exports = { SpriteCache, remotePath, parseAnim, measureRows };
