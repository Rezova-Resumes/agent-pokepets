"use strict";
// The desktop pet and its thread cards (modeled on ChatGPT/Codex pets): a stack of cards
// above the pet for agents that are working, need you, or are ready for review. Click a card
// to open its thread. Hover the pet to perk it up and expand the stack; drag it around.
const api = window.pokepets;
const $ = (id) => document.getElementById(id);
const body = document.body;
const root = $("root");
const bounce = $("bounce");
const hit = $("hit");
const actor = new PmdActor.Actor($("pmd"));
const wildActor = new PmdActor.Actor($("wild-pmd"));
const badge = $("badge");
const cardsEl = $("cards");
const moreEl = $("more");

const WIN_W = 340;
const TRAY_W = 296;
const EXPANDED_MAX = 6;
const TRAY_COLLAPSE_MS = 5000;
// PMD sprites are small pixel art; whole-number scales keep them crisp.
const SCALE = { small: 4, medium: 5, large: 6 };
const STAGE = { small: 150, medium: 196, large: 240 };
const AWAKE_MS = 60_000; // stay awake this long after agents stop, then nap

let state = null;
let layout = null;
let lastStatus = new Map();
let initialized = false;
let busy = false; // encounter/evolution animation playing
const queue = [];
let playingEncounter = false;
let openingEncounter = false;
let encounterNotice = null;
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
let spriteLoad = null;
let oneShot = false; // a Hop/Hurt is playing; base animation resumes after it
let lastActiveAt = Date.now();
// The idle cycle is a little hop in place; play it brisk so it reads as a hop, not a slow bob.
const IDLE_SPEED = 1.4;
let nextHopAt = 0;
let drag = { vx: 0, vy: 0, lastMoveAt: 0, row: 0, face: 0, dist: 0, pendingRow: 0, pendingSince: 0 };
let nextFidgetAt = Date.now() + 25_000;
let wasSleeping = false;
let nextGreetAt = 0;
let nextBreathAt = Date.now() + 4000;
let nextDeepBreathAt = Date.now() + 45_000 + Math.random() * 60_000;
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

/** What the pet acts out: needs you > working > nothing running (finished threads don't keep it awake). */
function activity() {
  const c = state?.summary.counts ?? {};
  return c.waiting ? "waiting" : c.working ? "working" : "idle";
}

function scaleFor(bodyH) {
  const base = SCALE[state?.settings.petSize] ?? 5;
  const maxH = (STAGE[state?.settings.petSize] ?? 196) - 34;
  return Math.max(2, Math.min(base, Math.floor(maxH / bodyH)));
}

const fallbackUrl = (id, shiny) => () => PP.sprite(id, { animated: false, shiny });

async function loadPetSprite(id, shiny) {
  const key = `${id}:${shiny ? 1 : 0}:${state?.settings.petSize}`;
  if (key === spriteLoad?.key && (spriteLoad.pending || Date.now() < actor.retryAt)) return;
  const load = { key, pending: true };
  spriteLoad = load;
  const box = await actor.setSpecies(id, shiny, scaleFor, fallbackUrl(id, shiny));
  if (spriteLoad !== load) return;
  load.pending = false;
  if (!box) return;
  // Loading a sprite replaces the current animation and its onDone callback.
  oneShot = false;
  root.style.setProperty("--sprite-w", `${box.w}px`);
  root.style.setProperty("--sprite-h", `${box.h}px`);
  updateAnim();
}

/** Hover facing: front-facing poses only, so the pet never turns its back on you. */
function hoverRow(dx, dy, w, h) {
  if (Math.abs(dx) < w * 0.22) return 0; // Down
  if (Math.abs(dy) > h * 0.35 && dy < 0) return dx < 0 ? 7 : 1; // cursor above: glance up-ish
  return dx < 0 ? (Math.abs(dx) > w * 0.6 ? 6 : 7) : Math.abs(dx) > w * 0.6 ? 2 : 1;
}

/** First animation in `names` this Pokémon has (e.g. Pose, else Hop). */
const pick = (...names) => names.find((n) => actor.has(n));

/** One-off animation (Hop on finish, Hurt on failure), then back to the base animation. */
function playOnce(name, row = 0) {
  if (motion() === "still" || dragging || playingEncounter || !name || !actor.has(name)) return;
  oneShot = true;
  actor.play(name, { row, loop: false, restart: true, onDone: () => {
    oneShot = false;
    updateAnim();
  } });
}

function hop() {
  lastActiveAt = Date.now();
  playOnce("Hop");
}

