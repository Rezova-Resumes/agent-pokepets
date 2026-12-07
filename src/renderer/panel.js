"use strict";
const api = window.pokepets;
const { el, fmtTokens, ago, agentInfo, STATUS, setSprite } = PP;
const $ = (id) => document.getElementById(id);

let state = null;
let tab = "agents";
let bannerDismissed = new Set();
let catchingEncounter = false;
let encounterError = null;

function equippedPet() {
  return state.game.pets.find((p) => p.uid === state.game.equippedUid) ?? null;
}

// ---------- header ----------

function renderHeader() {
  const pet = equippedPet();
  const g = state.game;
  if (!pet) {
    $("hero-name").textContent = "No partner yet";
    $("hero-level").textContent = "";
    $("xp-fill").style.width = "0%";
    $("xp-text").textContent = "";
    $("encounter-text").textContent = "";
    return;
  }
  setSprite($("hero-sprite"), pet.formId, { animated: state.settings.animation !== "still", shiny: pet.shiny, pixelScale: 1 });
  $("hero-name").textContent = `${pet.name}${pet.shiny ? " ✨" : ""}`;
  $("hero-level").textContent = pet.nickname ? `Lv ${pet.level} ${pet.species}` : `Lv ${pet.level}`;
  $("xp-fill").style.width = `${Math.round(pet.progress * 100)}%`;
  $("xp-text").textContent = pet.level >= 100 ? "Max level" : `${fmtTokens(pet.tokensToNextLevel)} tokens to Lv ${pet.level + 1}`;
  $("encounter-text").textContent = `Encounter in ${fmtTokens(g.tokensToEncounter)}`;
  const next = g.perks.next;
  $("stars").textContent = `★ ${g.stars}`;
  $("stars").title = next
    ? `Trainer stars. ${next.stars - g.stars} more to unlock: ${next.label}.\nEach Pokémon earns a star at Lv 10, 20 and 30, and 2 for reaching its final evolution.`
    : "Trainer stars. All perks unlocked.";
  $("encounter-text").title = `One wild Pokémon every ${fmtTokens(g.encounterEvery)} tokens`;
}

async function catchEncounter(id, speciesId) {
  if (catchingEncounter) return;
  catchingEncounter = true;
  encounterError = null;
  renderEncounterBanner();
  try {
    await api.chooseEncounter(id, speciesId);
  } catch {
    encounterError = id;
  } finally {
    catchingEncounter = false;
    renderEncounterBanner();
  }
}

function renderEncounterBanner() {
  const banner = $("encounter-banner");
  const pending = state.game.pendingEncounters[0];
  banner.classList.toggle("hidden", !pending);
  if (!pending) return;
  const { id, options } = pending;
  const single = options.length === 1;
  banner.replaceChildren(
    el("p", {}, single ? "Wild Pokémon is waiting" : `${options.length} wild Pokémon appeared! Catch one:`),
    single ? el("button", {
      class: "btn primary",
      disabled: catchingEncounter,
      onclick: () => catchEncounter(id, options[0].speciesId),
    }, "Catch") : el(
      "div",
      { class: "wild-choices" },
      options.map((o) => {
        const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
        setSprite(img, o.speciesId, { animated: false, shiny: o.shiny });
        return el(
          "button",
          { class: "wild", disabled: catchingEncounter, onclick: () => catchEncounter(id, o.speciesId) },
          o.shiny ? el("span", { class: "shiny" }, "✨") : null,
          img,
          el("span", { class: "n" }, o.name),
          el("span", { class: "l" }, `Lv ${o.level}`),
        );
      }),
    ),
    ...(encounterError === id ? [el("small", { role: "alert", class: "more-pending" }, "Couldn’t start the catch. Try again.")] : []),
    ...(state.game.pendingEncounters.length > 1 ? [el("small", { class: "more-pending" }, `${state.game.pendingEncounters.length - 1} more waiting`)] : []),
  );
}

function renderEvolutionBanner() {
  const banner = $("evolve-banner");
  const pet = state.game.pets.find((p) => p.awaitingChoice && !p.everstone && !bannerDismissed.has(p.uid));
  if (!pet) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  banner.replaceChildren(
    el("p", {}, `${pet.name} is ready to evolve! Pick one:`),
    el(
      "div",
      { class: "choices" },
      pet.options.map((o) => el("button", { class: "btn primary", onclick: () => api.evolve(pet.uid, o.id) }, o.name)),
      el("button", { class: "btn", onclick: () => (bannerDismissed.add(pet.uid), renderEvolutionBanner()) }, "Not now"),
    ),
  );
}

// ---------- agents ----------

function buildSessionRow(id) {
  const open = () => api.openSession(id).catch(() => {}); // the error is in state
  return el(
    "div",
    {
      class: "session",
      role: "button",
      tabindex: "0",
      dataset: { key: `session:${id}` },
      onclick: open,
      onkeydown: (e) => e.target === e.currentTarget && e.key === "Enter" && open(),
    },
    el("span", { class: "status-dot" }),
    el(
      "div",
      { class: "body" },
      el("div", { class: "title" }),
      el(
        "div",
        { class: "sub" },
        el("span", { class: "agent-tag" }),
        el("span", { class: "host" }),
        el("span", { class: "worker-label" }, "· subagent"),
      ),
      el("div", { class: "detail" }),
    ),
    el("span", { class: "when" }),
    el("button", {
      class: "dismiss",
      onclick: (e) => {
        e.stopPropagation();
        api.dismissSession(id);
      },
    }, "Dismiss"),
  );
}

