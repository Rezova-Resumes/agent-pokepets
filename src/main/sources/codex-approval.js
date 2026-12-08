"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CHUNK_SIZE = 256 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const TURN_CONTEXT_NEEDLE = Buffer.from('"turn_context"');

function parseTurnContext(lineBuf, turnId) {
  if (!lineBuf.includes(TURN_CONTEXT_NEEDLE)) return null;
  let entry;
  try {
    entry = JSON.parse(lineBuf.toString("utf8"));
  } catch {
    return null;
  }
  if (entry?.type === "turn_context" && entry.payload?.turn_id === turnId) {
    return entry.payload.approvals_reviewer === "auto_review";
  }
  return null;
}

function readExact(fd, buf, position, length) {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return false;
    total += n;
  }
  return true;
}

function findTurnAutoReview(fd, fileSize, turnId) {
  if (fileSize <= 0) return false;
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, fileSize));
  let pos = fileSize;
  let carryChunks = [];
  let carryBytes = 0;
  let discardCarry = false;

  while (pos > 0) {
    const toRead = Math.min(buf.length, pos);
    pos -= toRead;
    if (!readExact(fd, buf, pos, toRead)) return false;
    const view = buf.subarray(0, toRead);
    const lastNl = view.lastIndexOf(0x0a);

    if (lastNl === -1) {
      if (!discardCarry) {
        if (carryBytes + toRead > MAX_LINE_BYTES) {
          discardCarry = true;
          carryChunks = [];
          carryBytes = 0;
        } else {
          carryChunks.push(Buffer.from(view));
          carryBytes += toRead;
        }
      }
      continue;
    }

    // Complete the line straddling the end of this chunk and the start of the next.
    if (!discardCarry) {
      const right = view.subarray(lastNl + 1);
      const totalLen = right.length + carryBytes;
      if (totalLen > 0 && totalLen <= MAX_LINE_BYTES) {
        let line;
        if (carryChunks.length === 0) {
          line = right;
        } else if (right.length === 0 && carryChunks.length === 1) {
          line = carryChunks[0];
        } else {
          const parts = right.length > 0 ? [right] : [];
          for (let i = carryChunks.length - 1; i >= 0; i--) parts.push(carryChunks[i]);
          line = Buffer.concat(parts, totalLen);
        }
        const match = parseTurnContext(line, turnId);
        if (match !== null) return match;
      }
    }
    carryChunks = [];
    carryBytes = 0;
    discardCarry = false;

    // Scan complete lines wholly contained inside this chunk from latest to earliest.
    const firstNl = view.indexOf(0x0a);
    let endLimit = lastNl;
    while (endLimit > firstNl + 1) {
      const relHit = view.subarray(firstNl + 1, endLimit).lastIndexOf(TURN_CONTEXT_NEEDLE);
      if (relHit === -1) break;
      const hit = firstNl + 1 + relHit;
      const lineStart = view.lastIndexOf(0x0a, hit - 1) + 1;
      const lineEnd = view.indexOf(0x0a, hit);
      const match = parseTurnContext(view.subarray(lineStart, lineEnd), turnId);
      if (match !== null) return match;
      endLimit = lineStart - 1;
    }

    // Carry the leading partial line into the previous chunk (or evaluate it at start of file).
    if (firstNl > 0) {
      carryChunks.push(Buffer.from(view.subarray(0, firstNl)));
      carryBytes = firstNl;
    }
  }

  if (!discardCarry && carryBytes > 0) {
    const line = carryChunks.length === 1
      ? carryChunks[0]
      : Buffer.concat(carryChunks.reverse(), carryBytes);
    const match = parseTurnContext(line, turnId);
    if (match !== null) return match;
  }
  return false;
}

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
      return findTurnAutoReview(fd, stat.size, turn_id);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing or changed transcript schemas preserve the existing manual-approval alert.
  }
  return false;
}

module.exports = { usesCodexAutoReview, CHUNK_SIZE, MAX_LINE_BYTES };
