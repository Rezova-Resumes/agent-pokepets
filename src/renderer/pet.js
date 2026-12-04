"use strict";
const api = window.pokepets;
const $ = (id) => document.getElementById(id);
const sprite = $("sprite");
const bubble = $("bubble");
const badge = $("badge");

let state = null;
let lastStatus = new Map();
let transient = null; // { title, sub, color, sessionId?, action?, until }
let transientTimer = null;
let busy = false; // an encounter/evolution animation is playing
const queue = [];
let shownSpecies = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const motion = () => state?.settings.animation ?? "calm";
const SCALE = { small: 1, medium: 4 / 3, large: 2 };
const pixelScale = () => SCALE[state?.settings.petSize] ?? 4 / 3;
const equippedPet = () => state?.game.pets.find((p) => p.uid === state.game.equippedUid) ?? null;

function hop() {
  if (motion() === "still") return;
  sprite.classList.remove("hop");
  void sprite.offsetWidth;
  sprite.classList.add("hop");
  setTimeout(() => sprite.classList.remove("hop"), 600);
}

function showTransient(b, ms = 7000) {
  transient = { ...b, until: Date.now() + ms };
  clearTimeout(transientTimer);
  transientTimer = setTimeout(() => {
    transient = null;
    renderBubble();
  }, ms);
  renderBubble();
}

function renderBubble() {
  const mode = state?.settings.bubbles ?? "important";
  let b = null;
  if (transient && mode !== "off") b = transient;
  else if (state && mode !== "off") {
    const { counts, headline } = state.summary;
    const waiting = state.sessions.find((s) => s.status === "waiting");
    if (waiting) {
      b = { title: waiting.title, sub: counts.waiting > 1 ? `${counts.waiting} agents need you` : `Needs you · ${PP.agentInfo(waiting.agent).label}`, color: "var(--amber)", sessionId: waiting.id };
    } else if (mode === "all" && counts.working > 0) {
      const w = state.sessions.find((s) => s.status === "working");
      b =
        counts.working === 1
          ? { title: w.title, sub: w.detail || `${PP.agentInfo(w.agent).label} is working`, color: "var(--blue)", sessionId: w.id }
          : { title: `${counts.working} agents working`, sub: headline ? headline.title : "", color: "var(--blue)", action: "panel" };
    }
  }
  if (!b) {
    bubble.classList.add("hidden");
    api.petHover(false);
    return;
  }
  bubble.classList.remove("hidden");
  bubble.style.setProperty("--dot", b.color);
  $("bubble-title").textContent = b.title;
  $("bubble-sub").textContent = b.sub ?? "";
  bubble.dataset.session = b.sessionId ?? "";
  bubble.dataset.action = b.action ?? "";
}

function renderBadge() {
  const { counts } = state.summary;
  let color = null;
  let n = 0;
  if (counts.waiting) [color, n] = ["var(--amber)", counts.waiting];
  else if (counts.working) [color, n] = ["var(--blue)", counts.working];
  else if (counts.error) [color, n] = ["var(--red)", 0];
  else if (counts.ready) [color, n] = ["var(--green)", 0];
  if (!color) {
    badge.classList.add("hidden");
    return;
  }
  badge.classList.remove("hidden");
  badge.style.setProperty("--dot", color);
  badge.classList.toggle("dot", n <= 1);
  badge.textContent = n > 1 ? String(n) : "";
}

function renderSprite() {
  if (busy) return;
  const pet = equippedPet();
  if (!pet) {
    sprite.removeAttribute("src");
    sprite.classList.add("missing");
    return;
  }
  const mood = state.summary.mood;
  const animated = motion() === "lively" && (mood === "working" || mood === "waiting");
  shownSpecies = pet.speciesId;
  PP.setSprite(sprite, pet.speciesId, { animated, shiny: pet.shiny, pixelScale: pixelScale() });
}

let initialized = false;
function detectTransitions() {
  const next = new Map(state.sessions.map((s) => [s.id, s.status]));
  if (!initialized) {
    initialized = true;
    lastStatus = next;
    return;
  }
  for (const s of state.sessions) {
    const prev = lastStatus.get(s.id);
    if (s.status === "ready" && prev && prev !== "ready") {
      hop();
      showTransient({ title: s.title, sub: `Finished · ${PP.agentInfo(s.agent).label}`, color: "var(--green)", sessionId: s.id }, 9000);
    } else if (s.status === "waiting" && prev !== "waiting") {
      hop();
    } else if (s.status === "error" && prev && prev !== "error") {
      showTransient({ title: s.title, sub: "Run failed", color: "var(--red)", sessionId: s.id }, 9000);
    }
  }
  lastStatus = next;
}

function render(next) {
  state = next;
  document.body.dataset.size = state.settings.petSize;
  document.body.dataset.motion = state.settings.animation;
  document.body.dataset.mood = state.summary.mood;
  detectTransitions();
  renderBadge();
  renderSprite();
  renderBubble();
}

// ---------- game events ----------

async function playEncounter(e) {
  const wild = $("wild");
  const ball = $("ball");
  const still = motion() === "still";
  await PP.setSprite(wild, e.speciesId, { animated: !still, shiny: e.shiny });
  showTransient({ title: `A wild ${e.name} appeared!`, sub: `Lv ${e.level}${e.shiny ? " · ✨ shiny" : ""}`, color: "var(--accent)", action: "party" }, 6000);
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
  showTransient({ title: `Gotcha! ${e.name} was caught!`, sub: "Added to your party", color: "var(--green)", action: "party" }, 5000);
  await sleep(1200);
}

async function playEvolution(e) {
  const still = motion() === "still";
  showTransient({ title: `What? ${e.fromName} is evolving!`, sub: "", color: "var(--accent)" }, 4000);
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
  showTransient({ title: `${e.fromName} evolved into ${e.toName}!`, sub: "Congratulations!", color: "var(--green)", action: "party" }, 6000);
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
        showTransient({ title: "Something's happening…", sub: "Your pet can evolve — click to choose", color: "var(--accent)", action: "party" }, 12000);
      }
    }
  } finally {
    busy = false;
    if (state) renderSprite();
  }
}

api.onGameEvent((e) => {
  if (e.type === "session-finished") return;
  // Only the latest level-up in a burst matters.
  if (e.type === "level-up") {
    const i = queue.findIndex((q) => q.type === "level-up");
    if (i >= 0) queue.splice(i, 1);
  }
  queue.push(e);
  drain();
});

// ---------- pointer: click-through, drag, click ----------

let hovering = false;
let dragging = false;
document.addEventListener("mousemove", (ev) => {
  if (dragging) {
    api.petDragMove();
    return;
  }
  const t = document.elementFromPoint(ev.clientX, ev.clientY);
  const over = Boolean(t && (t.closest("#sprite") || t.closest("#badge") || t.closest("#bubble") || t.closest("#wild")));
  if (over !== hovering) {
    hovering = over;
    api.petHover(over);
  }
});
document.addEventListener("mouseleave", () => {
  if (!dragging && hovering) {
    hovering = false;
    api.petHover(false);
  }
});
for (const node of [sprite, badge]) {
  node.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    api.petDragStart();
  });
}
document.addEventListener("mouseup", () => {
  if (!dragging) return;
  dragging = false;
  api.petDragEnd({});
});
bubble.addEventListener("click", () => {
  const id = bubble.dataset.session;
  const action = bubble.dataset.action;
  transient = null;
  if (id) api.openSession(id);
  else api.togglePanel(action === "party" ? "party" : "agents");
  renderBubble();
});

api.state().then(render);
api.onState(render);
