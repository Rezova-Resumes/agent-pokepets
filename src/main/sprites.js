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
  return { fw, fh, durations };
}

/** For frame 0 of each direction row: the lowest opaque pixel (feet) and horizontal centre. */
function measureRows(bitmap, width, height, fw, fh) {
  const rows = Math.floor(height / fh);
  const out = [];
  for (let r = 0; r < rows; r++) {
    let foot = fh - 1;
    let minX = fw;
    let maxX = -1;
    let found = false;
    for (let y = fh - 1; y >= 0; y--) {
      for (let x = 0; x < fw; x++) {
        const a = bitmap[((r * fh + y) * width + x) * 4 + 3];
        if (a > 16) {
          if (!found) {
            found = true;
            foot = y;
          }
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }
    out.push({ foot: found ? foot : fh - 1, cx: maxX >= 0 ? (minX + maxX + 1) / 2 : fw / 2 });
  }
  return out;
}

function remotePath(id, { animated, shiny }) {
  const bw = "versions/generation-v/black-white";
  if (animated) return `${bw}/animated/${shiny ? "shiny/" : ""}${id}.gif`;
  return `${bw}/${shiny ? "shiny/" : ""}${id}.png`;
}

class SpriteCache {
  constructor(dir) {
    this.dir = dir;
    this.pending = new Map();
    fs.mkdirSync(dir, { recursive: true });
  }

  localFile(id, opts) {
    return path.join(this.dir, remotePath(id, opts).replace(/\//g, "_"));
  }

  /** Resolves to a file:// URL, or null if the sprite can't be fetched (offline). */
  async get(id, opts = {}) {
    const o = { animated: Boolean(opts.animated), shiny: Boolean(opts.shiny) };
    const file = this.localFile(id, o);
    if (fs.existsSync(file)) return pathToFileURL(file).href;
    const key = file;
    if (!this.pending.has(key)) {
      this.pending.set(
        key,
        (async () => {
          try {
            const res = await fetch(`${BASE}/${remotePath(id, o)}`);
            if (!res.ok) return null;
            const buf = Buffer.from(await res.arrayBuffer());
            const tmp = `${file}.tmp`;
            await fsp.writeFile(tmp, buf);
            await fsp.rename(tmp, file);
            return pathToFileURL(file).href;
          } catch {
            return null;
          } finally {
            this.pending.delete(key);
          }
        })(),
      );
    }
    return this.pending.get(key);
  }

  async #download(url, file) {
    if (fs.existsSync(file)) return true;
    try {
      const res = await fetch(url);
      if (!res.ok) return false;
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
      await fsp.rename(tmp, file);
      return true;
    } catch {
      return false;
    }
  }

  /** Walking sheet + metadata for a Pokémon, or null if unavailable. */
  async getWalk(id, { shiny = false } = {}) {
    const key = `walk:${id}:${shiny ? 1 : 0}`;
    if (this.pending.has(key)) return this.pending.get(key);
    const job = (async () => {
      const dir = path.join(this.dir, "pmd");
      await fsp.mkdir(dir, { recursive: true });
      const tag = `${id}${shiny ? "s" : ""}`;
      const metaFile = path.join(dir, `${tag}-walk.json`);
      const pngFile = path.join(dir, `${tag}-walk.png`);
      if (fs.existsSync(metaFile) && fs.existsSync(pngFile)) {
        return { ...JSON.parse(await fsp.readFile(metaFile, "utf8")), url: pathToFileURL(pngFile).href };
      }
      const base = `${PMD}/${String(id).padStart(4, "0")}${shiny ? "/0000/0001" : ""}`;
      const xmlFile = path.join(dir, `${tag}-anim.xml`);
      if (!(await this.#download(`${base}/Walk-Anim.png`, pngFile))) return shiny ? this.getWalk(id) : null;
      if (!(await this.#download(`${base}/AnimData.xml`, xmlFile))) return null;
      const anim = parseAnim(await fsp.readFile(xmlFile, "utf8"), "Walk");
      if (!anim) return null;
      const { nativeImage } = require("electron");
      const img = nativeImage.createFromPath(pngFile);
      const { width, height } = img.getSize();
      if (!width || !height) return null;
      const rows = measureRows(img.toBitmap(), width, height, anim.fw, anim.fh);
      const meta = { ...anim, sheetW: width, sheetH: height, rows };
      await fsp.writeFile(metaFile, JSON.stringify(meta));
      return { ...meta, url: pathToFileURL(pngFile).href };
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }

  /** Fetches both still and animated sprites for each id, a few at a time. */
  async prefetch(ids, shinyIds = new Set()) {
    const jobs = [...new Set(ids)].flatMap((id) => [
      { id, animated: false, shiny: shinyIds.has(id) },
      { id, animated: true, shiny: shinyIds.has(id) },
    ]);
    for (let i = 0; i < jobs.length; i += 6) {
      await Promise.all(jobs.slice(i, i + 6).map((j) => this.get(j.id, j)));
    }
  }
}

module.exports = { SpriteCache, remotePath, parseAnim, measureRows };
