"use strict";
const api = window.pokepets;
const IS_MAC = api.platform === "darwin";
document.documentElement.dataset.platform = api.platform ?? "darwin";
const { el, fmtTokens, ago, agentInfo, STATUS, setSprite } = PP;
const $ = (id) => document.getElementById(id);

let state = null;
let tab = "agents";
let catchingEncounter = false;
let encounterNotice = null;
const STAR_RULES = "Each Pokémon you catch is worth 1 star, its first evolution +1 and its second evolution +2";

function equippedPet() {
  return state.game.pets.find((p) => p.uid === state.game.equippedUid) ?? null;
}

// ---------- header ----------

function renderHeader() {
  const pet = equippedPet();
  const g = state.game;
  if (!pet) {
    $("hero-name").textContent = "No starter yet";
    $("hero-level").textContent = "";
    $("xp-fill").style.width = "0%";
    $("xp-text").textContent = "";
    $("encounter-text").textContent = "";
    $("evolve-next").classList.add("hidden");
    return;
  }
  setSprite($("hero-sprite"), pet.formId, { animated: state.settings.animation !== "still", shiny: pet.shiny, pixelScale: 1 });
  $("hero-name").textContent = `${pet.name}${pet.shiny ? " ✨" : ""}`;
  $("hero-level").textContent = pet.nickname ? `Lv ${pet.level} ${pet.species}` : `Lv ${pet.level}`;
  $("xp-fill").style.width = `${Math.round(pet.progress * 100)}%`;
  $("xp-text").textContent = pet.level >= 100 ? "Max level" : `${fmtTokens(pet.tokensToNextLevel)} tokens to Lv ${pet.level + 1}`;
  $("encounter-text").textContent = `Encounter in ${fmtTokens(g.tokensToEncounter)}`;
  renderNextEvolution(pet);
  const next = g.perks.next;
  $("stars").textContent = `★ ${g.stars}`;
  $("stars").title = next
    ? `Trainer stars. ${next.stars - g.stars} more to unlock: ${next.label}.\n${STAR_RULES}.`
    : "Trainer stars. All perks unlocked.";
  $("encounter-text").title = `One wild Pokémon every ${fmtTokens(g.encounterEvery)} tokens`;
}

/** What a pet turns into next and when: "Charizard at Lv 36". Null if it won't evolve. */
function nextEvolutionText(p) {
  if (p.evolvesAt == null || p.everstone) return null;
  const into = p.nextEvolution.length === 1 ? p.nextEvolution[0].name : `${p.nextEvolution.length} choices`;
  return p.level >= p.evolvesAt ? `Ready to evolve: ${into}` : `${into} at Lv ${p.evolvesAt}`;
}

function renderNextEvolution(pet) {
  const row = $("evolve-next");
  const text = nextEvolutionText(pet);
  row.classList.toggle("hidden", !text);
  if (!text) return;
  const img = row.querySelector("img");
  const single = pet.nextEvolution.length === 1;
  img.classList.toggle("hidden", !single);
  if (single) setSprite(img, pet.nextEvolution[0].id, { animated: false, shiny: pet.shiny });
  row.querySelector("span").textContent = pet.tokensToEvolution > 0 ? `${text} · ${fmtTokens(pet.tokensToEvolution)} to go` : text;
}

async function catchEncounter(id, option) {
  if (catchingEncounter) return;
  catchingEncounter = true;
  encounterNotice = null;
  renderEncounterBanner();
  try {
    const caught = await api.chooseEncounter(id, option.speciesId, Boolean(option.shiny));
    if (!caught) encounterNotice = { id, message: "Already collected. Try the updated encounter." };
  } catch {
    encounterNotice = { id, message: "Couldn’t start the catch. Try again." };
  } finally {
    catchingEncounter = false;
    renderEncounterBanner();
  }
}

// The banners rebuild only when what they show changes, so a state push doesn't take focus off
// their buttons. When a rebuild or hiding does, focus moves to the same button in the new content,
// else the first one, else the current tab.
function updateBanner(banner, key, build) {
  const focused = banner.contains(document.activeElement) ? document.activeElement.dataset.key ?? "" : null;
  banner.classList.toggle("hidden", key === null);
  if (key === null) {
    delete banner.dataset.key;
  } else if (key !== banner.dataset.key) {
    banner.dataset.key = key;
    banner.replaceChildren(...build());
  }
  // A hidden banner still contains its focused button until Chromium blurs it, so hiding always
  // moves focus on.
  if (focused === null || (key !== null && banner.contains(document.activeElement))) return;
  const same = key === null ? null : banner.querySelector(`[data-key="${CSS.escape(focused)}"]`) ?? banner.querySelector("button");
  (same ?? document.querySelector(`#tabs [data-tab="${tab}"]`)).focus();
}

function renderEncounterBanner() {
  const banner = $("encounter-banner");
  const all = state.game.pendingEncounters;
  const pending = all[0];
  const notice = pending && encounterNotice?.id === pending.id ? encounterNotice.message : null;
  const rare = Boolean(state.game.rareEncounter);
  const key = pending ? JSON.stringify([pending.id, pending.options, notice, all.length, rare]) : null;
  updateBanner(banner, key, () => {
    const { id, options } = pending;
    const single = options.length === 1;
    const more = all.length > 1 ? `${all.length - 1} more waiting` : null;
    banner.classList.toggle("inline", single);
    // One Pokémon stays a secret, like the desktop tile: a ball, no name or level.
    if (single) {
      const ball = CatchScene.ballIcon({ rare });
      ball.addEventListener("pointerenter", () => CatchScene.peek(ball, options[0]));
      ball.addEventListener("pointerleave", () => CatchScene.peek(null));
      return [
        ball,
        el("div", { class: "wild-text" },
          el("p", {}, "Wild Pokémon"),
          notice ? el("small", { role: "status", class: "more-pending warn" }, notice) : more && el("small", { class: "more-pending" }, more),
        ),
        el("button", { class: "btn catch", dataset: { key: "catch" }, onclick: () => catchEncounter(id, options[0]) }, "Catch"),
      ];
    }
    return [
      el("p", {}, `${options.length} wild Pokémon appeared! Catch one:`),
      el(
        "div",
        { class: "wild-choices" },
        options.map((o, i) => {
          const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
          setSprite(img, o.speciesId, { animated: false, shiny: o.shiny });
          return el(
            "button",
            { class: "wild", dataset: { key: `wild:${i}:${o.speciesId}:${o.shiny ? 1 : 0}` }, "aria-label": `Catch ${o.name}, level ${o.level}${o.shiny ? ", shiny" : ""}`, onclick: () => catchEncounter(id, o) },
            o.shiny ? el("span", { class: "shiny" }, "✨") : null,
            img,
            el("span", { class: "n" }, o.name),
            el("span", { class: "l" }, `Lv ${o.level}`),
          );
        }),
      ),
      ...(notice ? [el("small", { role: "status", class: "more-pending warn" }, notice)] : []),
      ...(more ? [el("small", { class: "more-pending" }, more)] : []),
    ];
  });
  // Busy buttons stay focusable (a disabled one would drop focus); catchEncounter ignores them.
  for (const b of banner.querySelectorAll("button")) b.setAttribute("aria-disabled", String(catchingEncounter));
}