function updateSessionRow(row, s, isChild) {
  const host = s.source === "t3" ? "T3" : s.host || "Terminal";
  row.classList.toggle("sub-agent", isChild);
  row.dataset.status = s.status;
  row.style.setProperty("--dot", (STATUS[s.status] ?? STATUS.idle).color);
  row.title = s.open?.kind === "url" ? `Open this thread in ${s.source === "t3" ? "T3 Code" : host}` : `Open ${host}`;
  row.querySelector(".title").textContent = s.title ?? "";
  const agent = agentInfo(s.agent);
  const tag = row.querySelector(".agent-tag");
  tag.style.background = agent.color;
  tag.textContent = agent.label;
  row.querySelector(".host").textContent = [host, s.project].filter(Boolean).join(" · ");
  row.querySelector(".worker-label").hidden = !s.subagent;
  const detail = row.querySelector(".detail");
  detail.classList.toggle("hidden", !s.detail);
  detail.textContent = s.detail ?? "";
  row.querySelector(".when").textContent = ago(s.status === "working" ? s.startedAt : s.updatedAt);
  row.querySelector(".dismiss").classList.toggle("hidden", s.status !== "ready" && s.status !== "error");
}

function renderAgents() {
  const root = $("tab-agents");
  const { sessions } = state;
  const counts = state.summary.counts;
  const badge = $("agents-count");
  const active = counts.waiting + counts.working;
  badge.textContent = active ? String(active) : "";
  badge.classList.toggle("alert", counts.waiting > 0);

  const current = new Map(Array.from(root.children, (node) => [node.dataset.key, node]));
  const focused = root.contains(document.activeElement) ? document.activeElement : null;
  const focusedRow = focused?.closest(".session");
  const focusedIndex = focusedRow ? Array.from(root.querySelectorAll(".session")).indexOf(focusedRow) : -1;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const children = new Map();
  for (const s of sessions) {
    if (s.parentId && byId.has(s.parentId)) {
      if (!children.has(s.parentId)) children.set(s.parentId, []);
      children.get(s.parentId).push(s);
    }
  }
  const groups = [
    ["waiting", "Needs you"],
    ["working", "Working"],
    ["finished", "Ready for review"],
    ["idle", "Idle"],
  ];
  const groupOf = (s) => (s.status === "ready" || s.status === "error" ? "finished" : s.status);
  const nodes = [];
  const addRow = (s, isChild) => {
    const row = current.get(`session:${s.id}`) ?? buildSessionRow(s.id);
    updateSessionRow(row, s, isChild);
    nodes.push(row);
  };
  for (const [key, label] of groups) {
    const rows = sessions.filter((s) => groupOf(s) === key && !(s.parentId && byId.has(s.parentId) && groupOf(byId.get(s.parentId)) === key));
    if (!rows.length) continue;
    const group = current.get(`group:${key}`) ?? el(
      "div",
      { class: "group-title", dataset: { key: `group:${key}` } },
      el("span"),
      key === "finished" ? el("button", { onclick: () => api.clearFinished() }, "Clear all") : null,
    );
    group.firstElementChild.textContent = `${label} · ${rows.length}`;
    nodes.push(group);
    for (const s of rows) {
      addRow(s, false);
      for (const c of children.get(s.id) ?? []) if (groupOf(c) === key) addRow(c, true);
    }
  }
  if (sessions.length === 0) {
    nodes.push(current.get("empty") ?? el(
      "div",
      { class: "empty", dataset: { key: "empty" } },
      el("b", {}, "All quiet"),
      "Start an agent in T3 Code, Claude Code or Codex and it shows up here. Click a row to jump to it.",
    ));
  }

  const keep = new Set(nodes);
  for (const node of current.values()) if (!keep.has(node)) node.remove();
  let next = root.firstElementChild;
  for (const node of nodes) {
    // State-preserving moves keep focused controls attached when their rows reorder.
    if (!node.parentNode) root.insertBefore(node, next);
    else if (node !== next) root.moveBefore(node, next);
    next = node.nextElementSibling;
  }

  if (!focused || (root.contains(focused) && !focused.classList.contains("hidden"))) return;
  const remaining = root.querySelectorAll(".session");
  const neighbor = remaining[Math.min(focusedIndex, remaining.length - 1)];
  const fallback = keep.has(focusedRow) ? focusedRow : neighbor ?? document.querySelector('[data-tab="agents"]');
  fallback.focus();
}

// ---------- party ----------

