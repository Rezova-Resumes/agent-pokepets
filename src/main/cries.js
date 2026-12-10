"use strict";
// Pokémon cries from the PokeAPI/cries repo, downloaded on first use and cached like sprites.
// One small .ogg per species; nothing is fetched until Sounds is turned on.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const BASE = "https://raw.githubusercontent.com/PokeAPI/cries/main/cries/pokemon/latest";
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BYTES = 512 * 1024; // cries are 10–60 KB; anything bigger isn't one

class CryCache {
  constructor(dir, { fetchImpl = fetch } = {}) {
    this.dir = dir;
    this.fetch = fetchImpl;
    this.pending = new Map();
  }

  localFile(id) {
    return path.join(this.dir, `${id}.ogg`);
  }

  /** Resolves to a file:// URL, or null if this species has no cry. Temporary failures reject. */
  async get(id) {
    if (!Number.isInteger(id) || id < 1) throw new Error("bad id");
    const file = this.localFile(id);
    if (fs.existsSync(file)) return pathToFileURL(file).href;
    if (!this.pending.has(file)) {
      const job = this.#download(`${BASE}/${id}.ogg`, file).finally(() => this.pending.delete(file));
      this.pending.set(file, job);
    }
    return (await this.pending.get(file)) ? pathToFileURL(file).href : null;
  }

  async #download(url, file) {
    const res = await this.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status === 404 || res.status === 410) return false;
    if (!res.ok) throw new Error(`Cry server returned HTTP ${res.status}.`);
    const buf = Buffer.from(await res.arrayBuffer());
    // Ogg files start with "OggS"; refuse anything else (an HTML error page, a redirect body).
    if (buf.length > MAX_BYTES || buf.subarray(0, 4).toString("latin1") !== "OggS") throw new Error("Invalid cry file.");
    await fsp.mkdir(this.dir, { recursive: true });
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, file);
    return true;
  }
}

module.exports = { CryCache, BASE };
