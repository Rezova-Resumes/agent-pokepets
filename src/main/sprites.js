"use strict";
// Downloads Pokémon sprites from the PokeAPI/sprites repo on first use and caches them locally.
// Black/White sprites: a still 96×96 PNG and a gently animated GIF for every Gen 1–5 Pokémon.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const BASE = "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon";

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

module.exports = { SpriteCache, remotePath };