let selectedUid = null;
let favoritesOnly = false;
let partyGridKey = null;
let partyDetailKey = null;
let partyPerksKey = null;
const savingFavorites = new Set();
const normalizePartyName = (name) => (name ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function partyError(message) {
  const error = $("party-error");
  error.textContent = message;
  error.classList.toggle("hidden", !message);
}

async function saveFavorite(p, button) {
  if (savingFavorites.has(p.uid)) return;
  savingFavorites.add(p.uid);
  button.setAttribute("aria-busy", "true");
  partyError("");
  const favorite = !p.favorite;
  try {
    await api.updatePet(p.uid, { favorite });
    // The save has succeeded. Reflect it immediately while the next state broadcast arrives.
    const current = state.game.pets.find((pet) => pet.uid === p.uid);
    if (current) current.favorite = favorite;
  } catch {
    partyError("Couldn’t save favorite. Try again.");
  } finally {
    savingFavorites.delete(p.uid);
    button.removeAttribute("aria-busy");
    if (tab === "party") renderParty();
  }
}

function partyHeartIcon() {
  return $("party-heart-icon").content.cloneNode(true);
}

function monCard(p, { selected, equipped }) {
  const img = el("img", { alt: "", draggable: "false", class: "sprite-px", loading: "lazy" });
  setSprite(img, p.formId, { animated: false, shiny: p.shiny });
  const card = el(
    "button",
    {
      type: "button",
      class: "mon",
      "aria-pressed": String(selected),
      dataset: { uid: p.uid, action: "select" },
      onclick: () => {
        selectedUid = p.uid;
        renderParty();
      },
    },
    equipped ? el("span", { class: "flag" }, "Out") : null,
    img,
    el("span", { class: "n" }, p.name),
    el("span", { class: "l" }, `Lv ${p.level}`, p.shiny ? el("span", { title: "Shiny", "aria-label": "Shiny" }, " ✨") : null),
  );
  const favorite = el(
    "button",
    {
      type: "button",
      class: "party-heart",
      "aria-label": `Favorite ${p.name}`,
      "aria-pressed": String(p.favorite),
      "aria-busy": savingFavorites.has(p.uid) ? "true" : null,
      title: p.favorite ? "Remove from favorites" : "Add to favorites",
      dataset: { uid: p.uid, action: "favorite" },
      onclick: () => saveFavorite(p, favorite),
    },
    partyHeartIcon(),
  );
  return el("li", { class: "party-card" }, card, favorite);
}

function partyButton(uid, action) {
  return $("party-grid").querySelector(`[data-uid="${CSS.escape(uid)}"][data-action="${action}"]`);
}

function renderPartyGrid(pets, selected, equippedUid) {
  const key = JSON.stringify([selected?.uid, equippedUid, pets.map((p) => [
    p.uid, p.name, p.level, p.formId, p.shiny, p.favorite, savingFavorites.has(p.uid),
  ])]);
  if (key === partyGridKey) return;
  partyGridKey = key;

  const collection = $("party-collection");
  const grid = $("party-grid");
  const scrollTop = collection.scrollTop;
  const active = document.activeElement;
  const focused = grid.contains(active) ? active.dataset : null;
  grid.replaceChildren(...pets.map((p) => monCard(p, { selected: p.uid === selected?.uid, equipped: p.uid === equippedUid })));
  collection.scrollTop = scrollTop;
  if (focused) {
    const button = partyButton(focused.uid, focused.action) ?? $("party-favorites");
    button.focus({ preventScroll: true });
  }
}

function evolutionLine(p) {
  if (!p.nextEvolution.length) return "Fully evolved.";
  if (p.everstone) return "Holding an Everstone, so it won't evolve.";
  if (p.nextEvolution.length === 1) {
    const e = p.nextEvolution[0];
    const how = e.method === "level" ? "" : ` (${e.method.replace(/-/g, " ")} → Lv ${e.level} here)`;
    return `Evolves into ${e.name} at Lv ${e.level}${how}.`;
  }
  return `Can evolve into ${p.nextEvolution.map((e) => `${e.name} (Lv ${e.level})`).join(", ")}. You pick.`;
}

function starHint(p) {
  const nextLevel = [10, 20, 30].find((l) => p.level < l);
  const final = p.nextEvolution.length === 0;
  if (p.stars >= 5 || (!nextLevel && final)) return "All stars earned. Raise another Pokémon for more";
  const parts = [];
  if (nextLevel) parts.push(`next at Lv ${nextLevel}`);
  if (!final && !p.everstone) parts.push("+2 for its final evolution");
  return parts.join(", ");
}

function renderPartyDetail(p) {
  const nick = el("input", { id: "party-nickname", type: "text", value: p.nickname ?? "", placeholder: p.species, maxlength: "24" });
  nick.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) nick.blur();
  });
  nick.addEventListener("blur", () => {
    if (nick.value.trim() !== (p.nickname ?? "")) {
      api.updatePet(p.uid, { nickname: nick.value });
    }
  });
  const everstone = el("input", { type: "checkbox", class: "switch", checked: p.everstone });
  everstone.addEventListener("change", () => api.updatePet(p.uid, { everstone: everstone.checked }));

  const detail = el(
    "div",
    { class: "detail-card" },
    el("h3", {}, `${p.name}${p.nickname ? ` · ${p.species}` : ""}${p.formId !== p.speciesId ? ` (as ${p.forms.find((f) => f.id === p.formId)?.name})` : ""}`),
    el(
      "p",
      { class: "muted" },
      `Lv ${p.level} · ${p.origin === "starter" ? "Your starter" : `Caught ${new Date(p.caughtAt).toLocaleDateString()}`}. ${evolutionLine(p)}`,
    ),
    el(
      "div",
      { class: "field" },
      el("span", { class: "label" }, "Trainer stars", el("small", {}, starHint(p))),
      el("span", { class: "pet-stars", title: `${p.stars} of 5` }, "★".repeat(p.stars) + "☆".repeat(5 - p.stars)),
    ),
    el("div", { class: "field" }, el("label", { class: "label", for: "party-nickname" }, "Nickname"), nick),
    p.forms.length > 1
      ? el(
          "div",
          { class: "field" },
          el("span", { class: "label" }, "Form", el("small", {}, "How it looks. Level and evolution don't change")),
          el(
            "div",
            { class: "forms" },
            p.forms.map((f) => {
              const img = el("img", { alt: f.name, title: f.name, draggable: "false", class: "sprite-px" });
              setSprite(img, f.id, { animated: false, shiny: p.shiny });
              return el("button", { class: `form${f.id === p.formId ? " on" : ""}`, title: f.name, onclick: () => api.setForm(p.uid, f.id) }, img);
            }),
          ),
        )
      : null,
    el(
      "div",
      { class: "field" },
      el("span", { class: "label" }, "Everstone", el("small", {}, "Keeps it from evolving")),
      everstone,
    ),
    p.awaitingChoice && !p.everstone
      ? el("div", { class: "actions" }, p.options.map((o) => el("button", { class: "btn primary", onclick: () => api.evolve(p.uid, o.id) }, `Evolve → ${o.name}`)))
      : null,
  );
  $("party-detail").replaceChildren(detail);
}

