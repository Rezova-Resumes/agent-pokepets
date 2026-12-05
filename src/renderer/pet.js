"use strict";
// The desktop pet and its thread cards (modeled on ChatGPT/Codex pets): a stack of cards
// above the pet for agents that are working, need you, or are ready for review. Click a card
// to open its thread. Hover the pet to perk it up and expand the stack; drag it around.
const api = window.pokepets;
const $ = (id) => document.getElementById(id);
const body = document.body;
const root = $("root");
const sprite = $("sprite"); // animated GIF
const still = $("still"); // first frame of the same GIF, so both are the same size
const bounce = $("bounce");
const walkEl = $("walk");
const hit = $("hit");
const badge = $("badge");
const cardsEl = $("cards");
const moreEl = $("more");

const WIN_W = 340;
const TRAY_W = 296;
const EXPANDED_MAX = 6;
// Multiples of 0.5 keep pixels crisp on 2× displays.
const SCALE = { small: 1.5, medium: 2, large: 2.5 };
const STAGE = { small: 150, medium: 196, large: 240 };

let state = null;
let layout = null;
let lastStatus = new Map();
let initialized = false;
let busy = false; // encounter/evolution animation playing
const queue = [];
let eventCards = []; // transient game cards
let eventSeq = 0;
let expanded = false;
let collapseTimer = null;
let hoverPet = false;
let hoverAny = false;
let dragging = false;
let pressing = false;
let faceTimer = null;
let skipFlip = false;
let loadedKey = null;
let walk = null; // { meta, scale, row, frame, acc, raf, speed, lastMoveAt }
const walkCache = new Map();
const cardEls = new Map(); // id -> element
const itemsById = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const motion = () => state?.settings.animation ?? "calm";
const pixelScale = () => SCALE[state?.settings.petSize] ?? 4 / 3;
const equippedPet = () => state?.game.pets.find((p) => p.uid === state.game.equippedUid) ?? null;

// ---------- sprite ----------

function replay(el, cls, ms) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), ms);
}

function hop() {
  if (motion() === "still") return;
  replay(bounce, "hop", 600);
}

/** Loads the battle sprite: an animated GIF plus a canvas holding its first frame. */
async function loadPetSprite(id, shiny) {
  const key = `${id}:${shiny ? 1 : 0}:${pixelScale()}`;
  if (key === loadedKey) return;
  loadedKey = key;
  const url = (await PP.sprite(id, { animated: true, shiny })) ?? (await PP.sprite(id, { animated: false, shiny }));
  if (loadedKey !== key) return;
  if (!url) {
    still.classList.add("missing");
    return;
  }
  await new Promise((resolve) => {
    sprite.onload = resolve;
    sprite.onerror = resolve;
    sprite.src = url;
    if (sprite.complete && sprite.naturalWidth) resolve();
  });
  if (loadedKey !== key || !sprite.naturalWidth) return;
  const k = pixelScale();
  const w = sprite.naturalWidth * k;
  const h = sprite.naturalHeight * k;
  still.width = sprite.naturalWidth;
  still.height = sprite.naturalHeight;
  const ctx = still.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, still.width, still.height);
  ctx.drawImage(sprite, 0, 0);
  still.classList.remove("missing");
  for (const el of [still, sprite]) {
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
  }
  root.style.setProperty("--sprite-w", `${w}px`);
  root.style.setProperty("--sprite-h", `${h}px`);
}

function renderSprite() {
  if (busy || !state) return;
  const pet = equippedPet();
  if (!pet) {
    still.classList.add("missing");
    return;
  }
  loadPetSprite(pet.speciesId, pet.shiny);
  const mood = state.summary.mood;
  const animated = motion() !== "still" && (hoverPet || dragging || (motion() === "lively" && (mood === "working" || mood === "waiting")));
  body.classList.toggle("show-anim", animated);
}

// ---------- walking while dragged (PMD sheets: 8 direction rows) ----------

async function walkMeta(id, shiny) {
  const key = `${id}:${shiny ? 1 : 0}`;
  if (!walkCache.has(key)) walkCache.set(key, api.walkSprite(id, { shiny }).catch(() => null));
  return walkCache.get(key);
}

function walkScale(meta) {
  const k = pixelScale() * 2.5;
  const max = (STAGE[state.settings.petSize] ?? 196) * 1.1;
  const fit = Math.floor((max / meta.fh) * 2) / 2;
  return Math.max(1, Math.min(k, fit));
}