/** Chooses the looping animation from what the agents are doing. */
function updateAnim() {
  if (!state || busy && !dragging) return;
  const still = motion() === "still";
  actor.freeze(still);
  if (oneShot && !dragging) return;
  const now = Date.now();
  const mood = activity();
  if (mood === "working" || mood === "waiting") lastActiveAt = now;
  if (dragging) {
    if (state.settings.dragStyle !== "held") {
      // One step per stride of distance, so steps match the motion.
      const moving = now - drag.lastMoveAt < 120;
      const stride = Math.max(10, actor.scale * 3);
      const frame = moving ? Math.floor(drag.dist / stride) : 0;
      actor.play("Walk", { row: drag.row, still: true, frame });
    } else {
      // Held: a still pose facing the way you're carrying it; the swing comes from the tilt.
      actor.play("Idle", { row: drag.face, still: true, frame: 0 });
    }
    return;
  }
  if (hoverPet) {
    // Stand still facing you. (Turning to follow the cursor looked jittery: each direction's
    // pose has a different outline, so the sprite shifted as it turned.)
    actor.play("Idle", { row: 0, still: true, frame: 0 });
    return;
  }
  const sleeping = !(mood === "working" || mood === "waiting") && now - lastActiveAt > AWAKE_MS && actor.has("Sleep");
  if (wasSleeping && !sleeping && actor.has("Wake") && motion() !== "still") {
    wasSleeping = false;
    playOnce("Wake");
    return;
  }
  wasSleeping = sleeping;
  if (sleeping) {
    actor.play("Sleep", { row: 0, speed: 0.8 });
    return;
  }
  // Awake. PMD idles step in place, which reads as walking, so Calm holds a still pose and
  // breathes now and then (see frameLoop); Lively loops the idle slowly.
  // Always faces forward at rest (side glances looked like twitching).
  const row = 0;
  if (motion() === "lively") actor.play("Idle", { row, speed: IDLE_SPEED });
  else actor.play("Idle", { row, still: true, frame: 0 });
}

function renderSprite() {
  if (!state) return;
  const pet = equippedPet();
  if (!pet) return;
  if (!busy) loadPetSprite((pet.formId ?? pet.speciesId), pet.shiny);
  updateAnim();
}

let lastFrame = 0;
function frameLoop(t) {
  const dt = lastFrame ? Math.min(100, t - lastFrame) : 16;
  lastFrame = t;
  const now = Date.now();
  if (state && !dragging && !oneShot && !playingEncounter && motion() !== "still") {
    const mood = activity();
    // Needs you: hop now and then to get your attention.
    if (mood === "waiting" && now > nextHopAt) {
      nextHopAt = now + 2600;
      playOnce("Hop");
    }
    // Calm: one slow idle cycle every few seconds while awake, and now and then (every
    // 45–105 s, at random) a deep breath instead, for Pokémon that have one.
    const awake = activity() !== "idle" || now - lastActiveAt <= AWAKE_MS;
    if (motion() === "calm" && awake && !hoverPet && now > nextBreathAt) {
      nextBreathAt = now + 3500 + Math.random() * 2500;
      let breath = "Idle";
      if (now > nextDeepBreathAt && actor.has("DeepBreath")) {
        breath = "DeepBreath";
        nextDeepBreathAt = now + 45_000 + Math.random() * 60_000;
        nextBreathAt = now + 6000 + Math.random() * 3000; // a longer pause after it
      }
      if (actor.has(breath)) {
        oneShot = true;
        actor.play(breath, { row: 0, loop: false, restart: true, speed: breath === "Idle" ? IDLE_SPEED : 1, onDone: () => {
          oneShot = false;
          updateAnim();
        } });
      }
    }
    // Working: now and then, power up as if concentrating.
    if (mood === "working" && !hoverPet && now > nextFidgetAt) {
      nextFidgetAt = now + (motion() === "lively" ? 12_000 : 30_000) + Math.random() * 15_000;
      playOnce(pick("Charge", "Pose"));
    }
  }
  if (dragging) updateAnim();
  actor.tick(dt);
  if (!$("wild").classList.contains("hidden")) wildActor.tick(dt);
  requestAnimationFrame(frameLoop);
}
requestAnimationFrame(frameLoop);
setInterval(renderSprite, 5000); // fall asleep on time and retry unavailable sprites

// ---------- cards ----------

const TONE = { waiting: "var(--amber)", working: "var(--blue)", ready: "var(--green)", error: "var(--red)", event: "var(--accent)" };

function sessionItem(s) {
  const detail = s.detail ? s.detail : null;
  let line;
  if (s.subagentRequest) line = s.subagentRequest;
  else if (s.status === "waiting") line = detail ? `Needs you · ${detail}` : "Needs your input";
  else if (s.status === "working") line = detail || `${PP.agentInfo(s.agent).label} is working…`;
  else if (s.status === "error") line = detail ? `Failed · ${detail}` : "Run failed";
  else line = detail ? `Ready · ${detail}` : "Ready for review";
  const openError = state.sessionOpenError?.id === s.id ? state.sessionOpenError.message : null;
  return {
    id: s.id,
    kind: "session",
    status: s.status === "idle" ? "ready" : s.status,
    title: s.title,
    line: openError ?? line,
    openError,
    agent: s.agent,
    when: PP.ago(s.status === "working" ? s.startedAt : s.updatedAt),
    subagentCount: s.subagentCount,
    subagentProgress: s.subagentProgress,
    dismissable: s.status === "ready" || s.status === "error",
  };
}

// A group has a fraction only when every contributing parent has a known total.
function groupProgress(parents) {
  if (!parents.length || parents.some((s) => !s.subagentProgress?.total)) return null;
  const sum = { done: 0, total: 0, waiting: 0, failed: 0 };
  for (const s of parents) {
    for (const key of Object.keys(sum)) sum[key] += s.subagentProgress[key];
  }
  return sum;
}