function renderPartySummary(p, equippedUid) {
  $("party-summary").classList.toggle("hidden", !p);
  const details = $("party-details");
  details.classList.toggle("hidden", !p);
  if (!p) return;

  const sprite = $("party-summary-sprite");
  const opts = { animated: false, shiny: p.shiny };
  if (sprite.dataset.want !== `${p.formId}:${JSON.stringify(opts)}`) setSprite(sprite, p.formId, opts);
  $("party-summary-name").textContent = p.name;
  $("party-summary-meta").textContent = `${p.nickname ? `${p.species} · ` : ""}Lv ${p.level}`;

  const equip = $("party-equip");
  const onDesktop = p.uid === equippedUid;
  const shouldRestoreFocus = onDesktop && document.activeElement === equip;
  equip.dataset.uid = p.uid;
  equip.disabled = onDesktop;
  equip.classList.toggle("primary", !onDesktop);
  equip.textContent = onDesktop ? "On your desktop" : "Put on desktop";
  if (shouldRestoreFocus) partyButton(p.uid, "select")?.focus({ preventScroll: true });

  // Leave an in-progress nickname edit intact when usage or sessions update.
  if (!details.open || (document.activeElement?.id === "party-nickname" && details.dataset.uid === p.uid)) return;
  const key = JSON.stringify(p);
  if (key === partyDetailKey) return;
  partyDetailKey = key;
  details.dataset.uid = p.uid;
  renderPartyDetail(p);
}

function renderPartyProgress(g) {
  $("party-dex").textContent = `Pokédex ${g.dexCaught} / ${g.dexTotal} · ${fmtTokens(g.lifetimeTokens)} tokens since you started · Only the pet on your desktop earns XP`;
  const key = JSON.stringify([g.stars, g.perks.list]);
  if (key === partyPerksKey) return;
  partyPerksKey = key;
  $("party-perks").replaceChildren(
    el("div", { class: "perks-title" }, `★ ${g.stars} Trainer stars`, el("small", {}, "Each Pokémon: Lv 10, 20, 30 and +2 for a final evolution (5 max)")),
    ...g.perks.list.map((k) => el("div", { class: `perk${k.unlocked ? " on" : ""}` }, el("b", {}, `★ ${k.stars}`), el("span", {}, k.label))),
  );
}

function renderParty() {
  const g = state.game;
  const hasPets = g.pets.length > 0;
  $("party-start").classList.toggle("hidden", hasPets);
  $("party-content").classList.toggle("hidden", !hasPets);
  if (!hasPets) return;

  const query = $("party-query");
  const term = normalizePartyName(query.value.trim());
  const favoriteCount = g.pets.filter((p) => p.favorite).length;
  $("party-clear").classList.toggle("hidden", !query.value);
  $("party-all").setAttribute("aria-pressed", String(!favoritesOnly));
  $("party-favorites").setAttribute("aria-pressed", String(favoritesOnly));
  $("party-all-count").textContent = g.pets.length;
  $("party-favorite-count").textContent = favoriteCount;

  const visible = g.pets
    .filter((p) => (!favoritesOnly || p.favorite) && (!term || [p.species, p.nickname].some((name) => normalizePartyName(name).includes(term))))
    .sort((a, b) => (b.uid === g.equippedUid) - (a.uid === g.equippedUid) || b.level - a.level);
  const matches = term ? `${visible.length} ${visible.length === 1 ? "match" : "matches"}` : "";
  const results = $("party-results");
  if (results.textContent !== matches) results.textContent = matches;

  if (!g.pets.some((p) => p.uid === selectedUid)) selectedUid = g.equippedUid;
  const selected = visible.find((p) => p.uid === selectedUid) ?? visible[0];
  const noFavorites = favoritesOnly && favoriteCount === 0;
  $("party-empty").classList.toggle("hidden", Boolean(selected));
  if (!selected) {
    $("party-empty-title").textContent = noFavorites ? "No favorites yet" : "No Pokémon found";
    $("party-empty-help").textContent = noFavorites
      ? "Tap a heart in All to save a favorite."
      : (favoritesOnly ? "Try another name or search in All." : "Try a different species or nickname.");
  }
  renderPartyGrid(visible, selected, g.equippedUid);
  renderPartySummary(selected, g.equippedUid);
  renderPartyProgress(g);
}

function updatePartyResults() {
  renderParty();
  $("party-collection").scrollTop = 0;
}

const partyQuery = $("party-query");
function clearPartyQuery() {
  partyQuery.value = "";
  partyQuery.focus();
  updatePartyResults();
}

partyQuery.addEventListener("input", updatePartyResults);
partyQuery.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && partyQuery.value && !event.isComposing) {
    event.preventDefault();
    event.stopPropagation();
    clearPartyQuery();
  }
});
$("party-clear").addEventListener("click", clearPartyQuery);
$("party-all").addEventListener("click", () => {
  favoritesOnly = false;
  updatePartyResults();
});
$("party-favorites").prepend(partyHeartIcon());
$("party-favorites").addEventListener("click", () => {
  favoritesOnly = true;
  updatePartyResults();
});
$("party-details").addEventListener("toggle", () => {
  if (tab === "party" && $("party-details").open) renderParty();
});
$("party-equip").addEventListener("click", async (event) => {
  const uid = event.currentTarget.dataset.uid;
  partyError("");
  try {
    await api.equip(uid);
    selectedUid = uid;
    $("party-collection").scrollTop = 0;
  } catch {
    partyError("Couldn’t put this Pokémon on your desktop. Try again.");
  }
});

