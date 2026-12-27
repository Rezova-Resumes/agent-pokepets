"use strict";
// Shared helpers for the pet and panel windows.
window.PP = (() => {
  const spriteCache = new Map();

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`;
    if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
    return String(Math.round(n));
  }

  function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 45) return "just now";
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h`;
    return `${Math.round(h / 24)}d`;
  }

  // Card tags put small white text on the agent's color, which needs 4.5:1. `tag` is a darker
  // shade of the same hue for the tag only (`color` stays the brand color for charts and dots);
  // `ink: "dark"` marks colors too light for white at all, which get dark text instead.
  const AGENTS = {
    claude: { label: "Claude", color: "#d97757", tag: "#c2512c" },
    codex: { label: "Codex", color: "#6b7280" },
    antigravity: { label: "Antigravity", color: "#5376da" },
    kiro: { label: "Kiro", color: "#8b5cf6" },
    copilot: { label: "GitHub Copilot", color: "#8250df" },
    cursor: { label: "Cursor", color: "#3b82f6", tag: "#196cf4" },
    opencode: { label: "OpenCode", color: "#10b981", ink: "dark" },
    junie: { label: "Junie", color: "#14b8a6", ink: "dark" },
    devin: { label: "Devin", color: "#6366f1" },
    cline: { label: "Cline", color: "#0ea5e9", ink: "dark" },
    pi: { label: "Pi", color: "#e11d48" },
    muse: { label: "Muse Code", color: "#0866ff" },
    fx: { label: "fx", color: "#f59e0b", ink: "dark" },
    grok: { label: "Grok", color: "#111827" },
    gemini: { label: "Gemini", color: "#4f8df7", tag: "#1e6df5" },
  };
  const agentInfo = (a) => AGENTS[a] ?? { label: a ? a[0].toUpperCase() + a.slice(1) : "Agent", color: "#9ca3af" };

  const STATUS = {
    waiting: { label: "Needs you", color: "var(--amber)" },
    working: { label: "Working", color: "var(--blue)" },
    ready: { label: "Ready for review", color: "var(--green)" },
    error: { label: "Failed", color: "var(--red)" },
    idle: { label: "Idle", color: "var(--muted)" },
  };

  async function sprite(id, opts = {}) {
    const key = `${id}:${opts.animated ? 1 : 0}:${opts.shiny ? 1 : 0}`;
    if (!spriteCache.has(key)) {
      spriteCache.set(
        key,
        window.pokepets.sprite(id, opts).catch((err) => {
          spriteCache.delete(key);
          throw err;
        }),
      );
    }
    return spriteCache.get(key);
  }

  // Waits before asking again for a sprite that failed to download; the last one repeats.
  const SPRITE_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 300_000];
  const spriteRetries = new WeakMap(); // image -> its one waiting retry

  /**
   * Sets an <img> to a sprite, ignoring stale results if called again quickly. A failed download is
   * retried for as long as the image is on the page and still wants that sprite.
   */
  async function setSprite(img, id, opts, attempt = 0) {
    const token = `${id}:${JSON.stringify(opts)}`;
    img.dataset.want = token;
    clearTimeout(spriteRetries.get(img));
    let failed = false;
    const url = await sprite(id, opts).catch(() => {
      failed = true;
      return null;
    });
    if (img.dataset.want !== token) return;
    if (url) {
      if (opts?.pixelScale) {
        // BW stills are 96×96 frames; animated GIFs are tightly cropped. Scale both by the same
        // factor so the Pokémon stays the same size when it starts or stops moving.
        const k = opts.pixelScale;
        img.onload = () => {
          img.style.width = `${img.naturalWidth * k}px`;
          img.style.height = `${img.naturalHeight * k}px`;
          img.style.marginBottom = opts.animated ? "0px" : `${-Math.round(13 * k)}px`; // BW stills have ~13px of empty space under the feet
        };
      }
      if (img.src !== url) img.src = url;
      else if (img.complete && img.onload) img.onload();
      img.classList.remove("missing");
    } else if (opts?.animated) {
      return setSprite(img, id, { ...opts, animated: false });
    } else {
      img.removeAttribute("src");
      img.classList.add("missing");
      if (failed) {
        const wait = SPRITE_RETRY_MS[Math.min(attempt, SPRITE_RETRY_MS.length - 1)];
        clearTimeout(spriteRetries.get(img));
        const timer = setTimeout(() => {
          if (img.isConnected && img.dataset.want === token) setSprite(img, id, opts, attempt + 1);
        }, wait * (1 + Math.random() / 2)); // spread out, so a full Party doesn't ask all at once
        spriteRetries.set(img, timer);
      }
    }
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "style") node.style.cssText = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(node.dataset, v);
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) if (c != null && c !== false) node.append(c.nodeType ? c : document.createTextNode(String(c)));
    return node;
  }

  return { fmtTokens, ago, agentInfo, STATUS, sprite, setSprite, el };
})();