/** If one parent owns all the progress, put its name next to the fraction. */
function groupItem(running) {
  const latest = [...running].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const parents = running.filter((s) => s.subagentProgress || s.subagentCount);
  const progress = groupProgress(parents);
  const agents = [...new Set(running.map((r) => r.agent))].slice(0, 3);
  return {
    id: "group:working",
    kind: "group",
    status: "working",
    title: `${running.length} agents working`,
    line: progress && parents.length === 1 ? parents[0].title
      : latest.detail ? `${latest.title} · ${latest.detail}` : latest.title,
    agents,
    when: PP.ago(Math.min(...running.map((r) => r.startedAt))),
    subagentProgress: progress,
    subagentCount: running.reduce((n, s) => n + (s.subagentCount ?? 0), 0),
    dismissable: false,
  };
}

function pendingEncounterItem() {
  if (playingEncounter || queue.some((event) => event.type === "encounter")) return null;
  const pending = state.game.pendingEncounters;
  const first = pending[0];
  if (!first) return null;
  return {
    id: `pending:${first.id}`,
    kind: "encounter",
    status: "event",
    encounterId: first.id,
    speciesId: first.options.length === 1 ? first.options[0].speciesId : null,
    title: "Wild Pokémon",
    line: pending.length > 1 ? `${pending.length - 1} more waiting` : "",
    notice: encounterNotice?.id === first.id ? encounterNotice.message : "",
    // The tile keeps the species secret (no name or level: rare ones come at higher levels).
    // Hovering the ball shows its shape; with a choice to make, the panel shows them all.
    peek: first.options.length === 1 ? first.options[0] : null,
    rare: state.game.rareEncounter,
  };
}

/** A Pokémon whose evolution branches waits here until you pick, or put it off with ×. */
function evolutionChoiceItem() {
  const pet = state.game.pets.filter((p) => p.awaitingChoice && !p.everstone && !p.evolveLater)
    .sort((a, b) => Number(b.uid === state.game.equippedUid) - Number(a.uid === state.game.equippedUid))[0];
  if (!pet || queue.some((e) => e.type === "evolved")) return null;
  loadPortrait(pet.formId, pet.shiny);
  return {
    id: `evolve:${pet.uid}`,
    kind: "evolve",
    status: "event",
    uid: pet.uid,
    title: `${pet.name} can evolve`,
    line: pet.options.length === 1 ? `Into ${pet.options[0].name}` : `Pick from ${pet.options.length} forms`,
    pictured: true,
    portrait: portraits.get(portraitKey(pet.formId, pet.shiny)),
    actionLabel: "Choose",
    dismissable: true,
  };
}

// Idle sheets for pictures on cards: undefined until asked for, null while loading or missing.
const portraits = new Map();
const portraitKey = (id, shiny) => `${id}:${shiny ? 1 : 0}`;
async function loadPortrait(id, shiny) {
  const key = portraitKey(id, shiny);
  if (portraits.get(key) !== undefined) return portraits.get(key);
  portraits.set(key, null);
  const meta = await PmdActor.loadMeta(id, "Idle", Boolean(shiny)).catch(() => null);
  if (meta?.url) portraits.set(key, meta);
  else portraits.delete(key); // ask again next time
  if (meta?.url) renderCards();
  return meta?.url ? meta : null;
}

function visibleItems() {
  const mode = state.settings.tray ?? "always";
  const sessions = state.sessions;
  const encounter = pendingEncounterItem();
  const evolution = evolutionChoiceItem();
  // Encounter/evolution cards share the space, so the stack never outgrows the window.
  // The window may be shorter for a while (Quick Chat open), so it says how many cards fit.
  const room = Math.max(1, Math.min(EXPANDED_MAX, layout?.room ?? EXPANDED_MAX) - eventCards.length - (encounter ? 1 : 0) - (evolution ? 1 : 0));
  let res = { entries: [], hidden: sessions.length };
  if (mode === "always") res = trayEntries(sessions, { max: Math.min(room, state.settings.trayMax ?? 3), room, expanded });
  else if (mode === "hover" && expanded) res = trayEntries(sessions, { room, expanded: true });
  const items = [...eventCards, ...(evolution ? [evolution] : []), ...(encounter ? [encounter] : []), ...res.entries.map((e) => (e.type === "group" ? groupItem(e.sessions) : sessionItem(e.session)))];
  const shownSessions = res.entries.reduce((n, e) => n + (e.type === "group" ? e.sessions.length : 1), 0);
  return { items, hidden: res.hidden, hiddenAttention: res.hiddenAttention, shownSessions };
}

function buildEncounterCard() {
  const el = PP.el(
    "button",
    { class: "card encounter-card", type: "button" },
    CatchScene.ballIcon({ drop: true }),
    PP.el("span", { class: "text" }, PP.el("span", { class: "title" }), PP.el("span", { class: "line" })),
    PP.el("span", { class: "encounter-action" }),
  );
  el.addEventListener("click", async () => {
    const item = itemsById.get(el.dataset.id);
    if (!item || openingEncounter) return;
    openingEncounter = true;
    encounterNotice = null;
    renderCards();
    try {
      if (item.speciesId === null) {
        await api.togglePanel("party");
      } else {
        const caught = await api.chooseEncounter(item.encounterId, item.speciesId);
        if (!caught) encounterNotice = { id: item.encounterId, message: "Already collected. Try again for a different Pokémon." };
      }
    } catch {
      encounterNotice = { id: item.encounterId, message: "Couldn’t open the encounter. Try again." };
    } finally {
      openingEncounter = false;
      renderCards();
    }
  });
  return el;
}