// ---------- settings ----------

function seg(value, options, onchange) {
  return el(
    "div",
    { class: "seg" },
    options.map(([v, label]) => el("button", { class: v === value ? "on" : "", onclick: () => onchange(v) }, label)),
  );
}

function toggle(checked, onchange) {
  const input = el("input", { type: "checkbox", class: "switch", checked });
  input.addEventListener("change", () => onchange(input.checked));
  return input;
}

function numberField(value, { min, step, scale = 1, onchange }) {
  const input = el("input", { type: "number", value: String(value / scale), min: String(min), step: String(step), style: "width:84px;text-align:right" });
  const commit = () => {
    const n = Number(input.value);
    if (Number.isFinite(n) && n >= min) onchange(n * scale);
  };
  input.addEventListener("change", commit);
  input.addEventListener("keydown", (e) => e.key === "Enter" && input.blur());
  return input;
}

function field(label, hint, control) {
  return el("div", { class: "field" }, el("span", { class: "label" }, label, hint ? el("small", {}, hint) : null), control);
}

// ---------- shortcuts ----------

let recording = null; // { id, el, timer } while a shortcut is being recorded
const RECORD_TIMEOUT_MS = 14_000; // the main process restores shortcuts after 15 s regardless

function stopRecording() {
  if (!recording) return;
  document.removeEventListener("keydown", onRecordKey, true);
  clearTimeout(recording.timer);
  recording = null;
  api.recordShortcut(false).catch(() => {});
}

function startRecording(id, button) {
  stopRecording();
  recording = {
    id,
    el: button,
    timer: setTimeout(() => {
      stopRecording();
      render();
    }, RECORD_TIMEOUT_MS),
  };
  button.classList.add("recording");
  button.textContent = "Type shortcut…";
  document.addEventListener("keydown", onRecordKey, true);
  api.recordShortcut(true).catch(() => {});
}

function onRecordKey(e) {
  if (!recording) return;
  e.preventDefault();
  e.stopPropagation();
  if (["Control", "Alt", "Shift", "Meta", "CapsLock", "Fn"].includes(e.key)) return; // wait for the key
  const { id } = recording;
  if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
    stopRecording();
    render();
    return;
  }
  const keys = { code: e.code, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey };
  document.removeEventListener("keydown", onRecordKey, true);
  clearTimeout(recording.timer);
  recording = null;
  api
    .setShortcut(id, { keys })
    .then(() => (shortcutErrors[id] = null))
    .catch((err) => (shortcutErrors[id] = err.message))
    .finally(() => {
      api.recordShortcut(false).catch(() => {});
      render();
    });
}

const shortcutErrors = {};

function shortcutHint(sc) {
  if (shortcutErrors[sc.id]) return el("small", { class: "warn" }, shortcutErrors[sc.id]);
  if (sc.state === "unavailable") return el("small", {}, sc.needs === "appshots" ? "Turn on Appshots to use it" : "Not available");
  if (!sc.enabled) return el("small", {}, "Off");
  if (sc.state === "failed") return el("small", { class: "warn" }, sc.error ?? "Couldn't register");
  if (sc.conflicts.length) {
    const who = sc.conflicts.join(", ");
    const other = sc.fallbackDisplay ? `Try ${sc.fallbackDisplay} if both respond.` : "Pick another if both respond.";
    return el("small", { class: "warn" }, `${who[0].toUpperCase()}${who.slice(1)} may also use ${sc.display}. ${other}`);
  }
  if (sc.isDefault) return el("small", {}, "Works in any app");
  const reset = el("a", { href: "#", class: "link" }, `Reset to ${sc.defaultDisplay}`);
  reset.addEventListener("click", (e) => {
    e.preventDefault();
    shortcutErrors[sc.id] = null;
    api.setShortcut(sc.id, { reset: true }).catch(() => {});
  });
  return el("small", {}, "Works in any app · ", reset);
}

function shortcutRow(sc) {
  const cap = el("button", { class: "keycap", title: "Click, then press a new shortcut" }, sc.display);
  cap.addEventListener("click", () => startRecording(sc.id, cap));
  const onOff = toggle(sc.enabled, (v) => {
    shortcutErrors[sc.id] = null;
    api.setShortcut(sc.id, { enabled: v }).catch(() => {});
  });
  return el("div", { class: "field" }, el("span", { class: "label" }, sc.label, shortcutHint(sc)), el("div", { class: "shortcut-controls" }, cap, onOff));
}

// ---------- Appshots ----------

let appshotsBusy = false; // while macOS may be showing a permission prompt
let appshotsError = null;

function appshotsAction(patch) {
  if (appshotsBusy) return;
  appshotsBusy = true;
  appshotsError = null;
  render();
  api
    .setAppshots(patch)
    .catch((err) => (appshotsError = err.message))
    .finally(() => {
      appshotsBusy = false;
      render();
    });
}

const WATCH_ERRORS = {
  "input-monitoring": "Command+Command needs Input Monitoring. Allow it below, then quit and reopen the app.",
  stopped: "Command+Command stopped working. Turn it off and on again.",
  failed: "Couldn't watch for Command+Command.",
  missing: "Appshots aren't available in this build.",
};

