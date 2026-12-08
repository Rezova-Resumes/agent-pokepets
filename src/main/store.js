"use strict";
const fs = require("node:fs");
const path = require("node:path");

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Atomic file replace with short retry backoff for Windows antivirus/indexer locks. */
function renameWithRetry(src, dst, { retries = 5, baseDelayMs = 20 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!retryable || attempt >= retries) throw err;
      sleepSync(baseDelayMs * (attempt + 1));
    }
  }
}

/** Small JSON file store with atomic writes (write to a temp file, then rename). */
class JsonStore {
  constructor(file, defaults) {
    this.file = file;
    this.data = structuredClone(defaults);
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      this.data = { ...this.data, ...raw };
    } catch (err) {
      if (err.code !== "ENOENT") {
        // Keep the unreadable file for inspection instead of silently overwriting it.
        try {
          fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`);
        } catch {}
      }
    }
    this.timer = null;
  }

  save(data = this.data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    renameWithRetry(tmp, this.file);
    this.data = data;
    clearTimeout(this.timer);
    this.timer = null;
  }

  saveSoon(delayMs = 1500) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      try {
        this.save();
      } catch (err) {
        console.error(`[store] Failed to save ${this.file}:`, err.message);
      }
    }, delayMs);
  }

  flush() {
    if (this.timer) {
      try {
        this.save();
      } catch (err) {
        console.error(`[store] Failed to flush ${this.file}:`, err.message);
      }
    }
  }
}

module.exports = { JsonStore, renameWithRetry };