function drawWalk() {
  const { meta, scale, row, frame } = walk;
  const r = meta.rows[row] ?? meta.rows[0];
  walkEl.style.width = `${meta.fw * scale}px`;
  walkEl.style.height = `${meta.fh * scale}px`;
  walkEl.style.left = `${-r.cx * scale}px`;
  walkEl.style.bottom = `${-(meta.fh - 1 - r.foot) * scale}px`;
  walkEl.style.backgroundSize = `${meta.sheetW * scale}px ${meta.sheetH * scale}px`;
  walkEl.style.backgroundPosition = `${-frame * meta.fw * scale}px ${-row * meta.fh * scale}px`;
}

function walkLoop(t) {
  if (!walk) return;
  const dt = walk.last ? t - walk.last : 16;
  walk.last = t;
  const moving = Date.now() - walk.lastMoveAt < 140 && walk.speed > 0.5;
  if (moving) {
    // Durations are in 1/60 s; faster drags take faster steps.
    walk.acc += (dt / (1000 / 60)) * Math.min(2.2, Math.max(0.7, walk.speed / 5));
    while (walk.acc >= walk.meta.durations[walk.frame]) {
      walk.acc -= walk.meta.durations[walk.frame];
      walk.frame = (walk.frame + 1) % walk.meta.durations.length;
    }
  } else if (walk.frame !== 0) {
    walk.frame = 0;
    walk.acc = 0;
  }
  drawWalk();
  walk.raf = requestAnimationFrame(walkLoop);
}

async function startWalk() {
  const pet = equippedPet();
  if (!pet || motion() === "still") return;
  const meta = await walkMeta(pet.speciesId, pet.shiny);
  if (!meta || !dragging) return;
  walkEl.style.backgroundImage = `url("${meta.url}")`;
  walk = { meta, scale: walkScale(meta), row: walk?.row ?? 0, frame: 0, acc: 0, speed: 0, lastMoveAt: 0, last: 0 };
  drawWalk();
  walkEl.classList.remove("hidden");
  body.classList.add("walking");
  walk.raf = requestAnimationFrame(walkLoop);
}

function stopWalk() {
  if (walk) cancelAnimationFrame(walk.raf);
  walk = null;
  walkEl.classList.add("hidden");
  body.classList.remove("walking");
}

/** Screen motion → PMD row: Down, DownRight, Right, UpRight, Up, UpLeft, Left, DownLeft. */
function directionRow(vx, vy) {
  const deg = (Math.atan2(vy, vx) * 180) / Math.PI;
  return (((Math.round((90 - deg) / 45) % 8) + 8) % 8);
}

// ---------- cards ----------

const TONE = { waiting: "var(--amber)", working: "var(--blue)", ready: "var(--green)", error: "var(--red)", event: "var(--accent)" };

function sessionItem(s) {
  const detail = s.detail ? s.detail : null;
  let line;
  if (s.status === "waiting") line = detail ? `Needs you · ${detail}` : "Needs your input";
  else if (s.status === "working") line = detail || `${PP.agentInfo(s.agent).label} is working…`;
  else if (s.status === "error") line = detail ? `Failed · ${detail}` : "Run failed";
  else line = detail ? `Ready · ${detail}` : "Ready for review";
  return {
    id: s.id,
    kind: "session",
    status: s.status === "idle" ? "ready" : s.status,
    title: s.title,
    line,
    agent: s.agent,
    when: PP.ago(s.status === "working" ? s.startedAt : s.updatedAt),
    dismissable: s.status === "ready" || s.status === "error",
  };
}

function visibleItems() {
  const mode = state?.settings.tray ?? "always";
  const sessions = state?.sessions ?? [];
  let shown = [];
  if (mode === "always") shown = sessions.slice(0, expanded ? EXPANDED_MAX : state.settings.trayMax ?? 3);
  else if (mode === "hover" && expanded) shown = sessions.slice(0, EXPANDED_MAX);
  const items = [...eventCards, ...shown.map(sessionItem)];
  return { items, hidden: sessions.length - shown.length, shownSessions: shown.length };
}