function appshotsRows() {
  const a = state.appshots;
  if (!a) return [];
  if (!a.supported) return [field("Appshots", "Needs macOS 14 or later", el("small", { class: "muted-note" }, "Unavailable"))];
  if (!a.available) return [field("Appshots", "Not included in this build", el("small", { class: "muted-note" }, "Unavailable"))];
  const sc = (state.shortcuts ?? []).find((x) => x.id === "appshot");
  const keys = sc?.enabled && sc.state === "active" ? sc.display : null;
  const on = toggle(a.enabled, (v) => appshotsAction({ enabled: v }));
  on.disabled = appshotsBusy;
  const rows = [
    field(
      "Appshots",
      "Adds a picture of one window (the app in front, or the one you were in before Quick Chat) to Quick Chat. You can remove it, and nothing is sent until you press Send.",
      on,
    ),
  ];
  if (appshotsError) rows.push(field(el("small", { class: "warn", role: "alert" }, appshotsError), null, null));
  if (!a.enabled) return rows;
  const cc = toggle(a.commandCommand, (v) => appshotsAction({ commandCommand: v }));
  cc.disabled = appshotsBusy;
  const ccHint = a.conflicts?.length
    ? el("small", { class: "warn" }, `${a.conflicts.join(", ")} also uses Command+Command. Use ${keys ?? "the Appshot shortcut"} instead, or quit ${a.conflicts.length === 1 ? "it" : "them"} first.`)
    : a.commandCommand && a.watchError
      ? el("small", { class: "warn" }, WATCH_ERRORS[a.watchError] ?? WATCH_ERRORS.failed)
      : `Press both Command keys together${keys ? `, or ${keys}` : ""}`;
  rows.push(field("Command+Command", ccHint, cc));
  const perm = (label, kind, allowed, why) =>
    field(
      label,
      allowed === true ? why : allowed === false ? el("small", { class: "warn" }, `Not allowed. ${why}`) : why,
      allowed === true
        ? el("span", { class: "ok" }, "Allowed")
        : el("button", { class: "btn", onclick: () => api.openPrivacySettings(kind).catch(() => {}) }, "Open System Settings"),
    );
  const p = a.permissions ?? {};
  rows.push(perm("Screen Recording", "screenRecording", p.screenRecording, "Needed to capture the window"));
  if (a.commandCommand) rows.push(perm("Input Monitoring", "inputMonitoring", p.inputMonitoring, "Needed to notice Command+Command; only modifier keys are watched"));
  const missing = [p.screenRecording === false && "Screen & System Audio Recording", a.commandCommand && p.inputMonitoring === false && "Input Monitoring"].filter(Boolean);
  if (missing.length) {
    rows.push(field(el("small", { class: "muted-note wrap" }, "After allowing it, reopen Settings. macOS may ask you to quit and reopen the app."), null, null));
    rows.push(manualAddRow(a.app, missing));
  }
  return rows;
}

// macOS doesn't always list an app that asked (Screen Recording often stays empty), so say how
// to add it by hand.
function manualAddRow(bundle, lists) {
  const name = bundle?.name ?? "the app";
  const where = lists.join(" and ");
  const steps = `macOS doesn't always add apps by itself. In System Settings → Privacy & Security → ${where}, click +, choose ${name}, then turn it on.`;
  const reveal = bundle ? el("button", { class: "btn", onclick: () => api.revealAppBundle().catch(() => {}) }, "Show in Finder") : null;
  const hint = el("small", { class: "manual-add", id: "appshots-manual-add" }, steps, bundle ? el("span", { class: "bundle-path" }, bundle.path) : null);
  return field("Not in the list?", hint, reveal);
}

// ---------- T3 Code connection ----------

const ACCESS_LABELS = {
  "read-only": "Read only",
  "approval-required": "Approval required",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};
let t3Busy = false;

function t3Action(fn) {
  if (t3Busy) return;
  t3Busy = true;
  render();
  fn()
    .catch(() => {}) // the error shows up in state.t3Connection
    .finally(() => {
      t3Busy = false;
      render();
    });
}