function buildCard() {
  const el = PP.el(
    "div",
    { class: "card", role: "button", tabindex: "-1" },
    PP.el("span", { class: "glyph" }),
    PP.el("div", { class: "text" }, PP.el("div", { class: "title" }), PP.el("div", { class: "line" })),
    PP.el("span", { class: "meta" },
      PP.el("span", { class: "meta-copy" },
        PP.el("span", { class: "meta-top" }, PP.el("span", { class: "agents" }), PP.el("span", { class: "when" })),
        PP.el("span", { class: "subagents", hidden: true }),
      ),
      PP.el("span", { class: "go" }, "›"),
    ),
    PP.el("button", { class: "x", type: "button", title: "Dismiss" }, "×"),
  );
  el.addEventListener("click", (e) => {
    const item = itemsById.get(el.dataset.id);
    if (!item) return;
    if (e.target.closest(".x")) {
      e.stopPropagation();
      if (item.kind === "event") removeEventCard(item.id);
      else if (item.kind === "evolve") api.evolveLater(item.uid);
      else api.dismissSession(item.id);
      return;
    }
    if (item.action === "skip") {
      skipCatch?.();
    } else if (item.kind === "event") {
      removeEventCard(item.id);
      api.togglePanel(item.action === "party" ? "party" : "agents");
    } else if (item.kind === "evolve") {
      api.togglePanel("party"); // its banner has the choices
    } else if (item.kind === "group") {
      // Unfold the running threads in place, like ChatGPT's activity tray.
      setExpanded(true);
    } else {
      api.openSession(item.id).catch(() => {}); // the error is in state
    }
  });
  return el;
}

function updateSubagents(el, { subagentCount: count, subagentProgress: progress }) {
  const { total, done, waiting, failed } = progress ?? {};
  const key = [count, total, done, waiting, failed].join(":");
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.hidden = !(count || progress);
  el.replaceChildren();
  el.removeAttribute("aria-label");
  el.dataset.state = "";
  if (el.hidden) return;
  let label = count === 1 ? "1 subagent" : `${count} subagents`;
  if (total) {
    label = `${done}/${total} ${total === 1 ? "subagent" : "subagents"}`;
    if (done === total) el.dataset.state = "complete";
    if (total <= 6) {
      const track = PP.el("span", { class: "segments", "aria-hidden": "true" });
      const segments = { done, waiting, failed, running: total - done - waiting - failed };
      for (const [state, size] of Object.entries(segments)) {
        for (let i = 0; i < size; i++) track.append(PP.el("i", { class: state }));
      }
      el.append(track);
    }
  }
  if (waiting) {
    el.dataset.state = "waiting";
    label = waiting === 1 ? "1 needs you" : `${waiting} need you`;
  } else if (failed) {
    el.dataset.state = "failed";
    label = `${failed} failed`;
  }
  el.append(label);
  const summary = [];
  if (total) summary.push(`${done} of ${total} subagents finished`);
  if (waiting) summary.push(`${waiting} waiting for input`);
  if (failed) summary.push(`${failed} failed`);
  if (summary.length) el.setAttribute("aria-label", summary.join(", "));
}

/** A game card's picture: a ball until the Pokémon has loaded. Evolving swaps one for the next. */
function updatePicture(el, portrait) {
  const glyph = el.querySelector(".glyph");
  if (!el.classList.contains("has-portrait")) {
    el.classList.add("has-portrait");
    const ball = CatchScene.ballImage();
    ball.className = "tile-ball";
    glyph.replaceChildren(ball);
  }
  if (portrait && glyph.dataset.picture !== portrait.url) {
    glyph.dataset.picture = portrait.url;
    const picture = CatchScene.portrait(portrait, 42);
    picture.className = "picture";
    glyph.replaceChildren(picture);
  }
}