function buildCard() {
  const el = PP.el(
    "div",
    { class: "card", role: "button", tabindex: "-1" },
    PP.el("span", { class: "glyph" }),
    PP.el("div", { class: "text" }, PP.el("div", { class: "title" }), PP.el("div", { class: "line" })),
    PP.el("span", { class: "meta" }, PP.el("span", { class: "agent" }), PP.el("span", { class: "when" }), PP.el("span", { class: "go" }, "›")),
    PP.el("button", { class: "x", type: "button", title: "Dismiss" }, "×"),
  );
  el.addEventListener("click", (e) => {
    const item = itemsById.get(el.dataset.id);
    if (!item) return;
    if (e.target.closest(".x")) {
      e.stopPropagation();
      if (item.kind === "event") removeEventCard(item.id);
      else api.dismissSession(item.id);
      return;
    }
    if (item.kind === "event") {
      removeEventCard(item.id);
      api.togglePanel(item.action === "party" ? "party" : "agents");
    } else {
      api.openSession(item.id);
    }
  });
  el.addEventListener("animationend", (e) => {
    if (e.animationName.startsWith("card-in")) el.classList.remove("enter");
  });
  return el;
}

function updateCard(el, item, isNew) {
  const prevStatus = el.dataset.status;
  el.dataset.id = item.id;
  el.dataset.status = item.status;
  el.style.setProperty("--tone", TONE[item.status] ?? TONE.working);
  el.style.setProperty("--agent", item.agent ? PP.agentInfo(item.agent).color : "transparent");
  el.title = item.kind === "event" ? "" : item.status === "working" ? "Open thread" : "Open thread";
  const title = el.querySelector(".title");
  const line = el.querySelector(".line");
  if (title.textContent !== item.title) title.textContent = item.title;
  if (line.textContent !== item.line) {
    line.textContent = item.line;
    if (!isNew) {
      line.classList.remove("tick");
      void line.offsetWidth;
      line.classList.add("tick");
    }
  }
  el.querySelector(".when").textContent = item.when ?? "";
  el.querySelector(".agent").style.display = item.agent ? "" : "none";
  el.querySelector(".x").style.display = item.dismissable ? "" : "none";
  if (!isNew && prevStatus && prevStatus !== item.status && item.status !== "working") {
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1500);
  }
}

/** Keyed render with enter/leave animations and FLIP for cards that move. */
function renderCards() {
  if (!state) return;
  const { items, hidden, shownSessions } = visibleItems();
  const flip = !skipFlip;
  skipFlip = false;
  const first = new Map();
  if (flip) for (const [id, el] of cardEls) first.set(id, el.getBoundingClientRect());
  const keep = new Set(items.map((i) => i.id));
  const box = cardsEl.getBoundingClientRect();

  for (const [id, el] of cardEls) {
    if (keep.has(id)) continue;
    const r = first.get(id) ?? el.getBoundingClientRect();
    el.style.top = `${r.top - box.top}px`;
    el.classList.remove("enter", "flash");
    el.classList.add("leave");
    cardEls.delete(id);
    setTimeout(() => el.remove(), 220);
  }

  itemsById.clear();
  let prev = null;
  let entering = 0;
  for (const item of items) {
    itemsById.set(item.id, item);
    let el = cardEls.get(item.id);
    const isNew = !el;
    if (isNew) {
      el = buildCard();
      el.classList.add("enter");
      el.style.setProperty("--delay", `${entering++ * 45}ms`);
      cardEls.set(item.id, el);
    }
    updateCard(el, item, isNew);
    let next = prev ? prev.nextSibling : cardsEl.firstChild;
    while (next && next.classList?.contains("leave")) next = next.nextSibling;
    if (next !== el) cardsEl.insertBefore(el, next);
    prev = el;
  }

  if (flip) {
    for (const [id, el] of cardEls) {
      const a = first.get(id);
      if (!a) continue;
      const b = el.getBoundingClientRect();
      const dy = a.top - b.top;
      if (Math.abs(dy) > 0.5) el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    }
  }

  if (hidden > 0 && (shownSessions > 0 || expanded)) {
    moreEl.textContent = expanded ? `View all ${state.sessions.length} agents` : `+${hidden} more`;
    moreEl.classList.remove("hidden");
  } else {
    moreEl.classList.add("hidden");
  }
  renderBadge(shownSessions);
}

function renderBadge(shownSessions) {
  const { counts } = state.summary;
  let color = null;
  let n = 0;
  if (counts.waiting) [color, n] = ["var(--amber)", counts.waiting];
  else if (counts.working) [color, n] = ["var(--blue)", counts.working];
  else if (counts.error) [color, n] = ["var(--red)", 0];
  else if (counts.ready) [color, n] = ["var(--green)", 0];
  // The badge stands in for the cards when they're hidden.
  if (!color || shownSessions > 0) {
    badge.classList.add("hidden");
    return;
  }
  badge.classList.remove("hidden");
  badge.style.setProperty("--dot", color);
  badge.classList.toggle("dot", n <= 1);
  badge.textContent = n > 1 ? String(n) : "";
}