function t3ConnectionRows() {
  const c = state.t3Connection ?? { status: "signed-out" };
  const btn = (label, onclick, primary) => el("button", { class: primary ? "btn primary" : "btn", disabled: t3Busy && c.status !== "connecting", onclick }, label);
  const who = state.profile?.dev ? "this development build" : state.profile?.kind === "custom" ? "this test profile" : "Agent PokePets";
  if (c.status === "connecting") {
    return [field("Waiting for approval…", "Approve it on the T3 Code page in your browser. Approval required is the safest level.", btn("Cancel", () => api.t3CancelConnect()))];
  }
  if (c.status === "connected") {
    const level = ACCESS_LABELS[c.access] ?? "Unknown access";
    const until = c.expiresAt ? new Date(c.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
    const rows = [field(`Connected${c.label ? ` to ${c.label}` : ""}`, `${level}${until ? ` · until ${until}` : ""}`, btn("Disconnect", () => t3Action(() => api.t3Disconnect())))];
    if (c.access === "read-only") rows.push(field(el("small", { class: "warn" }, "Read only can't start or message threads. To change it, disconnect and connect again."), null, null));
    if (c.access === "auto" || c.access === "full-access") rows.push(field(el("small", { class: "warn" }, "Threads started from here may run without asking you. To lower this, disconnect and connect again."), null, null));
    if (c.error) rows.push(field(el("small", { class: "warn" }, c.error), null, null));
    return rows;
  }
  const hint = c.error ? el("small", { class: "warn" }, c.error) : `Lets ${who} start and message T3 threads. You choose what it may do on T3's approval page.`;
  return [field("Connect T3 Code", hint, btn("Connect", () => t3Action(() => api.t3Connect()), true))];
}

const hookActions = { terminal: {} };
const hookAction = (id) => (hookActions[id] ??= {});

function hookControl(installed, action, opts) {
  const label = installed ? "Remove" : "Install";
  const button = el("button", { class: installed ? "btn" : "btn primary", disabled: action.busy }, label);
  button.addEventListener("click", async () => {
    if (action.busy) return;
    action.busy = button.disabled = true;
    action.error = null;
    try {
      if (installed) await api.uninstallHooks(opts);
      else await api.installHooks(opts);
    } catch (err) {
      action.error = `${label} failed. ${err.message}`;
    } finally {
      action.busy = false;
      if (tab === "settings") renderSettings();
      button.disabled = false;
    }
  });
  return button;
}

/** Install/Remove control for one optional provider's hooks. */
function providerHookControl(id, hook, manageHooks) {
  if (!manageHooks) return el("small", { class: "muted-note" }, "Installed app only");
  if (!hook || hook.error) return el("span", { class: "warn" }, "Unreadable");
  if (hook.conflict) return el("span", { class: "warn" }, "Hook name in use");
  const note = hook.disabled ? el("small", { class: "warn" }, `Disabled in ${hook.label}`) : null;
  return el("div", { class: "shortcut-controls" }, note, hookControl(hook.installed, hookAction(id), { provider: id }));
}

function renderSettings() {
  const root = $("tab-settings");
  if (recording) return;
  if (root.contains(document.activeElement) && document.activeElement.tagName === "INPUT" && document.activeElement.type !== "checkbox") return;
  const petShortcut = (state.shortcuts ?? []).find((x) => x.id === "togglePet");
  const s = state.settings;
  const set = (patch) => api.setSettings(patch);
  const hooks = state.health.hooks ?? {};
  const hookLine = (h) => {
    if (!h || h.error) return el("span", { class: "warn" }, "Unreadable");
    if (h.installed) return el("span", { class: "ok" }, h.agentPet ? "Installed · AgentPet too" : "Installed");
    return el("span", { class: "warn" }, "Not installed");
  };
  const terminalHooksInstalled = hooks.claude?.installed && hooks.codex?.installed;

  const nodes = [
    el("div", { class: "settings-title" }, "Pet"),
    el(
      "div",
      { class: "settings-group" },
      field("Show pet", petShortcut?.enabled && petShortcut.state === "active" ? `${petShortcut.display} toggles it` : null, toggle(s.petVisible, (v) => set({ petVisible: v }))),
      field("Size", null, seg(s.petSize, [["small", "S"], ["medium", "M"], ["large", "L"]], (v) => set({ petSize: v }))),
      field(
        "Motion",
        s.animation === "calm" ? "Mostly still; breathes every few seconds" : s.animation === "still" ? "No movement" : "Idles continuously",
        seg(s.animation, [["still", "Still"], ["calm", "Calm"], ["lively", "Lively"]], (v) => set({ animation: v })),
      ),
      field(
        "When dragged",
        s.dragStyle === "held" ? "Holds still and swings a little" : "Walks the way you carry it",
        seg(s.dragStyle ?? "walk", [["held", "Held"], ["walk", "Walk"]], (v) => set({ dragStyle: v })),
      ),
      field(
        "Thread cards",
        s.tray === "always" ? "Above the pet; hover to see more" : s.tray === "hover" ? "Only while you hover the pet" : "Hidden; the pet shows a status dot",
        seg(s.tray, [["always", "Always"], ["hover", "On hover"], ["off", "Off"]], (v) => set({ tray: v })),
      ),
      field("Cards shown", "Before hovering (up to 6)", numberField(s.trayMax, { min: 1, step: 1, onchange: (v) => set({ trayMax: v }) })),
    ),
    el("div", { class: "settings-title" }, "Agents"),
    el(
      "div",
      { class: "settings-group" },
      field("T3 Code", state.health.t3 ? "Reading T3's thread list" : "T3 Code not found", toggle(s.sources.t3, (v) => set({ sources: { t3: v } }))),
      field("Claude Code (terminal)", null, toggle(s.sources.claude, (v) => set({ sources: { claude: v } }))),
      field("Codex (terminal & app)", null, toggle(s.sources.codex, (v) => set({ sources: { codex: v } }))),
      field("Antigravity", null, toggle(s.sources.antigravity, (v) => set({ sources: { antigravity: v } }))),
      field("Show subagent threads", "Shows linked workers as separate threads. Parent cards already count active subagents.", toggle(s.showSubagents, (v) => set({ showSubagents: v }))),
      field("Keep finished agents for", "Minutes, unless you open or dismiss them", numberField(s.readyRetentionMin, { min: 5, step: 5, onchange: (v) => set({ readyRetentionMin: v }) })),
      field("Notifications", "macOS alerts for agents that need you, encounters and evolutions", toggle(s.notifications, (v) => set({ notifications: v }))),
    ),
    el("div", { class: "settings-title" }, "T3 Code sign-in"),
    el("div", { class: "settings-group", id: "t3-connection" }, t3ConnectionRows()),
    el("div", { class: "settings-title" }, "Progress"),
    el(
      "div",
      { class: "settings-group" },
      field("Encounter every", "Million tokens (T3 Code's count, cache reads included)", numberField(s.encounterEvery, { min: 1, step: 10, scale: 1e6, onchange: (v) => set({ encounterEvery: v }) })),
      field("Tokens per XP", "Higher means slower leveling. Lv 16 needs 4,096 XP", numberField(s.tokensPerXp, { min: 100, step: 1000, onchange: (v) => set({ tokensPerXp: v }) })),
    ),
    el("div", { class: "settings-title" }, "Hooks"),
    el(
      "div",
      { class: "settings-group" },
      field("Claude Code", hooks.claude?.file, hookLine(hooks.claude)),
      field("Codex", "New Codex hooks need approval once in Codex's hook settings", hookLine(hooks.codex)),
      field("Antigravity", "Opt in to Antigravity conversation cards", providerHookControl("antigravity", hooks.antigravity, state.profile?.manageHooks)),
      field("Claude Code and Codex hooks", null, state.profile?.manageHooks
        ? hookControl(terminalHooksInstalled, hookActions.terminal)
        : el("small", { class: "muted-note" }, "Installed app only")),
      Object.values(hookActions).filter((action) => action.error).map((action) =>
        field(el("small", { class: "warn", role: "alert" }, action.error), null, null)),
    ),
    el("div", { class: "settings-title" }, "Appshots"),
    el("div", { class: "settings-group", id: "appshots" }, appshotsRows()),
    el("div", { class: "settings-title" }, "Keyboard shortcuts"),
    el(
      "div",
      { class: "settings-group" },
      (state.shortcuts ?? []).map(shortcutRow),
      state.dev ? el("div", { class: "field" }, el("span", { class: "label" }, el("small", {}, "Development build: shortcuts start off. If you give one the same combo as the installed app, both respond."))) : null,
    ),
    el("div", { class: "settings-title" }, "App"),
    el(
      "div",
      { class: "settings-group" },
      state.profile?.manageLoginItem ? field("Open at login", null, toggle(s.launchAtLogin, (v) => set({ launchAtLogin: v }))) : null,
      !state.profile?.manageHooks ? field(state.profile?.dev ? "Development data" : "Custom data", state.profile?.dataDir, el("small", { class: "muted-note" }, "Separate from the installed app")) : null,
      state.profile?.manageHooks ? field("Wake with agents", "If it's closed, a new Claude Code or Codex prompt opens it", toggle(s.wakeWithAgents !== false, (v) => set({ wakeWithAgents: v }))) : null,
    ),
  ];
  if (state.debug) {
    nodes.push(
      el("div", { class: "settings-title" }, "Debug"),
      el(
        "div",
        { class: "settings-group" },
        el(
          "div",
          { class: "field" },
          el("span", { class: "label" }, "Add tokens"),
          el(
            "div",
            { style: "display:flex;gap:6px" },
            [1e6, 1e7, 1e8, 1e9].map((n) => el("button", { class: "btn", onclick: () => api.debugAddTokens(n) }, `+${fmtTokens(n)}`)),
          ),
        ),
      ),
    );
  }
  root.replaceChildren(...nodes);
}

// ---------- starter ----------

function renderStarter() {
  const overlay = $("starter");
  document.body.classList.toggle("starter-mode", state.game.needsStarter);
  if (!state.game.needsStarter) {
    overlay.classList.add("hidden");
    return;
  }
  if (!overlay.classList.contains("hidden")) return;
  overlay.classList.remove("hidden");
  overlay.replaceChildren(
    el("h2", {}, "Choose your partner"),
    el(
      "p",
      {},
      "Your partner sits on your desktop and shows what your agents are doing. It earns XP from every token they burn, the same count T3 Code shows. A wild Pokémon appears every ",
      fmtTokens(state.settings.encounterEvery),
      " tokens.",
    ),
    el(
      "div",
      { class: "starter-grid" },
      state.game.starters.map((s) => {
        const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
        setSprite(img, s.id, { animated: true });
        return el("button", { class: "mon", onclick: () => api.chooseStarter(s.id) }, img, el("span", { class: "n" }, s.name));
      }),
    ),
  );
}

// ---------- footer, tabs ----------

function renderFooter() {
  const today = state.usage.today;
  const total = Object.values(today).reduce((a, b) => a + b, 0);
  const parts = Object.entries(today)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => `${agentInfo(p).label} ${fmtTokens(n)}`);
  $("footer").replaceChildren(
    el("span", {}, `Today ${fmtTokens(total)} tokens${parts.length ? ` · ${parts.join(" · ")}` : ""}`),
    el("span", { title: "Reading T3 Code's thread list" }, state.health.t3 ? "T3 ●" : "T3 ○"),
  );
}

