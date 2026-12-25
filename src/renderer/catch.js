"use strict";
// The catch: the pet throws a ball at the wild Pokémon, which is pulled in; the ball drops,
// wobbles, clicks shut and flies back to the encounter's card. pet.js decides when to play it.
//
// Positions are relative to the wild Pokémon's feet, so the scene stays together when the pet is
// dragged. Animations here are started from script, which the stylesheet's reduced-motion rules
// don't reach: the caller must not play this when motion is off.
window.CatchScene = (() => {
  const PIXELS = [
    "...#####...",
    ".##RRRRR##.",
    ".#RwwRRRR#.",
    "#RwRRRRRRR#",
    "#RRR###RRR#",
    "#####W#####",
    "#WWW###WWW#",
    "#WWWWWWWWW#",
    ".#WWWWWWG#.",
    ".##WWWGG##.",
    "...#####...",
  ];
  const COLORS = { "#": "#181818", R: "#e3350d", w: "#ff9c84", W: "#f6f6f6", G: "#bfc3cc" };
  const SIZE = PIXELS.length;
  const LID_ROWS = 5;
  const WHITE = "brightness(0) invert(1)";
  const OPEN = "translateY(-27%) rotate(-14deg)";

  /** Draws some rows of the ball, so the lid and the base can move apart. */
  function drawBall(canvas, from, to) {
    canvas.width = SIZE;
    canvas.height = to - from;
    const ctx = canvas.getContext("2d");
    for (let y = from; y < to; y++) {
      [...PIXELS[y]].forEach((c, x) => {
        if (!COLORS[c]) return;
        ctx.fillStyle = COLORS[c];
        ctx.fillRect(x, y - from, 1, 1);
      });
    }
  }

  /** A front-facing picture of a Pokémon, cropped from its idle sheet to fit `size` pixels. */
  function portrait(meta, size) {
    const r = meta.rows[0];
    const w = r.right - r.left + 1;
    const h = r.foot - r.top + 1;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const scale = Math.min(2, size / Math.max(w, h));
    canvas.style.width = `${w * scale}px`;
    canvas.style.height = `${h * scale}px`;
    const img = new Image();
    img.onload = () => canvas.getContext("2d").drawImage(img, r.left, r.top, w, h, 0, 0, w, h);
    img.src = meta.url;
    return canvas;
  }

  const run = (el, frames, duration, easing = "ease") => el.animate(frames, { duration, easing, fill: "forwards" });
  const at = (x, y) => `translate(${x}px, ${y}px)`;

  /**
   * Plays the throw through to the click and the flight home. `els` are the #ball parts and the
   * wild Pokémon's body. `wait(ms)` resolves to false once the scene has been skipped, and
   * nothing more happens after that. The caller clears everything up with `reset`.
   */
  async function play(els, { from, wildHeight, ballSize, wobbles, rare, wait, onThrow, onCaught, target }) {
    const { ball, arc, body, lid, glow, shadow, ring, stars, wild } = els;
    drawBall(lid, 0, LID_ROWS);
    drawBall(els.base, LID_ROWS, SIZE);
    ball.style.setProperty("--ball", `${ballSize}px`);

    // Wind up, then throw in an arc: steady sideways, rising and falling.
    onThrow();
    if (!(await wait(230))) return;
    const hitY = Math.min(0, -wildHeight / 2 + ballSize / 2);
    const top = Math.min(from.y, hitY) - ballSize;
    ball.classList.remove("hidden");
    run(ball, [{ transform: at(from.x, 0) }, { transform: at(0, 0) }], 440, "linear");
    run(arc, [
      { transform: at(0, from.y), easing: "cubic-bezier(0.2, 0.7, 0.5, 1)" },
      { transform: at(0, top), offset: 0.45, easing: "cubic-bezier(0.5, 0, 0.8, 0.4)" },
      { transform: at(0, hitY) },
    ], 440, "linear");
    const spin = run(body, [{ transform: "none" }, { transform: `rotate(${from.x > 0 ? -540 : 540}deg)` }], 440, "linear");
    if (!(await wait(440))) return;

    // Hit: the ball recoils and opens, and the Pokémon turns white and shrinks into it.
    spin.cancel();
    const recoil = hitY - ballSize * 0.8;
    run(arc, [{ transform: at(0, hitY) }, { transform: at(0, recoil) }], 200, "ease-out");
    run(lid, [{ transform: "none" }, { transform: OPEN }], 120);
    run(glow, [{ opacity: 0 }, { opacity: 1 }], 100);
    wild.style.transformOrigin = `0 ${recoil - ballSize / 2}px`;
    run(wild, [
      { filter: WHITE, transform: "none" },
      { filter: WHITE, transform: "scale(1.04)", offset: 0.3 },
      { filter: WHITE, transform: "scale(0.04)" },
    ], 420, "ease-in");
    if (!(await wait(430))) return;
    onCaught();
    run(lid, [{ transform: OPEN }, { transform: "none" }], 80);
    run(glow, [{ opacity: 1 }, { opacity: 0 }], 120);
    if (!(await wait(110))) return;

    // Drop and bounce.
    run(shadow, [{ opacity: 0 }, { opacity: 1 }], 260);
    run(arc, [
      { transform: at(0, recoil), easing: "ease-in" },
      { transform: at(0, 0), offset: 0.42, easing: "ease-out" },
      { transform: at(0, -ballSize / 2), offset: 0.62, easing: "ease-in" },
      { transform: at(0, 0), offset: 0.8, easing: "ease-out" },
      { transform: at(0, -ballSize / 8), offset: 0.9, easing: "ease-in" },
      { transform: at(0, 0) },
    ], 560, "linear");
    if (!(await wait(760))) return;

    // Wobbles, with a held beat after each. The last beat is longer.
    for (let i = 0; i < wobbles; i++) {
      const k = i % 2 ? -1 : 1;
      body.animate([
        { transform: "none" },
        { transform: `translateX(${-4 * k}px) rotate(${-20 * k}deg)`, offset: 0.3 },
        { transform: `translateX(${3 * k}px) rotate(${13 * k}deg)`, offset: 0.65 },
        { transform: "none" },
      ], { duration: 340, easing: "ease-in-out" });
      if (!(await wait(340 + (i === wobbles - 1 ? 330 : 260)))) return;
    }

    // Click: caught.
    body.animate([
      { filter: "brightness(1)", transform: "none" },
      { filter: "brightness(0.55)", transform: "scale(1.08, 0.9)", offset: 0.3 },
      { filter: "brightness(1)", transform: "none" },
    ], { duration: 360 });
    run(ring, [{ opacity: 0.9, transform: "scale(0.4)" }, { opacity: 0, transform: `scale(${rare ? 2.4 : 1.5})` }], 420, "ease-out");
    const burst = [...stars].slice(0, rare ? 7 : 3);
    const reach = ballSize * (rare ? 1.6 : 1.1);
    burst.forEach((star, i) => {
      const angle = ((-150 + (120 * i) / (burst.length - 1)) * Math.PI) / 180;
      const [x, y] = [Math.cos(angle) * reach, Math.sin(angle) * reach];
      run(star, [
        { opacity: 1, transform: "scale(0.3)" },
        { opacity: 1, transform: `${at(x, y)} scale(1)`, offset: 0.55 },
        { opacity: 0, transform: `${at(x * 1.1, y * 0.85)} scale(0.5)` },
      ], 620, "ease-out");
    });
    if (!(await wait(560))) return;

    // Fly home to the card. Skipped if the card was dismissed.
    const to = target()?.getBoundingClientRect();
    if (!to) return;
    const box = body.getBoundingClientRect();
    const dx = to.left + to.width / 2 - (box.left + box.width / 2);
    const dy = to.top + to.height / 2 - (box.top + box.height / 2);
    run(shadow, [{ opacity: 1 }, { opacity: 0 }], 150);
    run(ball, [{ transform: at(0, 0) }, { transform: at(dx, 0) }], 380, "ease-in-out");
    run(arc, [{ transform: at(0, 0) }, { transform: at(0, dy) }], 380, "cubic-bezier(0.3, 0.8, 0.5, 1)");
    run(body, [{ transform: "none" }, { transform: "scale(0.75)" }], 380);
    await wait(380);
  }

  /** Hides the ball and drops every animation the scene left behind. */
  function reset({ ball, wild }) {
    ball.classList.add("hidden");
    for (const a of [...ball.getAnimations({ subtree: true }), ...wild.getAnimations()]) a.cancel();
    wild.style.transformOrigin = "";
  }

  /** The closed ball, one canvas pixel per ball pixel. */
  function ballImage() {
    const canvas = document.createElement("canvas");
    drawBall(canvas, 0, SIZE);
    return canvas;
  }

  /** The ball that stands for a waiting wild Pokémon. `drop` lets it fall in and wobble once. */
  function ballIcon({ rare = false, drop = false } = {}) {
    const icon = document.createElement("span");
    icon.className = "wild-ball";
    icon.classList.toggle("rare", rare);
    icon.setAttribute("aria-hidden", "true");
    const ball = ballImage();
    ball.className = "tile-ball";
    if (drop) {
      ball.classList.add("arrive");
      // Without the class, moving the card in the stack can't drop the ball in again.
      ball.addEventListener("animationend", () => ball.classList.remove("arrive"));
    }
    icon.append(ball, document.createElement("i"), document.createElement("i"));
    return icon;
  }

  // Resting on the ball shows the Pokémon's silhouette. The pause keeps it a choice: crossing the
  // ball on the way to something else gives nothing away.
  const PEEK_DELAY_MS = 400;
  let peekIcon = null;
  let peekTimer = null;

  /** The pointer is on this icon now (null for none). `option` is the Pokémon to show, if any. */
  function peek(icon, option) {
    if (icon === peekIcon) return;
    clearTimeout(peekTimer);
    peekIcon?.classList.remove("peek");
    peekIcon = icon;
    if (icon && option) peekTimer = setTimeout(() => showSilhouette(icon, option), PEEK_DELAY_MS);
  }

  async function showSilhouette(icon, { speciesId, shiny }) {
    if (!icon.querySelector(".shape")) {
      const meta = await window.PmdActor.loadMeta(speciesId, "Idle", Boolean(shiny)).catch(() => null);
      if (!meta?.url || icon.querySelector(".shape")) return;
      const shape = portrait(meta, 42);
      shape.className = "shape";
      icon.prepend(shape);
      void shape.offsetWidth; // so the first peek fades in too
    }
    if (icon === peekIcon) icon.classList.add("peek");
  }

  return { play, reset, portrait, ballImage, ballIcon, peek };
})();