function renderEvolutionBanner() {
  const banner = $("evolve-banner");
  const pet = state.game.pets.find((p) => p.awaitingChoice && !p.everstone && !p.evolveLater);
  const key = pet ? JSON.stringify([pet.uid, pet.name, pet.shiny, pet.options]) : null;
  updateBanner(banner, key, () => [
    el("div", { class: "evolve-head" },
      el("p", {}, `${pet.name} can evolve! Pick one:`),
      el("button", { class: "link", dataset: { key: "not-now" }, title: "Pick later in Party", onclick: () => api.evolveLater(pet.uid) }, "Not now"),
    ),
    el("div", { class: `wild-choices${pet.options.length > 3 ? " many" : ""}` }, pet.options.map((o) => {
      const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
      setSprite(img, o.id, { animated: false, shiny: pet.shiny });
      return el("button", { class: "wild", dataset: { key: `evolve:${o.id}` }, "aria-label": `Evolve into ${o.name}`, onclick: () => api.evolve(pet.uid, o.id) }, img, el("span", { class: "n" }, o.name));
    })),
  ]);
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
      onkeydown: (e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        open();
      },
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
        el("span", { class: "worker-label" }, "subagent"),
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
  tag.style.background = agent.tag ?? agent.color;
  tag.classList.toggle("ink-dark", agent.ink === "dark");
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
      "Start a coding agent (T3 Code, Claude Code, Codex and more) and it shows up here.",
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
    evolveMeter(p),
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

/** How close a Pokémon is to evolving, on its Party card. */
function evolveMeter(p) {
  const text = nextEvolutionText(p);
  if (!text) return el("span", { class: "evolve-meter none" }, el("span", { class: "track" }), el("small", {}, p.evolvesAt != null ? "Everstone" : p.forms.length > 1 ? "Fully evolved" : "Doesn’t evolve"));
  const ready = p.level >= p.evolvesAt;
  return el("span", { class: `evolve-meter${ready ? " ready" : ""}`, title: text },
    el("span", { class: "track" }, el("i", { style: `width:${Math.round(p.evolutionProgress * 100)}%` })),
    el("small", {}, ready ? "Ready to evolve" : `Evolves at ${p.evolvesAt}`),
  );
}

function partyButton(uid, action) {
  return $("party-grid").querySelector(`[data-uid="${CSS.escape(uid)}"][data-action="${action}"]`);
}

function renderPartyGrid(pets, selected, equippedUid) {
  const key = JSON.stringify([selected?.uid, equippedUid, pets.map((p) => [
    p.uid, p.name, p.level, p.formId, p.shiny, p.favorite, savingFavorites.has(p.uid), p.everstone, p.evolvesAt, Math.round((p.evolutionProgress ?? 0) * 100),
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
  if (p.stars >= p.maxStars) return "All stars earned. Catch and evolve others for more";
  if (p.everstone) return "Holding an Everstone, so no evolution stars for now";
  const gain = p.nextEvolutionStars;
  return `+${gain} ${gain === 1 ? "star" : "stars"} when it evolves`;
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
      el("span", { class: "pet-stars", title: `${p.stars} of ${p.maxStars}` }, "★".repeat(p.stars) + "☆".repeat(Math.max(0, p.maxStars - p.stars))),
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
  const evolution = nextEvolutionText(p);
  $("party-summary-meta").textContent = [
    p.nickname && p.species,
    `Lv ${p.level}`,
    evolution,
    evolution && p.tokensToEvolution > 0 && `${fmtTokens(p.tokensToEvolution)} to go`,
  ].filter(Boolean).join(" · ");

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
  const dexKey = `${g.dexCaught}/${g.dexTotal}/${g.lifetimeTokens}`;
  const line = $("party-dex");
  if (line.dataset.key !== dexKey) {
    line.dataset.key = dexKey;
    line.replaceChildren(
      el("button", { type: "button", class: "link", id: "open-pokedex", onclick: () => Sheets.show("pokedex") }, `Pokédex ${g.dexCaught} / ${g.dexTotal} ›`),
      ` · ${fmtTokens(g.lifetimeTokens)} tokens since you started · Only the pet on your desktop earns XP`,
    );
  }
  const key = JSON.stringify([g.stars, g.perks.list]);
  if (key === partyPerksKey) return;
  partyPerksKey = key;
  $("party-perks").replaceChildren(
    el("div", { class: "perks-title" }, `★ ${g.stars} Trainer stars`, el("small", {}, STAR_RULES)),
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
    // The pet on the desktop first, then favorites, then by level.
    .sort((a, b) => (b.uid === g.equippedUid) - (a.uid === g.equippedUid) || b.favorite - a.favorite || b.level - a.level);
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
      ? "Click a heart in All to save a favorite."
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

/** From the Pokédex: show this Pokémon in Party, clearing anything that would hide it. */
function showInParty(uid) {
  selectedUid = uid;
  favoritesOnly = false;
  partyQuery.value = "";
  setTab("party");
  partyButton(uid, "select")?.scrollIntoView({ block: "nearest" });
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

let advancedOpen = false; // the tab is rebuilt on every state push

// `data-key` lets renderSettings put keyboard focus back on the same control after a rebuild.
function seg(name, value, options, onchange) {
  return el(
    "div",
    { class: "seg", role: "group", "aria-label": name },
    options.map(([v, label, attrs]) =>
      el("button", { type: "button", class: v === value ? "on" : "", "aria-pressed": String(v === value), "data-key": `${name}:${v}`, onclick: () => onchange(v), ...attrs }, label),
    ),
  );
}

// A busy switch stays focusable (a disabled one would drop keyboard focus on the next render)
// and ignores changes until the work is done.
function toggle(name, checked, onchange, key = name, busy = false) {
  const input = el("input", { type: "checkbox", class: "switch", checked, "aria-label": name, "aria-disabled": busy ? "true" : null, "data-key": key });
  input.addEventListener("change", () => (busy ? (input.checked = !input.checked) : onchange(input.checked)));
  return input;
}

function numberField(name, value, { min, max, step, scale = 1, unit, className, onchange }) {
  const input = el("input", { type: "number", class: className ? `num ${className}` : "num", value: String(value / scale), min: String(min), max: max == null ? null : String(max), step: String(step), "aria-label": unit ? `${name} (${unit})` : name, "data-key": name });
  // Out-of-range values are clamped, and the field shows what was saved.
  const commit = () => {
    const n = Number(input.value);
    if (!Number.isFinite(n * scale) || input.value === "") return void (input.value = String(value / scale));
    const v = Math.min(max ?? Infinity, Math.max(min, n));
    input.value = String(v);
    onchange(v * scale);
  };
  input.addEventListener("change", commit);
  input.addEventListener("keydown", (e) => e.key === "Enter" && input.blur());
  return unit ? el("span", { class: "num-unit" }, input, unit) : input;
}

// A hint string is quiet text; pass an element (or several) for warnings and links.
function field(label, hint, control, attrs) {
  return el("div", { class: "field", ...attrs }, el("span", { class: "label" }, label, typeof hint === "string" ? el("small", {}, hint) : hint), control);
}

const warn = (text, attrs) => el("small", { class: "warn", ...attrs }, text);

function volumeSlider(value, onchange) {
  const input = el("input", { type: "range", class: "volume", min: "0", max: "100", step: "5", value: String(Math.round(value * 100)), "aria-label": "Volume", "data-key": "Volume" });
  // Saved on release, so dragging doesn't play a cry at every step.
  input.addEventListener("change", () => {
    onchange(Number(input.value) / 100);
    input.blur();
  });
  return input;
}

/** Plays the desktop pet's cry so you hear what Sounds will sound like. */
async function previewCry(volume = state.settings.soundVolume ?? 0.6) {
  const pet = equippedPet();
  if (!pet || state.quiet) return;
  const url = await api.cry(pet.formId).catch(() => null);
  if (!url) return;
  const audio = new Audio(url);
  audio.volume = Math.min(1, Math.max(0, volume));
  audio.play().catch(() => {});
}

// ---------- updates ----------

let updateBusy = false;
let releaseOpenFailed = false;

function updateAction(fn) {
  if (updateBusy) return;
  updateBusy = true;
  render();
  fn()
    .catch(() => {}) // errors show up in state.update
    .finally(() => {
      updateBusy = false;
      render();
    });
}

/** The App section's Updates row: this version, what's happening, and the one useful action. */
function updateRow() {
  const u = state.update;
  if (!u) return null;
  const version = `Version ${u.current}${u.test ? " (test feed)" : ""}`;
  // One focus key for every button the row shows, so focus follows it across states.
  const btn = (label, onclick, { primary = false, disabled = false } = {}) =>
    el("button", { class: primary ? "btn primary" : "btn", "aria-disabled": disabled || updateBusy ? "true" : null, "data-key": "update:action", onclick: () => !disabled && updateAction(onclick) }, label);
  const hint = (...lines) => [el("small", {}, version), ...lines.filter(Boolean).map((l) => (typeof l === "string" ? el("small", {}, l) : l))];
  const checkNow = (label = "Check now") => btn(label, () => api.updateCheck(), { disabled: u.status === "checking" });
  const releases = () => btn("View releases", async () => {
    releaseOpenFailed = false;
    try {
      await api.updateOpenRelease();
    } catch {
      releaseOpenFailed = true;
    }
  });
  const manualUpdate = (message) => field("Updates", hint(message, releaseOpenFailed
    ? warn("Couldn't open your browser. Visit github.com/Rezova-Resumes/agent-pokepets/releases", { role: "alert" })
    : null), releases());
  if (!u.enabled) return state.profile?.kind === "prod" ? manualUpdate(u.reason) : field("Updates", hint(u.reason), null);
  switch (u.status) {
    case "checking":
      return field("Updates", hint("Checking…"), checkNow());
    case "available":
    case "downloading":
      return field("Updates", hint(`Downloading ${u.version}… ${Math.round((u.progress ?? 0) * 100)}%`), null);
    case "ready":
      if (u.restartPending) return field("Updates", hint(`${u.version} is ready`, `Restarts when ${u.waitingFor.join(" and ") || "it can"}`), btn("Cancel", () => api.updateCancelRestart()));
      return field("Updates", hint(`Update to ${u.version} is ready`, u.lastError ? warn(u.lastError) : null), btn("Restart", () => api.updateRestart(), { primary: true }));
    case "applying":
      return field("Updates", hint(`Installing ${u.version}…`), null);
    case "error":
      return u.manual
        ? manualUpdate(warn(u.error))
        : field("Updates", hint(warn(u.error)), checkNow("Try again"));
    default: {
      // Offline or rate limited: quiet unless you just pressed Check now.
      const status = u.checkError ? (u.manualCheck ? warn(u.checkError) : `Couldn't check: ${u.checkError}`) : u.checkedAt ? `Up to date · checked ${ago(u.checkedAt) === "just now" ? "just now" : `${ago(u.checkedAt)} ago`}` : null;
      return field("Updates", hint(status), checkNow());
    }
  }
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
  button.setAttribute("aria-label", "Recording. Type the new shortcut, or press Escape to cancel.");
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
  if (shortcutErrors[sc.id]) return warn(shortcutErrors[sc.id]);
  if (sc.state === "unavailable") return el("small", {}, sc.needs === "appshots" ? "Turn on Appshots first" : "Not available");
  if (!sc.enabled) return null;
  if (sc.state === "failed") return warn(sc.error ?? "Couldn't register");
  if (sc.conflicts.length) {
    const who = sc.conflicts.join(", ");
    const other = sc.fallbackDisplay ? `Try ${sc.fallbackDisplay} if both respond.` : "Pick another if both respond.";
    return warn(`${who[0].toUpperCase()}${who.slice(1)} may also use ${sc.display}. ${other}`);
  }
  if (sc.isDefault) return null;
  const reset = el("a", { href: "#", class: "link", "data-key": `shortcut:${sc.id}:reset` }, `Reset to ${sc.defaultDisplay}`);
  reset.addEventListener("click", (e) => {
    e.preventDefault();
    shortcutErrors[sc.id] = null;
    api.setShortcut(sc.id, { reset: true }).catch(() => {});
  });
  return el("small", {}, reset);
}

function shortcutRow(sc) {
  const cap = el("button", { class: "keycap", title: "Click, then press a new shortcut", "aria-label": `${sc.label} shortcut: ${sc.display}`, "data-key": `shortcut:${sc.id}:key` }, sc.display);
  cap.addEventListener("click", () => startRecording(sc.id, cap));
  const onOff = toggle(
    `${sc.label} shortcut`,
    sc.enabled,
    (v) => {
      shortcutErrors[sc.id] = null;
      api.setShortcut(sc.id, { enabled: v }).catch(() => {});
    },
    `shortcut:${sc.id}:on`,
  );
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
  const on = toggle("Appshots", a.enabled, (v) => appshotsAction({ enabled: v }), "Appshots", appshotsBusy);
  const about = "Attaches the window you were in to Quick Chat. Nothing is sent until you press Send.";
  const rows = [field("Appshots", appshotsError ? warn(appshotsError, { role: "alert" }) : about, on)];
  if (!a.enabled) return rows;
  const cc = toggle("Command+Command", a.commandCommand, (v) => appshotsAction({ commandCommand: v }), "Command+Command", appshotsBusy);
  const ccHint = a.conflicts?.length
    ? warn(`${a.conflicts.join(", ")} also uses Command+Command. Use ${keys ?? "the Appshot shortcut"} instead, or quit ${a.conflicts.length === 1 ? "it" : "them"} first.`)
    : a.commandCommand && a.watchError
      ? warn(WATCH_ERRORS[a.watchError] ?? WATCH_ERRORS.failed)
      : `Press both Command keys together${keys ? `, or ${keys}` : ""}`;
  rows.push(field("Command+Command", ccHint, cc));
  const p = a.permissions ?? {};
  const needed = [["Screen Recording", "screenRecording", "Needed to capture the window"]];
  if (a.commandCommand) needed.push(["Input Monitoring", "inputMonitoring", "Needed to notice Command+Command; only modifier keys are watched"]);
  // Granted permissions share one quiet row; each one that isn't gets its own row and button.
  const granted = needed.filter(([, kind]) => p[kind] === true);
  if (granted.length) rows.push(field(granted.map(([label]) => label).join(" and "), null, el("span", { class: "ok" }, "Allowed")));
  for (const [label, kind, why] of needed.filter(([, k]) => p[k] !== true)) {
    const denied = [warn(`Not allowed. ${why}`), el("small", {}, "After allowing it, reopen this panel, or the app if macOS asks.")];
    rows.push(field(label, p[kind] === false ? denied : why, el("button", { class: "btn", "data-key": `perm:${kind}`, "aria-label": `Open ${label} in System Settings`, onclick: () => api.openPrivacySettings(kind).catch(() => {}) }, "Open Settings")));
  }
  const missing = [p.screenRecording === false && "Screen & System Audio Recording", a.commandCommand && p.inputMonitoring === false && "Input Monitoring"].filter(Boolean);
  if (missing.length) rows.push(manualAddRow(a.app, missing));
  return rows;
}

// macOS doesn't always list an app that asked (Screen Recording often stays empty), so say how
// to add it by hand.
function manualAddRow(bundle, lists) {
  const name = bundle?.name ?? "the app";
  const where = lists.join(" and ");
  const steps = `In System Settings → Privacy & Security → ${where}, click +, choose ${name}, then turn it on.`;
  const reveal = bundle ? el("button", { class: "btn", "data-key": "appshots:reveal", onclick: () => api.revealAppBundle().catch(() => {}) }, "Show in Finder") : null;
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
  // One focus key for Connect, Cancel and Disconnect, so focus follows the row across states.
  const btn = (label, onclick, primary) => el("button", { class: primary ? "btn primary" : "btn", "aria-disabled": t3Busy && c.status !== "connecting" ? "true" : null, "data-key": "t3:action", onclick }, label);
  const who = state.profile?.dev ? "this development build" : state.profile?.kind === "custom" ? "this test profile" : "Agent PokePets";
  if (c.status === "connecting") {
    return [field("Waiting for approval…", "Approve it on the T3 Code page in your browser. Approval required is the safest level.", btn("Cancel", () => api.t3CancelConnect()))];
  }
  if (c.status === "connected") {
    const level = ACCESS_LABELS[c.access] ?? "Unknown access";
    const until = c.expiresAt ? new Date(c.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
    // Access warnings and errors sit under the row they're about, not in rows of their own.
    const access =
      c.access === "read-only"
        ? warn("Read only can't start or message threads. To change it, disconnect and connect again.")
        : c.access === "auto" || c.access === "full-access"
          ? warn("Threads started from here may run without asking you. To lower this, disconnect and connect again.")
          : null;
    const hint = [el("small", {}, `${level}${until ? ` · until ${until}` : ""}`), c.error ? warn(c.error) : null, access];
    return [field(`Connected${c.label ? ` to ${c.label}` : ""}`, hint, btn("Disconnect", () => t3Action(() => api.t3Disconnect())))];
  }
  if (c.status === "locked") {
    // Stored, but not read from the Keychain yet: that waits until Quick Chat needs it, so a
    // Keychain prompt never holds up the pet or the menu bar icon.
    return [field("T3 Code sign-in saved", [el("small", {}, "Locked in the macOS Keychain until Quick Chat needs it."), c.error ? warn(c.error) : null], btn("Unlock", () => t3Action(() => api.t3Unlock())))];
  }
  if (c.status === "unavailable") {
    // Unreadable (can't be decrypted on this Mac): asking the Keychain again won't help.
    const fresh = c.readIssue === "unreadable";
    const connect = el("button", { class: fresh ? "btn primary" : "btn", "aria-disabled": t3Busy ? "true" : null, "data-key": "t3:connect", onclick: () => t3Action(() => api.t3Connect()) }, "Connect again");
    const actions = fresh ? connect : el("span", { class: "row-actions" }, btn("Try again", () => t3Action(() => api.t3Unlock()), true), connect);
    return [field(fresh ? "T3 Code sign-in can't be read" : "T3 Code sign-in locked", warn(c.error ?? "The macOS Keychain didn't allow access."), actions)];
  }
  const hint = c.error ? warn(c.error) : `Lets ${who} start and message T3 threads from Quick Chat.`;
  return [field("Connect T3 Code", hint, btn("Connect", () => t3Action(() => api.t3Connect()), true))];
}

const hookActions = { terminal: {}, ...Object.fromEntries(Onboarding.optionalAgents.map(({ id }) => [id, {}])) };
const hookOptions = (id) => id === "antigravity" ? { antigravity: true } : { provider: id };

function hookControl(installed, action, opts, { name, primary = !installed } = {}) {
  const label = installed ? "Remove" : "Install";
  const button = el("button", { class: primary ? "btn primary" : "btn", "aria-disabled": action.busy ? "true" : null, "aria-label": name ? `${label} ${name} hooks` : null, "data-key": `hook:${opts?.antigravity ? "antigravity" : opts?.provider ?? "terminal"}` }, label);
  button.addEventListener("click", async () => {
    if (action.busy) return;
    action.busy = true;
    button.setAttribute("aria-disabled", "true");
    action.error = null;
    try {
      if (installed) await api.uninstallHooks(opts);
      else await api.installHooks(opts);
    } catch (err) {
      action.error = `${label} failed. ${err.message}`;
    } finally {
      action.busy = false;
      if (tab === "settings") renderSettings();
      button.removeAttribute("aria-disabled");
    }
  });
  return button;
}

// A hook file PokePets can't parse: say which, and show the path so it can be fixed.
const unreadableHint = (text, files) => [warn(text), ...files.filter(Boolean).map((f) => el("small", { class: "data-path" }, f))];

// One row for the Claude Code and Codex hooks, which install and remove together.
function terminalHooksRow(hooks, manage) {
  const { claude, codex } = hooks;
  const label = "Claude Code & Codex";
  const unreadable = [(!claude || claude.error) && ["Claude Code", claude?.file], (!codex || codex.error) && ["Codex", codex?.file]].filter(Boolean);
  const missing = [!claude?.installed && "Claude Code", !codex?.installed && "Codex"].filter(Boolean);
  if (!claude && !codex) return field(label, warn("Couldn't check the hooks. Reopen Settings to try again."), null);
  if (unreadable.length) {
    // Installing has to read both files, so there's nothing to press until they're fixed.
    return field(label, unreadableHint(`Can't read ${unreadable.map(([n]) => n).join(" or ")}'s hook settings. Fix or remove ${unreadable.length > 1 ? "these files" : "this file"}:`, unreadable.map(([, f]) => f)), null);
  }
  const status = missing.length === 0 ? "Installed" : missing.length === 2 ? "Not installed" : `${missing[0] === "Codex" ? "Claude Code" : "Codex"} only`;
  if (!manage) return field(label, null, el("small", { class: "muted-note" }, status));
  let hint;
  if (hookActions.terminal.error) hint = warn(hookActions.terminal.error, { role: "alert" });
  else if (missing.length === 2) hint = warn("Not installed. Terminal sessions won't show up.");
  else if (missing.length) hint = warn(`${missing[0]} hook missing. Install adds it.`);
  else hint = `Installed${claude.agentPet || codex.agentPet ? " · AgentPet too" : ""}. Codex may ask you to approve them once.`;
  return field(label, hint, hookControl(missing.length === 0, hookActions.terminal, undefined, { name: "Claude Code and Codex" }));
}

function optionalHookRow({ id, name, hint: description }, hook, manage) {
  if (!hook) return field(name, warn("Couldn't check the hooks. Reopen Settings to try again."), null);
  if (hook.error) return field(name, unreadableHint(`Can't read ${name}'s hook settings. Check this file.`, [hook.file]), null);
  if (hook.conflict) return field(name, unreadableHint("Another hook or local edit uses this name. Review the file before installing.", [hook.file]), null);
  const status = hook.disabled ? `Turned off in ${name}` : hook.installed ? "Installed" : hook.partial ? "Incomplete" : "Not installed";
  if (!manage) return field(name, null, el("small", { class: "muted-note" }, status));
  const action = hookActions[id];
  let hint = hook.installed ? "Installed" : description ?? `Optional. Adds ${name} conversation cards.`;
  if (hook.partial) hint = warn("Some hooks are missing. Install to repair them.");
  if (hook.disabled) hint = warn(`Turned off in ${name}. Turn it on there.`);
  if (action.error) hint = warn(action.error, { role: "alert" });
  return field(name, hint, hookControl(hook.installed, action, hookOptions(id), { name, primary: false }));
}

const section = (title, rows) => {
  rows = rows.flat().filter(Boolean);
  return rows.length ? [el("div", { class: "settings-title" }, title), el("div", { class: "settings-group" }, rows)] : [];
};

function renderSettings() {
  const root = $("tab-settings");
  if (recording || root.querySelector("select:open")) return;
  if (root.contains(document.activeElement) && document.activeElement.tagName === "INPUT" && document.activeElement.type !== "checkbox") return;
  const focusKey = root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  // The toggle event that records advancedOpen fires after a click, so read the live state too.
  advancedOpen = root.querySelector("details.advanced")?.open ?? advancedOpen;
  const scroller = root.closest("main");
  const scrollTop = scroller?.scrollTop;
  const petShortcut = (state.shortcuts ?? []).find((x) => x.id === "togglePet");
  const s = state.settings;
  const set = (patch) => api.setSettings(patch);
  const hooks = state.health.hooks ?? {};
  const profile = state.profile ?? {};
  const manageHooks = Boolean(profile.manageHooks);

  const pet = [
    field("Show pet", petShortcut?.enabled && petShortcut.state === "active" ? `${petShortcut.display} toggles it` : null, toggle("Show pet", s.petVisible, (v) => set({ petVisible: v }))),
    field("Size", null, seg("Size", s.petSize, [["small", "S", { "aria-label": "Small" }], ["medium", "M", { "aria-label": "Medium" }], ["large", "L", { "aria-label": "Large" }]], (v) => set({ petSize: v }))),
    field(
      "Motion",
      null,
      seg("Motion", s.animation, [["still", "Still", { title: "No movement" }], ["calm", "Calm", { title: "Mostly still; breathes every few seconds" }], ["lively", "Lively", { title: "Idles continuously" }]], (v) => set({ animation: v })),
    ),
    field(
      "Thread cards",
      null,
      seg("Thread cards", s.tray, [["always", "Always", { title: "Above the pet; hover to see more" }], ["hover", "Hover", { title: "Only while you hover the pet" }], ["off", "Off", { title: "Hidden; the pet shows a status dot" }]], (v) => set({ tray: v })),
    ),
    // Only the Always mode limits how many cards show before hovering.
    s.tray === "always" ? field("Cards shown", "Before you hover", numberField("Cards shown", s.trayMax, { min: 1, max: 6, step: 1, onchange: (v) => set({ trayMax: v }) })) : null,
    field(
      "Sounds",
      { "needs-you": "When an agent needs you", all: "Also catches and evolutions" }[s.sounds] ?? null,
      seg("Sounds", s.sounds ?? "off", [["off", "Off"], ["needs-you", "Needs you", { title: "Its cry when an agent needs your input" }], ["all", "All", { title: "Also catches and evolutions" }]], (v) => {
        set({ sounds: v });
        if (v !== "off") previewCry();
      }),
    ),
    s.sounds && s.sounds !== "off" ? field("Volume", null, volumeSlider(s.soundVolume ?? 0.6, (v) => {
      set({ soundVolume: v });
      previewCry(v);
    })) : null,
  ];

  const statuses = Onboarding.agentStatuses(state);
  const sourceHint = (key) => {
    if (!manageHooks || !s.sources[key] || hooks.error) return null;
    const h = hooks[key];
    if (!h || h.error) return warn("Can't read its hook settings. See Hooks.");
    if (h.installed || Onboarding.optionalAgents.some(a => a.id === key)) {
      const provider = statuses.find((a) => a.id === key);
      // Usage can earn XP without hooks, as the setup guide shows.
      const counting = ["Counting tokens", "Estimated XP"].includes(provider?.label);
      if (!h.installed && !h.conflict && !h.disabled && !h.partial && !counting) return null;
      return `${provider.label} · ${provider.hint}`;
    }
    const other = hooks[key === "claude" ? "codex" : "claude"];
    return !h.installed && other?.installed ? warn("Hook not installed. See Hooks.") : null;
  };
  const agents = [
    field("T3 Code", s.sources.t3 && !state.health.t3 ? warn("Not found. Open T3 Code to see its threads.") : null, toggle("T3 Code", s.sources.t3, (v) => set({ sources: { t3: v } }))),
    IS_MAC && s.sources.t3 && field(
      "T3 browser",
      el("small", { id: "t3-browser-hint" }, "When this browser is in front, any tab can clear a T3 Ready card."),
      el(
        "select",
        { "aria-label": "T3 browser", "aria-describedby": "t3-browser-hint", "data-key": "T3 browser", onchange: (e) => set({ t3Browser: e.target.value }) },
        el("option", { value: "off" }, "Off"),
        state.t3Browsers.map((name) => el("option", { value: name, selected: name === s.t3Browser }, name)),
      ),
    ),
    field("Claude Code (terminal)", sourceHint("claude"), toggle("Claude Code (terminal)", s.sources.claude, (v) => set({ sources: { claude: v } }))),
    field("Codex (terminal & app)", sourceHint("codex"), toggle("Codex (terminal & app)", s.sources.codex, (v) => set({ sources: { codex: v } }))),
    ...Onboarding.optionalAgents.map(({ id, name }) => field(name, sourceHint(id), toggle(name, s.sources[id], (v) => set({ sources: { [id]: v } })))),
    field("Subagent threads", "Parent cards already count them", toggle("Subagent threads", s.showSubagents, (v) => set({ showSubagents: v }))),
    field(
      "Notifications",
      s.notifications === "all" ? "Includes encounters and evolutions" : null,
      seg("Notifications", s.notifications, [["off", "Off"], ["needs-you", "Needs you", { title: "When an agent needs your input" }], ["all", "All", { title: "Also encounters and evolutions" }]], (v) => set({ notifications: v })),
    ),
    field("Setup guide", "Check your agent connections", el("button", { type: "button", class: "btn", "data-key": "guide:open", onclick: openGuide }, "Open")),
  ];

  const hookRows = hooks.error
    ? [field("Agent hooks", warn("Couldn't check the hooks. Reopen Settings to try again."), null)]
    : [terminalHooksRow(hooks, manageHooks), ...Onboarding.optionalAgents.map(agent => optionalHookRow(agent, hooks[agent.id], manageHooks))];
  if (!manageHooks) hookRows.push(el("div", { class: "settings-note" }, "Only the installed app changes agent hooks."));

  const quickChat = [el("div", { class: "subgroup", id: "t3-connection" }, t3ConnectionRows()), state.appshots ? el("div", { class: "subgroup", id: "appshots" }, appshotsRows()) : null];

  const shortcutRows = [
    (state.shortcuts ?? []).map(shortcutRow),
    state.dev ? el("div", { class: "settings-note" }, "Development build: shortcuts start off. Avoid the installed app's combos, or both respond.") : null,
  ];

  const appRows = [
    updateRow(),
    profile.manageLoginItem ? field("Open at login", null, toggle("Open at login", s.launchAtLogin, (v) => set({ launchAtLogin: v }))) : null,
    manageHooks && api.platform !== "linux" ? field("Wake with agents", "A new Claude Code or Codex prompt opens the app", toggle("Wake with agents", s.wakeWithAgents !== false, (v) => set({ wakeWithAgents: v }))) : null,
  ];

  const advancedRows = [
    field("Encounter every", "T3 Code's count, cache reads included", numberField("Encounter every", s.encounterEvery, { min: 1, max: 1e9, step: 10, scale: 1e6, unit: "M tokens", className: "num-encounter", onchange: (v) => set({ encounterEvery: v }) })),
    field("Tokens per XP", "Higher means slower leveling", numberField("Tokens per XP", s.tokensPerXp, { min: 100, max: 1e12, step: 1000, className: "num-xp", onchange: (v) => set({ tokensPerXp: v }) })),
    field("When dragged", null, seg("When dragged", s.dragStyle ?? "walk", [["held", "Held", { title: "Holds still and swings a little" }], ["walk", "Walk", { title: "Walks the way you carry it" }]], (v) => set({ dragStyle: v }))),
    field("Keep finished agents", "Unless you open or dismiss them", numberField("Keep finished agents", s.readyRetentionMin, { min: 5, max: 1440, step: 5, unit: "min", onchange: (v) => set({ readyRetentionMin: v }) })),
    IS_MAC ? field("Show over full-screen apps", null, toggle("Show over full-screen apps", s.showOverFullScreen !== false, (v) => set({ showOverFullScreen: v }))) : null,
    IS_MAC ? field("Menu bar counts", "Working and waiting agents beside the icon", toggle("Menu bar counts", s.menuBarCounts !== false, (v) => set({ menuBarCounts: v }))) : null,
    state.update?.enabled ? field("Beta updates", "Also offer prereleases", toggle("Beta updates", s.betaUpdates === true, (v) => set({ betaUpdates: v }))) : null,
    state.update?.enabled ? field("Update when quitting", "Installs a downloaded update on Quit", toggle("Update when quitting", s.installUpdatesOnQuit !== false, (v) => set({ installUpdatesOnQuit: v }))) : null,
    !manageHooks ? field(profile.dev ? "Development data" : "Custom data", [el("small", {}, "Separate from the installed app"), el("small", { class: "data-path" }, profile.dataDir)], null) : null,
    state.debug
      ? field("Add tokens", null, el("div", { class: "debug-tokens" }, [1e6, 1e7, 1e8, 1e9].map((n) => el("button", { class: "btn", "data-key": `debug:${n}`, onclick: () => api.debugAddTokens(n) }, `+${fmtTokens(n)}`))))
      : null,
  ].filter(Boolean);
  const advanced = el("details", { class: "advanced", open: advancedOpen }, el("summary", { "data-key": "advanced" }, "Advanced"), el("div", { class: "settings-group" }, advancedRows));
  advanced.addEventListener("toggle", () => (advancedOpen = advanced.open));

  root.replaceChildren(
    ...section("Pet", pet),
    ...section("Agents", agents),
    ...section("Hooks", hookRows),
    ...section("Quick Chat", quickChat),
    ...section("Shortcuts", shortcutRows),
    ...section("App", appRows),
    advanced,
  );
  if (scroller && scrollTop != null) scroller.scrollTop = scrollTop;
  if (focusKey) {
    // Controls that disappear after succeeding hand focus to their nearest parent control.
    const fallbacks = {
      "perm:screenRecording": ["Appshots"],
      "perm:inputMonitoring": ["Command+Command", "Appshots"],
      "appshots:reveal": ["Appshots"],
    }[focusKey] ?? [focusKey.replace(/:reset$/, ":key")];
    const target = [focusKey, ...fallbacks].map((k) => root.querySelector(`[data-key="${CSS.escape(k)}"]`)).find(Boolean);
    target?.focus({ preventScroll: true });
  }
}

// ---------- setup guide ----------
// A fresh profile opens on Welcome → Starter → Agents. "Skip intro" goes straight to
// the starter picker (the app needs a starter), and every step after it can be skipped.
// Profiles that already have a Pokémon only see it from Settings → Agents → Setup guide.

const GUIDE_STEPS = { full: ["welcome", "starter", "agents"], again: ["agents"], picker: ["starter"] };
let guide = null; // { step, flow: "full" | "again" | "picker" }
let guideKey = null;
let guideShownStep = null;
let guideChose = false; // the starter was picked in the guide, so it carries on afterwards
let guideStarterError = null;
const guideHooks = { busy: null, error: null };

function guideTo(step, flow = guide?.flow ?? "full") {
  guide = { step, flow };
  render();
}

function openGuide() {
  guideTo("agents", "again");
}

function closeGuide() {
  const fromSettings = guide?.flow === "again";
  guide = null;
  render();
  if (fromSettings) $("tab-settings").querySelector('[data-key="guide:open"]')?.focus({ preventScroll: true });
}

async function guideChooseStarter(id) {
  guideChose = guide?.flow === "full";
  guideStarterError = null;
  try {
    await api.chooseStarter(id);
  } catch {
    guideChose = false;
    guideStarterError = "Couldn’t choose that starter. Try again.";
    render();
  }
}

async function guideInstall(id = "terminal") {
  if (guideHooks.busy) return;
  guideHooks.busy = id;
  guideHooks.error = null;
  render();
  try {
    await api.installHooks(id === "terminal" ? undefined : hookOptions(id));
  } catch (err) {
    guideHooks.error = `Install failed. ${err.message}`;
  } finally {
    guideHooks.busy = null;
    render();
  }
}

const guideButton = (label, key, onclick, { primary = false, busy = false, attrs = {} } = {}) =>
  el("button", { type: "button", class: primary ? "btn primary" : "btn", "data-key": key, "aria-disabled": busy ? "true" : null, onclick: () => !busy && onclick(), ...attrs }, label);

function guideTop(steps) {
  const n = steps.indexOf(guide.step) + 1;
  const skip =
    guide.step === "welcome"
      ? guideButton("Skip intro", "guide:skip", () => guideTo("starter", "picker"), { attrs: { class: "link guide-skip" } })
      : guide.step === "agents"
        ? guideButton(guide.flow === "again" ? "Close" : "Skip", "guide:skip", closeGuide, { attrs: { class: "link guide-skip" } })
        : null;
  return el(
    "div",
    { class: "guide-top" },
    steps.length > 1
      ? el("div", { class: "guide-dots", role: "img", "aria-label": `Step ${n} of ${steps.length}` }, steps.map((_, i) => el("i", { class: i < n - 1 ? "done" : i === n - 1 ? "on" : "" })))
      : el("span"),
    skip,
  );
}

function guideWelcome() {
  const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
  setSprite(img, 25, { animated: state.settings.animation !== "still" });
  const point = (tone, title, text) => el("li", {}, el("i", { class: "guide-dot", style: `--dot:${tone}` }), el("span", {}, el("b", {}, title), " ", text));
  return [
    el("div", { class: "guide-hero" }, img),
    el("h2", { id: "guide-title" }, "Welcome to Agent PokePets"),
    el("p", {}, "A Pokémon lives on your desktop and keeps an eye on your coding agents."),
    el(
      "ul",
      { class: "guide-points" },
      point(STATUS.working.color, "Working.", "See which agents are busy."),
      point(STATUS.waiting.color, "Needs you.", "Know when one is waiting for an answer."),
      point(STATUS.ready.color, "Ready for review.", "Click its card to open the thread."),
      point("var(--accent)", "Levels up.", "Agent tokens earn XP. Finished runs and daily streaks give bonus XP."),
    ),
    el("div", { class: "guide-actions" }, guideButton("Get started", "guide:next", () => guideTo("starter"), { primary: true, attrs: { "data-default": "" } })),
  ];
}

// Sprites come with different amounts of transparent padding, so measure the visible
// bounds (the first frame, for GIFs) and fit them into the same square. A little headroom
// keeps later animation frames, which can reach further out, from being clipped.
function fitStarterSprite(img) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, w, h).data;
  let left = w, right = 0, top = h, bottom = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!pixels[(y * w + x) * 4 + 3]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
  }
  if (right <= left) return;
  const size = Math.max(right - left, bottom - top);
  const scale = (0.9 * Math.max(w, h)) / size;
  const dx = (45 * (w - left - right)) / size;
  const dy = (45 * (h - top - bottom)) / size;
  img.style.transform = `translate(${dx}%, ${dy}%) scale(${scale})`;
}

const evoLevel = (stage) => (stage.method && stage.method !== "level" ? `Lv. ${stage.level} · ${stage.method.replace(/-stone$/, " stone").replace(/ \(.*\)$/, "")}` : `Lv. ${stage.level}`);

function evoArt(id, size) {
  const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
  img.addEventListener("load", () => fitStarterSprite(img));
  setSprite(img, id, { animated: false });
  return el("span", { class: `starter-art evo-art ${size}` }, img);
}

/** The evolution preview under the starter grid, for the starter being hovered or focused. */
function starterEvolution(s) {
  const { stages, branches } = s.line;
  if (branches.length) {
    const levels = [...new Set(branches.map((b) => b.level))].sort((a, b) => a - b);
    return [
      el("div", { class: "evo-head" }, el("b", {}, `${s.name} can evolve ${branches.length} ways`), el("small", {}, "You pick when it’s ready")),
      el("div", { class: "evo-branches" }, branches.map((b) => el("span", { class: "evo-branch", title: `${b.name} · ${evoLevel(b)}` }, evoArt(b.id, "small"), el("small", {}, `Lv. ${b.level}`)))),
      el("small", { class: "evo-note" }, `Ready at Lv. ${levels.join(" or ")}.`),
    ];
  }
  const row = [];
  stages.forEach((st, i) => {
    if (i) row.push(el("span", { class: "evo-arrow", "aria-hidden": "true" }, "→"));
    row.push(el("span", { class: "evo-stage" }, evoArt(st.id, "big"), el("b", {}, st.name), el("small", { class: i ? "" : "start" }, i ? evoLevel(st) : "Your starter")));
  });
  return [
    el("div", { class: "evo-head" }, el("b", {}, stages.length > 1 ? "Evolution line" : `${s.name} doesn’t evolve`), el("small", {}, stages.length > 1 ? "Earn XP to level up" : "")),
    el("div", { class: "evo-line" }, row),
  ];
}

function guideStarter() {
  const evo = el("div", { class: "starter-evo", "aria-live": "polite" });
  let shown = null;
  const preview = (s) => {
    if (shown === s.id) return;
    shown = s.id;
    evo.replaceChildren(...starterEvolution(s));
  };
  if (state.game.starters[0]) preview(state.game.starters[0]);
  return [
    el("h2", { id: "guide-title" }, "Choose your starter"),
    el(
      "p",
      {},
      `Earn 1 XP per ${state.settings.tokensPerXp.toLocaleString()} tokens. Level up to evolve. Meet a wild Pokémon every `,
      fmtTokens(state.settings.encounterEvery),
      " tokens.",
    ),
    guideStarterError ? el("p", { class: "warn", role: "alert" }, guideStarterError) : null,
    el(
      "div",
      { class: "starter-grid" },
      state.game.starters.map((s, i) => {
        const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
        img.addEventListener("load", () => fitStarterSprite(img));
        setSprite(img, s.id, { animated: state.settings.animation !== "still" });
        const b = el("button", { type: "button", class: "mon", "data-key": `starter:${s.id}`, "data-default": i === 0 ? "" : null, onclick: () => guideChooseStarter(s.id), title: s.name }, el("span", { class: "starter-art" }, img), el("span", { class: "n" }, s.name));
        b.addEventListener("mouseenter", () => preview(s));
        b.addEventListener("focus", () => preview(s));
        return b;
      }),
    ),
    guide.flow === "full" ? el("div", { class: "guide-actions start" }, guideButton("Back", "guide:back", () => guideTo("welcome"))) : null,
    el("div", { class: "starter-foot" }, evo),
  ];
}

function guideAgents() {
  const statuses = Onboarding.agentStatuses(state);
  const offer = Onboarding.setupOffer(state);
  const rows = statuses.map((a) =>
    el(
      "li",
      { class: "guide-agent", dataset: { tone: a.tone, agent: a.id } },
      el("div", { class: "guide-agent-name" }, el("b", {}, a.name), el("small", {}, a.how)),
      el("span", { class: "guide-status" }, a.label),
      el("small", { class: "guide-agent-hint" }, a.hint),
    ),
  );
  const install = [];
  if (offer.terminal) {
    install.push(
      el("p", {}, "Install hooks so Claude Code and Codex report their terminal sessions. Their settings files are backed up first, and Settings → Hooks removes them."),
      guideButton(guideHooks.busy === "terminal" ? "Installing…" : "Install hooks", "guide:install", () => guideInstall(), { primary: true, busy: Boolean(guideHooks.busy), attrs: { "data-default": "" } }),
    );
  }
  for (const { id, name } of offer.optional) {
    install.push(guideButton(guideHooks.busy === id ? "Adding…" : `Add ${name} hooks`, `guide:install-${id}`, () => guideInstall(id), { busy: Boolean(guideHooks.busy) }));
  }
  if (guideHooks.error) install.push(el("p", { class: "warn", role: "alert" }, guideHooks.error));
  return [
    el("h2", { id: "guide-title" }, "Connect your agents"),
    el("p", {}, "Start a task to see its card. You can check these connections again in Settings → Agents."),
    el("ul", { class: "guide-agents", "aria-label": "Supported agents" }, rows),
    install.length ? el("div", { class: "guide-offer" }, install) : null,
    offer.blocked ? el("p", { class: "guide-note" }, "This is a development or test copy, so it never changes agent hooks. The installed app can add them.") : null,
    el("div", { class: "guide-actions" }, guideButton("Done", "guide:done", closeGuide, { primary: !offer.terminal, attrs: offer.terminal ? {} : { "data-default": "" } })),
  ];
}

function renderGuide() {
  const overlay = $("starter");
  const g = state.game;
  if (g.needsStarter) {
    if (!guide || !["welcome", "starter"].includes(guide.step)) guide = { step: "welcome", flow: "full" };
  } else if (guide && ["welcome", "starter"].includes(guide.step)) {
    // A starter was chosen. Carry on only if it was picked in the guide; tests and the old
    // starter flow choose one directly and land on the tabs, as before.
    guide = guideChose ? { step: "agents", flow: "full" } : null;
    guideChose = false;
  }
  document.body.classList.toggle("starter-mode", g.needsStarter);
  document.body.classList.toggle("guide-mode", Boolean(guide) && !g.needsStarter);
  overlay.classList.toggle("hidden", !guide);
  if (!guide) {
    guideKey = guideShownStep = null;
    return;
  }

  const data = {
    welcome: () => [state.settings.animation],
    starter: () => [g.starters, state.settings.tokensPerXp, state.settings.encounterEvery, guideStarterError],
    agents: () => [Onboarding.agentStatuses(state), Onboarding.setupOffer(state), guideHooks],
  }[guide.step]();
  const key = JSON.stringify([guide, data]);
  if (key === guideKey) return;
  guideKey = key;

  const focusKey = overlay.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const stepChanged = guideShownStep !== `${guide.flow}:${guide.step}`;
  guideShownStep = `${guide.flow}:${guide.step}`;
  const body = { welcome: guideWelcome, starter: guideStarter, agents: guideAgents }[guide.step]();
  overlay.dataset.step = guide.step;
  overlay.replaceChildren(el("div", { class: "guide" }, guideTop(GUIDE_STEPS[guide.flow]), el("div", { class: "guide-body" }, body.filter(Boolean))));
  if (stepChanged) overlay.scrollTop = 0;
  const target = (!stepChanged && focusKey && overlay.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)) || (stepChanged || focusKey ? overlay.querySelector("[data-default]") : null);
  target?.focus({ preventScroll: !stepChanged });
}

// ---------- footer, tabs ----------

// Today's glance: streak, finished runs and tokens. The per-agent split is in the tooltip and
// the Trainer card, which a click opens.
function renderFooter() {
  const today = state.usage.today;
  const total = Object.values(today).reduce((a, b) => a + b, 0);
  const parts = Object.entries(today)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => `${agentInfo(p).label} ${fmtTokens(n)}`);
  const b = state.game.bonus;
  const glance = [
    b.streak >= 2 ? `🔥 ${b.streak}` : null,
    b.runsToday ? `${b.runsToday}/${b.runsPerDay} runs` : null,
    `Today ${fmtTokens(total)} tokens`,
  ].filter(Boolean);
  const runPercent = Math.round(b.runsToday * b.runPercent * 10) / 10;
  const tip = [
    b.streakToday ? `Streak day ${b.streak}: +${b.streakPercent}% of a level` : b.streak ? `Finish a run today to keep your ${b.streak}-day streak (+${b.nextStreakPercent}%)` : "Finish a run to start a streak",
    `${b.runsToday} finished ${b.runsToday === 1 ? "run" : "runs"} today${runPercent ? `: +${runPercent}% of a level` : ""} (bonus for up to ${b.runsPerDay})`,
    parts.length ? parts.join(" · ") : null,
    "Click for your Trainer card",
  ].filter(Boolean).join("\n");
  const t3 = state.health.t3 ? "Reading T3 Code's thread list" : "Not reading T3 Code's thread list";
  // Built once and updated in place, so a focused Trainer card button keeps focus across state pushes.
  const footer = $("footer");
  if (!footer.querySelector(".footer-today")) {
    footer.replaceChildren(
      el("button", { type: "button", class: "footer-today", onclick: () => Sheets.show("trainer") }),
      el("span", { class: "t3-status", role: "img" }, el("span", { class: "dot" }), "T3"),
    );
  }
  const [button, status] = footer.children;
  button.textContent = glance.join(" · ");
  button.title = tip;
  button.setAttribute("aria-label", `${glance.join(", ")}. Open Trainer card`);
  status.classList.toggle("on", Boolean(state.health.t3));
  status.title = t3;
  status.setAttribute("aria-label", t3);
}

function setTab(next) {
  stopRecording();
  const enteringParty = next === "party" && tab !== next;
  tab = next;
  for (const b of document.querySelectorAll("#tabs button")) {
    b.classList.toggle("active", b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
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
  renderGuide();
  Sheets.render(state);
}

document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || recording) return;
  if (Sheets.close()) return;
  // Past the starter pick, Escape skips the rest of the guide.
  if (guide && state && !state.game.needsStarter) return void closeGuide();
  api.hidePanel();
});
$("avatar").addEventListener("click", () => state && !state.game.needsStarter && !guide && Sheets.show("trainer"));
const cancelRecording = () => {
  if (!recording) return;
  stopRecording();
  render();
};
window.addEventListener("blur", cancelRecording);
window.addEventListener("pagehide", cancelRecording);
document.addEventListener("visibilitychange", () => document.hidden && cancelRecording());
api.onPanelTab((t) => {
  Sheets.close();
  if (guide && state && !state.game.needsStarter) guide = null; // asked for a tab: show it
  setTab(t);
});
// A sheet is a detour: the panel opens on the tabs again next time.
document.addEventListener("visibilitychange", () => document.hidden && Sheets.close());
api.onGameEvent((e) => {
});
api.state().then((s) => render(s));
api.onState((s) => render(s));
setInterval(() => state && renderAgents(), 30_000); // keep "5m ago" fresh
