"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TRANSCRIPT_WINDOW = 4 * 1024 * 1024;

/** The permission hook precedes routing to the reviewer. Only trust the matching turn record. */
function usesCodexAutoReview({ session_id, turn_id, transcript_path }, codexHome) {
  if (typeof session_id !== "string" || !session_id || typeof turn_id !== "string" || !turn_id ||
      typeof transcript_path !== "string" || !path.isAbsolute(transcript_path)) return false;

  try {
    const sessions = fs.realpathSync(path.join(codexHome || path.join(os.homedir(), ".codex"), "sessions"));
    const transcript = fs.realpathSync(transcript_path);
    if (!transcript.startsWith(sessions + path.sep) || !path.basename(transcript).endsWith(`-${session_id}.jsonl`)) return false;
    const fd = fs.openSync(transcript, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return false;
      const start = Math.max(0, stat.size - TRANSCRIPT_WINDOW);
      const tail = Buffer.alloc(stat.size - start);
      const length = fs.readSync(fd, tail, 0, tail.length, start);
      const lines = tail.toString("utf8", 0, length).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"turn_context"')) continue;
        let entry;
        try { entry = JSON.parse(lines[i]); } catch { continue; }
        if (entry?.type === "turn_context" && entry.payload?.turn_id === turn_id) {
          return entry.payload.approvals_reviewer === "auto_review";
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing or changed transcript schemas preserve the existing manual-approval alert.
  }
  return false;
}

module.exports = { usesCodexAutoReview };