function pushEventCard(card, ms = 7000) {
  const id = `evt:${++eventSeq}`;
  eventCards = [{ id, kind: "event", status: "event", dismissable: true, ...card }, ...eventCards].slice(0, 2);
  renderCards();
  setTimeout(() => removeEventCard(id), ms);
  return id;
}

function removeEventCard(id) {
  const before = eventCards.length;
  eventCards = eventCards.filter((c) => c.id !== id);
  if (eventCards.length !== before) renderCards();
}

function setExpanded(v) {
  clearTimeout(collapseTimer);
  if (v) {
    if (!expanded) {
      expanded = true;
      renderCards();
    }
  } else if (expanded) {
    collapseTimer = setTimeout(() => {
      expanded = false;
      renderCards();
    }, 450);
  }
}

// ---------- state ----------

function detectTransitions() {
  const next = new Map(state.sessions.map((s) => [s.id, s.status]));
  if (!initialized) {
    initialized = true;
    lastStatus = next;
    return;
  }
  for (const s of state.sessions) {
    const prev = lastStatus.get(s.id);
    if ((s.status === "ready" && prev && prev !== "ready") || (s.status === "waiting" && prev !== "waiting")) hop();
  }
  lastStatus = next;
}

function applyLayout(l) {
  if (!l) return;
  const flipped = layout && layout.placement !== l.placement;
  layout = l;
  root.dataset.placement = l.placement;
  root.style.setProperty("--pet-x", `${l.petX}px`);
  const trayX = Math.min(Math.max(l.petX - TRAY_W / 2, 8), WIN_W - TRAY_W - 8);
  root.style.setProperty("--tray-x", `${trayX}px`);
  // Wild Pokémon appear on whichever side of the pet has room.
  root.dataset.side = l.petX > WIN_W / 2 ? "left" : "right";
  if (flipped) skipFlip = true;
}

function render(next) {
  state = next;
  const pet = state.game.pets.find((p) => p.uid === state.game.equippedUid);
  if (pet && motion() !== "still") walkMeta(pet.speciesId, pet.shiny);
  body.dataset.size = state.settings.petSize;
  body.dataset.motion = state.settings.animation;
  body.dataset.mood = state.summary.mood;
  if (state.layout && !layout) applyLayout(state.layout);
  detectTransitions();
  renderSprite();
  renderCards();
}

// ---------- game events ----------

async function playEncounter(e) {
  const wild = $("wild");
  const ball = $("ball");
  const still = motion() === "still";
  await PP.setSprite(wild, e.speciesId, { animated: !still, shiny: e.shiny, pixelScale: pixelScale() * 0.75 });
  const title = e.shiny ? `✨ A shiny ${e.name} appeared!` : `A wild ${e.name} appeared!`;
  const card = pushEventCard({ title, line: `Lv ${e.level}${e.shiny ? " · 1 in 20" : ""}`, action: "party" }, 4200);
  wild.classList.remove("hidden", "caught");
  wild.classList.toggle("shiny", Boolean(e.shiny));
  if (e.shiny && !still) {
    $("sparkle").classList.remove("hidden");
    setTimeout(() => $("sparkle").classList.add("hidden"), 2800);
  }
  if (!still) {
    await sleep(1400);
    ball.classList.remove("hidden");
    ball.className = "throw";
    await sleep(420);
    wild.classList.add("caught");
    await sleep(380);
    wild.classList.add("hidden");
    ball.className = "shake";
    await sleep(1500);
  } else {
    await sleep(2500);
    wild.classList.add("hidden");
  }
  ball.className = "hidden";
  hop();
  removeEventCard(card);
  pushEventCard({ title: `Gotcha! ${e.shiny ? "Shiny " : ""}${e.name} was caught!`, line: "Added to your party", action: "party" }, 6000);
  await sleep(1200);
}

async function playEvolution(e) {
  const still = motion() === "still";
  const card = pushEventCard({ title: `What? ${e.fromName} is evolving!`, line: "…" }, 4000);
  if (!still) {
    bounce.classList.add("evolving");
    await sleep(2600);
  }
  const pet = state.game.pets.find((p) => p.uid === e.uid);
  body.classList.remove("show-anim");
  await loadPetSprite(e.toId, pet?.shiny);
  bounce.classList.remove("evolving");
  if (!still) {
    bounce.classList.add("reveal");
    await sleep(700);
    bounce.classList.remove("reveal");
  }
  removeEventCard(card);
  pushEventCard({ title: `${e.fromName} evolved into ${e.toName}!`, line: "Congratulations!", action: "party" }, 7000);
  await sleep(800);
}

