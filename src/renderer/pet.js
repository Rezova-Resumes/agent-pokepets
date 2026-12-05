"use strict";
// The desktop pet and its thread cards (modeled on ChatGPT/Codex pets): a stack of cards
// above the pet for agents that are working, need you, or are ready for review. Click a card
// to open its thread. Hover the pet to perk it up and expand the stack; drag it around.
const api = window.pokepets;
const $ = (id) => document.getElementById(id);
const body = document.body;
const root = $("root");
const sprite = $("sprite");
const badge = $("badge");
const cardsEl = $("cards");
const moreEl = $("more");

const WIN_W = 340;
const TRAY_W = 296;
const EXPANDED_MAX = 6;
const SCALE = { small: 1, medium: 4 / 3, large: 2 };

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
const cardEls = new Map(); // id -> element
const itemsById = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const motion = () => state?.settings.animation ?? "calm";
const pixelScale = () => SCALE[state?.settings.petSize] ?? 4 / 3;
const equippedPet = () => state?.game.pets.find((p) => p.uid === state.game.equippedUid) ?? null;

// ---------- sprite ----------

function hop() {
  if (motion() === "still") return;
  sprite.classList.remove("hop");
  void sprite.offsetWidth;
  sprite.classList.add("hop");
  setTimeout(() => sprite.classList.remove("hop"), 600);
}

function renderSprite() {
  if (busy || !state) return;
  const pet = equippedPet();
  if (!pet) {
    sprite.removeAttribute("src");
    sprite.classList.add("missing");
    return;
  }
  const mood = state.summary.mood;
  const moving = motion() !== "still" && (hoverPet || dragging);
  const animated = moving || (motion() === "lively" && (mood === "working" || mood === "waiting"));
  PP.setSprite(sprite, pet.speciesId, { animated, shiny: pet.shiny, pixelScale: pixelScale() });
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
  if (flipped) skipFlip = true;
}

function render(next) {
  state = next;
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
  await PP.setSprite(wild, e.speciesId, { animated: !still, shiny: e.shiny });
  const card = pushEventCard({ title: `A wild ${e.name} appeared!`, line: `Lv ${e.level}${e.shiny ? " · ✨ shiny" : ""}`, action: "party" }, 4200);
  wild.classList.remove("hidden", "caught");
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
  pushEventCard({ title: `Gotcha! ${e.name} was caught!`, line: "Added to your party", action: "party" }, 6000);
  await sleep(1200);
}

async function playEvolution(e) {
  const still = motion() === "still";
  const card = pushEventCard({ title: `What? ${e.fromName} is evolving!`, line: "…" }, 4000);
  if (!still) {
    sprite.classList.add("evolving");
    await sleep(2600);
  }
  const pet = state.game.pets.find((p) => p.uid === e.uid);
  await PP.setSprite(sprite, e.toId, { animated: false, shiny: pet?.shiny, pixelScale: pixelScale() });
  sprite.classList.remove("evolving");
  if (!still) {
    sprite.classList.add("reveal");
    await sleep(700);
    sprite.classList.remove("reveal");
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
  const onPet = Boolean(t?.closest("#sprite") || t?.closest("#wild"));
  const onTray = Boolean(t?.closest(".card:not(.leave)") || t?.closest("#more"));
  setHover(onPet, onPet || onTray);
  if (onPet) {
    // Lean a little toward the cursor.
    const r = sprite.getBoundingClientRect();
    const rel = Math.max(-1, Math.min(1, (ev.clientX - (r.left + r.width / 2)) / (r.width / 2)));
    body.style.setProperty("--lean", `${(rel * 5).toFixed(2)}deg`);
  }
});
document.addEventListener("mouseleave", () => {
  if (!pressing && !dragging) setHover(false, false);
});

sprite.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  sprite.setPointerCapture(ev.pointerId);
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
sprite.addEventListener("pointerup", release);
sprite.addEventListener("lostpointercapture", release);

api.onPetDrag((d) => {
  if (d.phase === "start") {
    dragging = true;
    body.classList.add("dragging");
    clearTimeout(faceTimer);
    setExpanded(false);
    renderSprite();
  } else if (d.phase === "move") {
    const tilt = Math.max(-16, Math.min(16, d.vx * 1.4));
    body.style.setProperty("--tilt", `${tilt.toFixed(2)}deg`);
    // Black/White sprites face left; flip when carried to the right.
    if (Math.abs(d.vx) > 1.5) body.style.setProperty("--face", d.vx > 0 ? "-1" : "1");
  } else if (d.phase === "end") {
    dragging = false;
    body.classList.remove("dragging");
    body.style.setProperty("--tilt", "0deg");
    if (motion() !== "still") {
      sprite.classList.remove("land");
      void sprite.offsetWidth;
      sprite.classList.add("land");
      setTimeout(() => sprite.classList.remove("land"), 460);
    }
    faceTimer = setTimeout(() => body.style.setProperty("--face", "1"), 1600);
    renderSprite();
  } else if (d.phase === "cancel") {
    dragging = false;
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