function updateCard(el, item, isNew) {
  const prevStatus = el.dataset.status;
  el.dataset.id = item.id;
  el.dataset.status = item.status;
  if (item.kind === "encounter") {
    el.querySelector(".title").textContent = item.title;
    const line = el.querySelector(".line");
    line.textContent = item.notice || item.line;
    line.hidden = !line.textContent;
    line.classList.toggle("open-error", Boolean(item.notice));
    el.querySelector(".wild-ball").classList.toggle("rare", Boolean(item.rare));
    // Fetched now, so the peek and the start of the catch don't wait for a download.
    if (isNew && item.peek) PmdActor.loadMeta(item.peek.speciesId, "Idle", Boolean(item.peek.shiny)).catch(() => {});
    el.querySelector(".encounter-action").textContent = item.speciesId === null ? "Choose" : "Catch";
    el.disabled = openingEncounter;
    return;
  }
  el.style.setProperty("--tone", TONE[item.status] ?? TONE.working);
  el.title = item.openError ?? (item.kind === "event" ? item.hint ?? "" : item.kind === "evolve" ? "Choose its evolution" : item.kind === "group" ? "Show each thread" : "Open thread");
  const title = el.querySelector(".title");
  const line = el.querySelector(".line");
  line.classList.toggle("open-error", Boolean(item.openError));
  if (title.textContent !== item.title) title.textContent = item.title;
  if (line.textContent !== item.line) {
    line.textContent = item.line;
    if (!isNew) {
      line.classList.remove("tick");
      void line.offsetWidth;
      line.classList.add("tick");
    }
  }
  el.querySelector(".when").textContent = item.actionLabel ?? (item.isNew ? "New" : item.when ?? "");
  el.classList.toggle("has-action", Boolean(item.actionLabel));
  el.classList.toggle("is-new", Boolean(item.isNew));
  el.classList.toggle("landed", Boolean(item.landed));
  if (item.wild || item.pictured) updatePicture(el, item.portrait);
  updateSubagents(el.querySelector(".subagents"), item);
  const agents = item.agents ?? (item.agent ? [item.agent] : []);
  const dots = el.querySelector(".agents");
  const key = agents.join(",");
  if (dots.dataset.key !== key) {
    dots.dataset.key = key;
    dots.replaceChildren(...agents.map((a) => PP.el("i", { style: `background:${PP.agentInfo(a).color}`, title: PP.agentInfo(a).label })));
  }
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
  const { items, hidden, hiddenAttention, shownSessions } = visibleItems();
  const flip = !skipFlip;
  skipFlip = false;
  const first = new Map();
  if (flip) for (const [id, el] of cardEls) first.set(id, el.getBoundingClientRect());
  const keep = new Set(items.map((i) => i.id));
  const box = cardsEl.getBoundingClientRect();

  // A catch's card takes the waiting tile's place without either one animating.
  const takesOver = items.some((i) => i.wild && !cardEls.has(i.id));

  for (const [id, el] of cardEls) {
    if (keep.has(id)) continue;
    if (takesOver && el.classList.contains("encounter-card")) {
      el.remove();
      cardEls.delete(id);
      continue;
    }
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
      el = item.kind === "encounter" ? buildEncounterCard() : buildCard();
      el.addEventListener("animationend", (e) => {
        if (e.animationName.startsWith("card-in")) el.classList.remove("enter");
      });
      if (!item.wild) el.classList.add("enter");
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
    const label = expanded ? `View all ${state.sessions.length} agents` : `+${hidden} more`;
    moreEl.textContent = hiddenAttention ? `${label} · ${PP.STATUS[hiddenAttention].label}` : label;
    moreEl.style.setProperty("--tone", TONE[hiddenAttention] ?? "");
    moreEl.title = "Open the agent list";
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
  if (ms !== null) setTimeout(() => removeEventCard(id), ms);
  return id;
}

/** Changes an event card in place. Does nothing if it was dismissed. */
function updateEventCard(id, patch) {
  eventCards = eventCards.map((c) => (c.id === id ? { ...c, ...patch } : c));
  renderCards();
}

function removeEventCard(id) {
  const before = eventCards.length;
  eventCards = eventCards.filter((c) => c.id !== id);
  if (eventCards.length !== before) renderCards();
}

function setExpanded(v) {
  if (v) {
    clearTimeout(collapseTimer);
    collapseTimer = null;
    if (!expanded) {
      expanded = true;
      renderCards();
    }
  } else if (expanded && (collapseTimer === null || dragging)) {
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => {
      collapseTimer = null;
      expanded = false;
      renderCards();
    }, dragging ? 450 : TRAY_COLLAPSE_MS);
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
    if (s.status === "ready" && prev && prev !== "ready") {
      lastActiveAt = Date.now();
      playOnce(pick("Pose", "Hop"));
    } else if (s.status === "waiting" && prev !== "waiting") {
      hop();
      cry("needs-you");
    }
    else if (s.status === "error" && prev && prev !== "error") {
      lastActiveAt = Date.now();
      playOnce(pick("Pain", "Hurt"));
    }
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

// ---------- sounds ----------

const CRY_GAP_MS = 4000; // several agents needing you at once is one cry, not a chorus
let lastCryAt = 0;

/** Plays a Pokémon's cry if Sounds allows this kind ("needs-you" or "game"). */
async function cry(kind, speciesId = equippedPet()?.formId) {
  const mode = state?.settings.sounds ?? "off";
  if (!speciesId || state?.quiet || mode === "off" || (kind === "game" && mode !== "all")) return;
  const now = Date.now();
  if (now - lastCryAt < CRY_GAP_MS) return;
  lastCryAt = now;
  const url = await api.cry(speciesId).catch(() => null);
  if (!url) return;
  const audio = new Audio(url);
  audio.volume = Math.min(1, Math.max(0, state.settings.soundVolume ?? 0.6));
  audio.play().catch(() => {});
}

// ---------- encounter hint ----------

// Grass rustles beside the pet in the last stretch before a wild Pokémon: the last 1M tokens,
// or the last tenth of a short custom interval.
function renderRustle() {
  const g = state.game;
  const near = Math.min(1_000_000, g.encounterEvery * 0.1);
  const show = !g.needsStarter && Boolean(equippedPet()) && !g.pendingEncounters.length && g.tokensToEncounter > 0 && g.tokensToEncounter <= near && !busy;
  const el = $("rustle");
  el.classList.toggle("hidden", !show);
  if (show) el.title = `A wild Pokémon is close: ${PP.fmtTokens(g.tokensToEncounter)} tokens`;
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
  renderRustle();
}

// ---------- game events ----------

const WILD_REVEAL_MS = 900;
const WILD_REVEALS = {
  legendary: { label: "Legendary", variants: ["pillar", "shockwave"] },
  mythical: { label: "Mythical", variants: ["orbit", "wish"] },
  "ultra-beast": { label: "Ultra Beast", variants: ["wormhole", "glitch"] },
};

const ballEls = {
  ball: $("ball"),
  arc: $("ball-arc"),
  body: $("ball-body"),
  base: $("ball-base"),
  lid: $("ball-lid"),
  glow: $("ball-glow"),
  shadow: $("ball-shadow"),
  ring: $("ball-ring"),
  stars: document.querySelectorAll("#ball > i"),
  wild: $("wild-body"),
};
const SKIP_GUARD_MS = 600; // a double-click on Catch isn't a skip
let skipCatch = null; // jumps to the result while a catch is playing

async function playEncounter(e) {
  const wild = $("wild");
  lastActiveAt = Date.now();
  oneShot = false; // the scene replaces whatever the pet was doing, and its onDone
  // Up before the sprite has loaded, so the waiting tile turns into this card with no gap.
  const card = pushEventCard({ title: "Wild Pokémon", line: "", action: "skip", wild: true }, null);
  const wbox = await wildActor.setSpecies(e.speciesId, e.shiny, scaleFor, fallbackUrl(e.speciesId, e.shiny));
  const still = motion() === "still" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Face each other, spaced by the width of those sideways poses.
  const left = root.dataset.side === "left";
  const petRow = left ? 6 : 2;
  const wildRow = left ? 2 : 6;
  const wildHalf = wbox ? wildActor.halfWidth(wildRow) : 40;
  const wildHeight = wbox ? Math.max(wbox.h, wildActor.bodyHeight(wildRow)) : 60;
  const wildOff = Math.round(actor.halfWidth(petRow) + 12 + wildHalf);
  root.style.setProperty("--wild-off", `${wildOff}px`);
  root.style.setProperty("--wild-h", `${wildHeight}px`); // the cards clear the taller of the two
  wildActor.play("Idle", { row: wildRow });
  wildActor.freeze(still);
  const facePet = () => actor.play("Idle", { row: petRow, speed: 0.6 });
  facePet();

  const started = Date.now();
  let skip;
  const skipped = new Promise((resolve) => (skip = () => resolve(false)));
  const wait = (ms) => Promise.race([skipped, sleep(ms).then(() => true)]);
  skipCatch = () => {
    if (Date.now() - started > SKIP_GUARD_MS) skip();
  };

  const name = `${e.shiny ? "shiny " : ""}${e.name}`;
  const reveal = WILD_REVEALS[e.rarity];
  const line = [`Lv ${e.level}`, reveal?.label, e.shiny && `1 in ${e.odds ?? 20}`].filter(Boolean).join(" · ");
  updateEventCard(card, {
    title: `${e.shiny ? "✨ " : ""}A ${e.shiny ? "" : "wild "}${name} appeared!`,
    line,
    hint: "Skip to the result",
    portrait: wbox ? wildActor.anims.Idle : null,
  });
  const animateReveal = reveal && wbox && !still;
  if (animateReveal) {
    const { variants } = reveal;
    wild.dataset.arrival = variants[Math.floor(Math.random() * variants.length)];
    wild.style.setProperty("--wild-reveal-ms", `${WILD_REVEAL_MS}ms`);
    wild.style.setProperty("--wild-width", `${wildHalf * 2}px`);
    wild.style.setProperty("--wild-height", `${wbox.h}px`);
  }
  wild.classList.remove("hidden");
  cry("game", e.speciesId);
  wild.classList.toggle("shiny", Boolean(e.shiny));
  if (e.shiny && !still) $("sparkle").classList.remove("hidden");

  const hideWild = () => {
    wild.classList.add("hidden");
    $("sparkle").classList.add("hidden");
    delete wild.dataset.arrival;
  };
  try {
    if (still) {
      await wait(1800);
    } else if (await wait(animateReveal ? WILD_REVEAL_MS + 150 : 700)) {
      const ballSize = 11 * Math.round(pixelScale() * 0.6);
      await CatchScene.play(ballEls, {
        from: { x: (left ? 1 : -1) * (wildOff - actor.halfWidth(petRow) * 0.7), y: -actor.box().h * 0.45 },
        wildHeight,
        ballSize,
        wobbles: reveal || e.shiny ? 3 : 2,
        rare: Boolean(reveal || e.shiny),
        wait,
        target: () => cardEls.get(card)?.querySelector(".glyph"),
        // Charge stays on the spot; Attack lunges on top of the wild Pokémon.
        onThrow: () => actor.play("Charge", { row: petRow, loop: false, restart: true, onDone: () => actor.play("Idle", { row: petRow, still: true }) }),
        onCaught: hideWild,
      });
    }
  } finally {
    skipCatch = null;
    hideWild();
    CatchScene.reset(ballEls);
    root.style.removeProperty("--wild-h");
  }
  // A pose, not a hop: hopping covers the card that says what you caught.
  if (!still && !dragging && actor.has("Pose")) actor.play("Pose", { row: left ? 7 : 1, loop: false, restart: true });
  updateEventCard(card, {
    title: `Gotcha! ${e.shiny ? "Shiny " : ""}${e.name}`,
    line: "Added to your party",
    action: "party",
    hint: "",
    isNew: e.isNew,
    landed: !still,
  });
  setTimeout(() => removeEventCard(card), 6000);
  await sleep(1200);
}

async function playEvolution(e) {
  const pet = state.game.pets.find((p) => p.uid === e.uid);
  // Evolved from Party while another Pokémon is out: tell the story on the card only.
  const onDesktop = e.uid === state.game.equippedUid;
  const still = motion() === "still" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animate = onDesktop && !still;
  lastActiveAt = Date.now();
  if (onDesktop) oneShot = false; // the scene replaces whatever the pet was doing, and its onDone
  const [from, to] = await Promise.all([loadPortrait(e.fromId, pet?.shiny), loadPortrait(e.toId, pet?.shiny)]);
  eventCards = eventCards.filter((c) => c.soonUid !== e.uid); // "about to evolve" is now
  // The pet swells by up to 12% as it glows; keep the cards clear of it.
  const clearCards = () => animate && root.style.setProperty("--wild-h", `${Math.ceil(actor.box().h * 1.15)}px`);
  clearCards();
  const card = pushEventCard({ title: `What? ${e.fromName} is evolving!`, line: "", action: "party", pictured: true, portrait: from }, null);
  if (animate && actor.has("Charge")) {
    actor.play("Charge", { row: 0, loop: false, restart: true });
    await sleep(Math.min(1200, actor.duration("Charge")));
  }
  if (animate) {
    bounce.classList.add("evolving");
    await sleep(2600);
  } else {
    await sleep(1500);
  }
  if (onDesktop) await loadPetSprite(e.toId, pet?.shiny);
  clearCards();
  bounce.classList.remove("evolving");
  cry("game", e.toId);
  updateEventCard(card, { title: `Evolved into ${e.toName}!`, line: `From ${e.fromName}`, portrait: to ?? from, isNew: e.isNew });
  setTimeout(() => removeEventCard(card), 9000);
  if (animate) {
    bounce.classList.add("reveal");
    await sleep(700);
    bounce.classList.remove("reveal");
    // A pose, not a hop: hopping covers the card.
    if (!dragging && actor.has("Pose")) actor.play("Pose", { row: 0, loop: false, restart: true });
  }
  await sleep(1200);
  root.style.removeProperty("--wild-h");
}

function showFloat(text, kind = "level") {
  const f = $("float");
  f.textContent = text;
  f.dataset.kind = kind;
  f.classList.remove("hidden");
  f.style.animation = "none";
  void f.offsetWidth;
  f.style.animation = "";
  clearTimeout(showFloat.timer);
  showFloat.timer = setTimeout(() => f.classList.add("hidden"), 1800);
}

function playLevelUp(e) {
  showFloat(`Lv ${e.to}!`, "level");
  hop();
  const pet = state.game.pets.find((p) => p.uid === e.uid);
  if (!pet || pet.everstone || e.to !== pet.evolvesAt - 1) return;
  const next = pet.nextEvolution;
  const into = next.length === 1 ? next[0].name : "You pick what it becomes";
  loadPortrait(pet.formId, pet.shiny).then((portrait) =>
    pushEventCard({ title: `${pet.name} is about to evolve`, line: `${into} · Lv ${pet.evolvesAt}`, action: "party", pictured: true, portrait, soonUid: pet.uid }, 9000));
}

async function drain() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const e = queue.shift();
      if (e.type === "encounter") {
        playingEncounter = true;
        try {
          await playEncounter(e);
        } finally {
          playingEncounter = false;
          renderCards();
        }
      } else if (e.type === "evolved") await playEvolution(e);
      else if (e.type === "level-up") playLevelUp(e);
      else if (e.type === "bonus-xp") {
        // A level-up right behind it gets the float instead.
        if (!queue.some((q) => q.type === "level-up")) showFloat(e.streakBonus && e.streak > 1 ? `+XP · 🔥 ${e.streak}` : "+XP", "xp");
      } else if (e.type === "encounter-ready") {
        hop();
        cry("game");
      } else if (e.type === "stars") {
        const unlocked = e.unlocked.length ? `Unlocked: ${e.unlocked.join(", ")}` : `${e.to - e.from === 1 ? "A new star" : `${e.to - e.from} new stars`} for evolving your Pokémon`;
        pushEventCard({ title: `★ ${e.to} Trainer stars`, line: unlocked, action: "party" }, e.unlocked.length ? 12000 : 6000);
      } else if (e.type === "evolution-choice") {
        hop(); // the choice waits on its own card
        cry("game");
      }
    }
  } finally {
    busy = false;
    renderSprite();
    updateAnim();
  }
}