function playLevelUp(e) {
  const f = $("float");
  f.textContent = `Lv ${e.to}!`;
  f.classList.remove("hidden");
  f.style.animation = "none";
  void f.offsetWidth;
  f.style.animation = "";
  setTimeout(() => f.classList.add("hidden"), 1800);
  hop();
}

async function drain() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const e = queue.shift();
      if (e.type === "encounter") await playEncounter(e);
      else if (e.type === "evolved") await playEvolution(e);
      else if (e.type === "level-up") playLevelUp(e);
      else if (e.type === "evolution-choice") {
        pushEventCard({ title: "Something's happening…", line: "Your pet can evolve. Click to choose", action: "party" }, 15000);
      }
    }
  } finally {
    busy = false;
    renderSprite();
  }
}

api.onGameEvent((e) => {
  if (e.type === "session-finished") return;
  if (e.type === "level-up") {
    const i = queue.findIndex((q) => q.type === "level-up");
    if (i >= 0) queue.splice(i, 1);
  }
  queue.push(e);
  drain();
});

// ---------- pointer: click-through, hover, drag ----------

function setHover(pet, any) {
  if (any !== hoverAny) {
    hoverAny = any;
    api.petHover(any);
  }
  if (pet !== hoverPet) {
    hoverPet = pet;
    body.classList.toggle("hover-pet", pet);
    renderSprite();
  }
  setExpanded(pet || any);
}

document.addEventListener("mousemove", (ev) => {
  if (pressing || dragging) return;
  const t = document.elementFromPoint(ev.clientX, ev.clientY);
  // #hit is a fixed box that ignores hover transforms and sprite swaps, so the edge can't flicker.
  const onPet = Boolean(t?.closest("#hit") || t?.closest("#wild"));
  const onTray = Boolean(t?.closest(".card:not(.leave)") || t?.closest("#more"));
  setHover(onPet, onPet || onTray);
  if (onPet) {
    // Lean a little toward the cursor.
    const r = hit.getBoundingClientRect();
    const rel = Math.max(-1, Math.min(1, (ev.clientX - (r.left + r.width / 2)) / (r.width / 2)));
    body.style.setProperty("--lean", `${(rel * 5).toFixed(2)}deg`);
  }
});
document.addEventListener("mouseleave", () => {
  if (!pressing && !dragging) setHover(false, false);
});

hit.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  hit.setPointerCapture(ev.pointerId);
  pressing = true;
  body.classList.add("pressed");
  api.petDragStart();
});
function release() {
  if (!pressing) return;
  pressing = false;
  body.classList.remove("pressed");
  api.petDragEnd({});
}
hit.addEventListener("pointerup", release);
hit.addEventListener("lostpointercapture", release);

api.onPetDrag((d) => {
  if (d.phase === "start") {
    dragging = true;
    body.classList.add("dragging");
    clearTimeout(faceTimer);
    setExpanded(false);
    renderSprite();
    startWalk();
  } else if (d.phase === "move") {
    const speed = Math.hypot(d.vx, d.vy);
    if (walk) {
      // Walking sheets have their own facing; keep the tilt slight.
      walk.speed = speed;
      if (speed > 0.8) {
        walk.lastMoveAt = Date.now();
        walk.row = directionRow(d.vx, d.vy);
      }
      body.style.setProperty("--tilt", `${Math.max(-5, Math.min(5, d.vx * 0.5)).toFixed(2)}deg`);
      body.style.setProperty("--face", "1");
    } else {
      body.style.setProperty("--tilt", `${Math.max(-16, Math.min(16, d.vx * 1.4)).toFixed(2)}deg`);
      // Black/White sprites face left; flip when carried to the right.
      if (Math.abs(d.vx) > 1.5) body.style.setProperty("--face", d.vx > 0 ? "-1" : "1");
    }
  } else if (d.phase === "end") {
    dragging = false;
    stopWalk();
    body.classList.remove("dragging");
    body.style.setProperty("--tilt", "0deg");
    if (motion() !== "still") replay(bounce, "land", 460);
    faceTimer = setTimeout(() => body.style.setProperty("--face", "1"), 1600);
    renderSprite();
  } else if (d.phase === "cancel") {
    dragging = false;
    stopWalk();
    body.classList.remove("dragging");
  }
});

moreEl.addEventListener("click", () => api.togglePanel("agents"));

api.onPetLayout((l) => {
  applyLayout(l);
  renderCards();
});
api.state().then(render);
api.onState(render);
setInterval(renderCards, 30_000); // keep "3m" fresh
