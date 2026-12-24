"use strict";
// Finds a Claude Code session's real title, and its thread in the Claude desktop app.
//
// Claude Code keeps one small file per running process in ~/.claude/sessions. For sessions the
// desktop app runs, it names the app's own session id (local_…), which the hooks don't report.
// The app keeps that session's sidebar title in its data folder. Both formats are internal to
// Claude, so anything missing or unexpected just leaves the prompt as title and the app as target.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CLAUDE_DESKTOP_BUNDLE_ID = "com.anthropic.claudefordesktop";
const HOST_SESSION_ID = /^local_[A-Za-z0-9-]{1,64}$/;
const REGISTRY_LIMIT = 64 * 1024;
const METADATA_LIMIT = 8 * 1024 * 1024;

const oneLine = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 90) : "");

function desktopDataDir(home, env, platform) {
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Claude");
  if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude");
  return path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "Claude");
}

function readJson(file, limit) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= limit ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  } catch {
    return null; // missing, or caught mid-write
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

class ClaudeSessions {
  constructor({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
    this.registry = path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude"), "sessions");
    this.metadata = path.join(desktopDataDir(home, env, platform), "claude-code-sessions");
    this.titles = new Map(); // host session id -> { file, mtimeMs, title }
  }

  /** `{ title, url }` for a running session (either may be null), or null if Claude doesn't list it. */
  lookup(sessionId) {
    let entry = null;
    for (const name of listDir(this.registry)) {
      if (!/^\d+\.json$/.test(name)) continue;
      const found = readJson(path.join(this.registry, name), REGISTRY_LIMIT);
      // A resumed session can leave a dead process's file behind.
      if (found?.sessionId === sessionId && (!entry || (found.startedAt ?? 0) > (entry.startedAt ?? 0))) entry = found;
    }
    if (!entry) return null;
    if (entry.entrypoint === "claude-desktop") {
      const hostId = HOST_SESSION_ID.test(entry.hostSessionId ?? "") ? entry.hostSessionId : null;
      return {
        title: (hostId && this.#desktopTitle(hostId)) || oneLine(entry.name) || null,
        url: hostId ? `claude://code/continue?session=${hostId}` : null,
      };
    }
    // Elsewhere only a name someone chose (/rename, --name) beats the prompt.
    return { title: (entry.nameSource === "user" && oneLine(entry.name)) || null, url: null };
  }

  // Files are <account>/<organization>/<host session id>.json and can reach hundreds of KB,
  // so a file is parsed again only after it changes.
  #desktopTitle(hostId) {
    const cached = this.titles.get(hostId);
    const file = cached?.file ?? this.#desktopFile(hostId);
    if (!file) return null;
    try {
      const { mtimeMs } = fs.statSync(file);
      if (cached?.mtimeMs === mtimeMs) return cached.title;
      const data = readJson(file, METADATA_LIMIT);
      if (!data) return cached?.title ?? null;
      const title = oneLine(data.title) || null;
      this.titles.set(hostId, { file, mtimeMs, title });
      return title;
    } catch {
      this.titles.delete(hostId);
      return cached?.title ?? null;
    }
  }

  #desktopFile(hostId) {
    for (const account of listDir(this.metadata)) {
      for (const org of listDir(path.join(this.metadata, account))) {
        const file = path.join(this.metadata, account, org, `${hostId}.json`);
        if (fs.existsSync(file)) return file;
      }
    }
    return null;
  }
}

const ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", amp: "&" };
const unescape = (text) => text.replace(/&(lt|gt|quot|apos|#39|amp);/g, (_, name) => ENTITIES[name]);

/**
 * The part of a prompt a person would recognize. The desktop app puts reminders before the
 * typed text and wraps project messages in <wake> or <relay>. Empty when only wrapper is left.
 */
function claudePromptText(prompt) {
  const text = prompt.replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/, "").trim();
  if (/^<wake\s/.test(text)) {
    const message = [...text.matchAll(/<message\s([^>]*)>([\s\S]*?)<\/message>/g)].filter((m) => /\btrigger="true"/.test(m[1])).pop();
    return message ? unescape(message[2]).trim() : "";
  }
  if (/^<relay\s/.test(text)) return unescape(/<note>([\s\S]*?)<\/note>/.exec(text)?.[1] ?? "").trim();
  return text;
}

module.exports = { ClaudeSessions, claudePromptText, CLAUDE_DESKTOP_BUNDLE_ID };