api.onGameEvent((e) => {
  if (e.type === "session-finished") return;
  if (e.type === "level-up") {
    const i = queue.findIndex((q) => q.type === "level-up");
    if (i >= 0) queue.splice(i, 1);
  }
  queue.push(e);
  if (busy && e.type === "encounter") renderCards();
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
    if (pet) {
      lastActiveAt = Date.now(); // wake up
      // Greet once when you arrive, not on every twitch of the mouse.
      if (Date.now() > nextGreetAt && !dragging && !pressing) {
        nextGreetAt = Date.now() + 8000;
        if (actor.has("Nod")) playOnce("Nod");
      }
    }
    updateAnim();
  }
  // Hovering the pet unfolds the stack; the cards keep it open but don't unfold it, so the
  // stack doesn't rearrange under the cursor.
  setExpanded(pet || (expanded && any));
}

function hoverAt(point) {
  if (pressing || dragging) return CatchScene.peek(null);
  const t = point && document.elementFromPoint(point.x, point.y);
  // #hit is a fixed box that ignores hover transforms and sprite swaps, so the edge can't flicker.
  const onPet = Boolean(t?.closest("#hit") || t?.closest("#wild"));
  const onTray = Boolean(t?.closest(".card:not(.leave)") || t?.closest("#more"));
  setHover(onPet, onPet || onTray);
  const ball = t?.closest(".encounter-card:not(.leave) .wild-ball") ?? null;
  CatchScene.peek(ball, ball && itemsById.get(ball.closest(".card").dataset.id)?.peek);
}

