"use strict";
const fs = require("node:fs");
const path = require("node:path");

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
    fs.renameSync(tmp, this.file);
    this.data = data;
    clearTimeout(this.timer);
    this.timer = null;
  }

  saveSoon(delayMs = 1500) {
    if (this.timer) return;
    this.timer = setTimeout(() => this.save(), delayMs);
  }

  flush() {
    if (this.timer) this.save();
  }
}

module.exports = { JsonStore };
