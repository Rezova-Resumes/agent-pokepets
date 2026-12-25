"use strict";
// Plays PMD SpriteCollab animations on a <div>. The element is positioned so the Pokémon's feet
// sit on its parent's (0, 0) point, which the stylesheet places on the floor.
//
// Sheets have one row per direction: Down, DownRight, Right, UpRight, Up, UpLeft, Left, DownLeft.
// Durations are in game frames (1/60 s).
window.PmdActor = (() => {
  const metaCache = new Map();
  const RETRY_MS = 30_000;
  // Loaded after Idle. Only the first row of names exists for every Pokémon; the rest are
  // used when present (Pose, Pain, Wake) and fall back otherwise.
  const EXTRA = ["Walk", "Sleep", "Hop", "Hurt", "Charge", "Attack", "Pose", "Pain", "Wake", "Nod", "DeepBreath"];

  function loadMeta(id, anim, shiny) {
    const key = `${id}:${anim}:${shiny ? 1 : 0}`;
    if (!metaCache.has(key)) {
      metaCache.set(key, window.pokepets.pmdAnim(id, anim, { shiny }).then(
        (meta) => {
          if (meta?.retry) metaCache.delete(key);
          return meta;
        },
        (err) => {
          metaCache.delete(key);
          throw err;
        },
      ));
    }
    return metaCache.get(key);
  }

  /** Screen direction (dx, dy) → sheet row. */
  function rowFor(dx, dy) {
    const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
    return ((Math.round((90 - deg) / 45) % 8) + 8) % 8;
  }

  /** A single still image used as a one-frame "sheet" when PMD has no sprite. */
  function fallbackMeta(url) {
    return { fw: 96, fh: 96, durations: [60], sheetW: 96, sheetH: 96, rows: [{ foot: 84, cx: 48, top: 22, left: 20, right: 76 }], url, fallback: true };
  }

  class Actor {
    constructor(el) {
      this.el = el;
      this.id = null;
      this.shiny = false;
      this.scale = 4;
      this.anims = {};
      this.current = null; // { name, row, frame, acc, loop, onDone, speed }
      this.frozen = false;
      this.token = 0;
      this.retryAt = Infinity;
    }

    /** Loads a species. `scaleFor(bodyHeight)` picks the pixel scale. Resolves to the body box. */
    async setSpecies(id, shiny, scaleFor, fallbackUrl) {
      const token = ++this.token;
      this.retryAt = Infinity;
      const scheduleRetry = () => {
        if (token === this.token && this.retryAt === Infinity) this.retryAt = Date.now() + RETRY_MS;
      };
      const get = (name) => loadMeta(id, name, shiny).then(
        (meta) => {
          if (meta?.retry) scheduleRetry();
          return meta;
        },
        () => {
          scheduleRetry();
          return null;
        },
      );
      let idle = await get("Idle");
      if (token !== this.token) return null;
      if (!idle) idle = await get("Walk");
      if (token !== this.token) return null;
      if (!idle && fallbackUrl) {
        const url = await fallbackUrl().catch(() => {
          scheduleRetry();
          return null;
        });
        if (token !== this.token) return null;
        if (url) idle = fallbackMeta(url);
      }
      if (!idle) return null;
      this.id = id;
      this.shiny = shiny;
      this.anims = { Idle: idle };
      const r = idle.rows[0];
      const bodyH = r.foot - r.top + 1;
      this.scale = idle.fallback ? 2 : scaleFor(bodyH);
      this.current = null;
      this.play("Idle", { row: 0 });
      // Load the rest in the background; anything missing falls back to Idle.
      if (!idle.fallback) {
        for (const name of EXTRA) {
          get(name).then((m) => {
            if (token === this.token && m) this.anims[name] = m;
          });
        }
      }
      return this.box();
    }

    /** Body size in CSS pixels, from the idle pose facing down. */
    box() {
      const m = this.anims.Idle;
      if (!m) return { w: 0, h: 0 };
      const r = m.rows[0];
      return { w: (r.right - r.left + 1) * this.scale, h: (r.foot - r.top + 1) * this.scale };
    }

    /** Half the body width in a given idle direction (sideways poses are wider). */
    halfWidth(row = 0) {
      const m = this.anims.Idle;
      if (!m) return 0;
      const r = m.rows[row] ?? m.rows[0];
      return Math.max(r.cx - r.left, r.right + 1 - r.cx) * this.scale;
    }

    /** Body height in a given idle direction (some stand taller sideways). */
    bodyHeight(row = 0) {
      const m = this.anims.Idle;
      if (!m) return 0;
      const r = m.rows[row] ?? m.rows[0];
      return (r.foot - r.top + 1) * this.scale;
    }

    has(name) {
      return Boolean(this.anims[name]);
    }

    /**
     * Starts an animation. Non-looping ones call onDone at the end. `still` shows one frame
     * (`frame`, default 0) without animating, e.g. a standing pose or a walk driven by drag distance.
     */
    play(name, { row, loop = true, onDone = null, speed = 1, restart = false, still = false, frame = 0 } = {}) {
      const meta = this.anims[name] ?? this.anims.Idle;
      if (!meta) return;
      const actual = this.anims[name] ? name : "Idle";
      const c = this.current;
      const nextRow = Math.min(row ?? c?.row ?? 0, Math.max(0, meta.rows.length - 1));
      if (c && c.name === actual && !restart && loop && c.loop) {
        c.row = nextRow;
        c.speed = still ? 0 : speed;
        if (still) c.frame = frame % meta.durations.length;
        this.draw();
        return;
      }
      this.current = { name: actual, meta, row: nextRow, frame: still ? frame % meta.durations.length : 0, acc: 0, loop, onDone, speed: still ? 0 : speed };
      this.el.style.backgroundImage = `url("${meta.url}")`;
      this.draw();
    }

    frames(name) {
      return (this.anims[name] ?? this.anims.Idle)?.durations.length ?? 1;
    }

    /** Total length of an animation in ms. */
    duration(name) {
      const m = this.anims[name];
      return m ? (m.durations.reduce((a, b) => a + b, 0) * 1000) / 60 : 0;
    }

    setRow(row) {
      if (!this.current) return;
      this.current.row = Math.min(row, Math.max(0, this.current.meta.rows.length - 1));
    }

    freeze(on) {
      this.frozen = on;
      if (on && this.current) {
        this.current.frame = 0;
        this.draw();
      }
    }

    tick(dt) {
      const c = this.current;
      if (!c || this.frozen) return;
      const d = c.meta.durations;
      c.acc += (dt / (1000 / 60)) * c.speed;
      let guard = 0;
      while (c.acc >= d[c.frame] && guard++ < 50) {
        c.acc -= d[c.frame];
        if (c.frame + 1 >= d.length) {
          if (!c.loop) {
            const done = c.onDone;
            c.onDone = null;
            c.acc = 0;
            this.draw();
            if (done) done();
            return;
          }
          c.frame = 0;
        } else {
          c.frame += 1;
        }
      }
      this.draw();
    }

    draw() {
      const c = this.current;
      if (!c) return;
      const { meta } = c;
      const s = this.scale;
      const r = meta.rows[c.row] ?? meta.rows[0];
      const st = this.el.style;
      st.width = `${meta.fw * s}px`;
      st.height = `${meta.fh * s}px`;
      st.left = `${-r.cx * s}px`;
      st.bottom = `${-(meta.fh - 1 - r.foot) * s}px`;
      st.backgroundSize = `${meta.sheetW * s}px ${meta.sheetH * s}px`;
      st.backgroundPosition = `${-c.frame * meta.fw * s}px ${-c.row * meta.fh * s}px`;
    }
  }

  return { Actor, rowFor, loadMeta };
})();