if (api.platform === "win32" || api.platform === "linux") {
  api.onPetCursor(hoverAt);
} else {
  document.addEventListener("mousemove", (ev) => hoverAt({ x: ev.clientX, y: ev.clientY }));
  document.addEventListener("mouseleave", () => hoverAt(null));
}

hit.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  hit.setPointerCapture(ev.pointerId);
  pressing = true;
  body.classList.add("pressed");
  api.petDragStart();
});
function clearPress() {
  pressing = false;
  body.classList.remove("pressed");
}
function release() {
  if (!pressing) return;
  clearPress();
  api.petDragEnd({});
}
hit.addEventListener("pointerup", release);
hit.addEventListener("pointercancel", release);
// The window follows the cursor while dragging, so moves keep arriving here. If one comes with
// the button already up, the pointerup went missing (released over another window, a native
// menu ate it...): drop the pet instead of leaving it stuck to the cursor.
document.addEventListener("pointermove", (ev) => {
  if (pressing && !(ev.buttons & 1)) release();
});
hit.addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  api.petMenu();
});
hit.addEventListener("lostpointercapture", release);

api.onPetDrag((d) => {
  // Main is still dragging but the button isn't held here (e.g. the page reloaded mid-drag).
  if ((d.phase === "start" || d.phase === "move") && !pressing) return api.petDragEnd({});
  if (d.phase === "start") {
    drag.dist = 0;
    drag.row = 0;
    drag.face = 0;
    dragging = true;
    oneShot = false;
    lastActiveAt = Date.now();
    body.classList.add("dragging");
    setExpanded(false);
    updateAnim();
  } else if (d.phase === "move") {
    drag.vx = d.vx;
    drag.vy = d.vy;
    const speed = Math.hypot(d.vx, d.vy);
    if (speed > 0.6) {
      const now = Date.now();
      drag.lastMoveAt = now;
      drag.dist += speed;
      // Turn only when the new direction is clear and holds briefly, so small wobbles
      // don't flip the sprite back and forth.
      if (speed > 1.5) {
        const row = PmdActor.rowFor(d.vx, d.vy);
        if (row === drag.row) drag.pendingSince = 0;
        else if (row !== drag.pendingRow) {
          drag.pendingRow = row;
          drag.pendingSince = now;
        } else if (now - drag.pendingSince > 90 || speed > 8) {
          drag.row = row;
          drag.pendingSince = 0;
        }
      }
      // Held pose: only left or right, and only on a clear horizontal move.
      if (Math.abs(d.vx) > 3 && Math.abs(d.vx) > Math.abs(d.vy)) drag.face = d.vx > 0 ? 2 : 6;
    }
    body.style.setProperty("--tilt", `${Math.max(-5, Math.min(5, d.vx * 0.5)).toFixed(2)}deg`);
  } else if (d.phase === "end" || d.phase === "cancel") {
    const moved = d.phase === "end";
    if (d.interrupted) clearPress();
    dragging = false;
    body.classList.remove("dragging");
    body.style.setProperty("--tilt", "0deg");
    if (moved && motion() !== "still") replay(bounce, "land", 460);
    updateAnim();
  }
});

moreEl.addEventListener("click", () => api.togglePanel("agents"));

api.onPetLayout((l) => {
  if (l.swap) {
    // Hide, re-lay out, then let main move the window; shown again once it has moved.
    root.style.visibility = "hidden";
    applyLayout(l);
    renderCards();
    requestAnimationFrame(() => requestAnimationFrame(() => api.petLayoutReady()));
    return;
  }
  applyLayout(l);
  renderCards();
});
api.onPetLayoutShown(() => {
  requestAnimationFrame(() => requestAnimationFrame(() => (root.style.visibility = "")));
});
api.state().then(render);
api.onState(render);
setInterval(renderCards, 30_000); // keep "3m" fresh