function setTab(next) {
  stopRecording();
  const enteringParty = next === "party" && tab !== next;
  tab = next;
  for (const b of document.querySelectorAll("#tabs button")) b.classList.toggle("active", b.dataset.tab === tab);
  for (const t of ["agents", "party", "settings"]) $(`tab-${t}`).classList.toggle("hidden", t !== tab);
  render();
  if (enteringParty) $("tab-party").parentElement.scrollTop = 0;
}

function render(next) {
  if (next) state = next;
  if (!state) return;
  renderHeader();
  renderEncounterBanner();
  renderEvolutionBanner();
  const openError = $("session-open-error");
  const openMessage = state.sessionOpenError?.message ?? "";
  openError.hidden = tab !== "agents" || !openMessage;
  if (openError.textContent !== openMessage) openError.textContent = openMessage;
  renderAgents();
  if (tab === "party") renderParty();
  if (tab === "settings") renderSettings();
  renderFooter();
  renderStarter();
}

document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
document.addEventListener("keydown", (e) => e.key === "Escape" && !recording && api.hidePanel());
const cancelRecording = () => {
  if (!recording) return;
  stopRecording();
  render();
};
window.addEventListener("blur", cancelRecording);
window.addEventListener("pagehide", cancelRecording);
document.addEventListener("visibilitychange", () => document.hidden && cancelRecording());
api.onPanelTab((t) => setTab(t));
api.onGameEvent((e) => {
  if (e.type === "evolution-choice") bannerDismissed.delete(e.uid);
});
api.state().then((s) => render(s));
api.onState((s) => render(s));
setInterval(() => state && renderAgents(), 30_000); // keep "5m ago" fresh
