"use strict";
// Pokémon progression, driven only by tokens. Pure functions over a plain state object so it
// can be unit-tested and persisted as JSON.
//
// - XP: the equipped pet earns 1 XP per `tokensPerXp` tokens. Level = floor(cbrt(XP)) (the games'
//   "medium fast" curve), so Lv 16 ≈ 102M tokens and Lv 36 ≈ 1.17B at the default 25k/XP.
// - Encounters: one every `encounterEvery` lifetime tokens, from all generations (Pokémon with
//   PMD sprites only). Regular and shiny encounters each use their own unique pool first.
// - Evolutions: level-based ones happen at their game level. Stone/trade/friendship evolutions
//   use a fixed level (see scripts/build-pokedex.mjs). Branches (Eevee…) wait for your pick.

// Every generation's starters, plus Pikachu and Eevee.
const STARTERS = [1, 4, 7, 152, 155, 158, 252, 255, 258, 387, 390, 393, 495, 498, 501, 650, 653, 656, 722, 725, 728, 810, 813, 816, 906, 909, 912, 25, 133];
const MAX_LEVEL = 100;
const SHINY_ODDS = 1 / 20;

const levelForXp = (xp) => Math.max(1, Math.min(MAX_LEVEL, Math.floor(Math.cbrt(Math.max(0, xp)) + 1e-9)));
const xpForLevel = (level) => Math.pow(Math.max(1, Math.min(MAX_LEVEL, level)), 3);

function initialState() {
  return {
    version: 1,
    pets: [],
    equippedUid: null,
    lifetimeTokens: 0,
    nextEncounterAt: null,
    pendingEncounters: [],
    dex: { caught: [] },
    log: [],
  };
}

function makeUid(rng) {
  return `p${Date.now().toString(36)}${Math.floor(rng() * 1e9).toString(36)}`;
}

function byId(pokedex, id) {
  return pokedex[id - 1]?.id === id ? pokedex[id - 1] : pokedex.find((p) => p.id === id);
}

function recordCatch(state, speciesId) {
  if (!state.dex.caught.includes(speciesId)) state.dex.caught.push(speciesId);
}

function newPet(state, speciesId, level, { rng, origin, shiny = false }) {
  const pet = {
    uid: makeUid(rng),
    speciesId,
    nickname: null,
    xp: xpForLevel(level),
    shiny,
    favorite: false,
    everstone: false,
    caughtAsId: speciesId, // evolution stars count from the form it joined as
    origin,
    caughtAt: Date.now(),
  };
  state.pets.push(pet);
  recordCatch(state, speciesId);
  return pet;
}

function chooseStarter(state, speciesId, { rng = Math.random, settings }) {
  if (state.pets.length > 0) throw new Error("Starter already chosen");
  if (!STARTERS.includes(speciesId)) throw new Error("Not a starter");
  const pet = newPet(state, speciesId, 5, { rng, origin: "starter" });
  state.equippedUid = pet.uid;
  state.nextEncounterAt = state.lifetimeTokens + settings.encounterEvery;
  return pet;
}

function equipped(state) {
  return state.pets.find((p) => p.uid === state.equippedUid) ?? null;
}

/**
 * What a species evolves into, for previews: the straight line of stages from it (each with the
 * level and method that reaches it), and the options where the line splits, such as Eevee's.
 */
function evolutionLine(speciesId, pokedex) {
  const stages = [];
  let species = byId(pokedex, speciesId);
  let via = null;
  for (let guard = 0; species && guard < 5; guard++) {
    stages.push({ id: species.id, name: species.name, level: via?.level ?? null, method: via?.method ?? null });
    if (species.evolvesTo.length !== 1) break;
    via = species.evolvesTo[0];
    species = byId(pokedex, via.id);
  }
  const last = byId(pokedex, stages.at(-1)?.id);
  const branches = last && last.evolvesTo.length > 1
    ? last.evolvesTo.map((e) => ({ id: e.id, name: byId(pokedex, e.id)?.name ?? `#${e.id}`, level: e.level, method: e.method }))
    : [];
  return { stages, branches };
}

function evolutionTargets(pet, pokedex, state) {
  const targets = byId(pokedex, pet.speciesId)?.evolvesTo ?? [];
  if (!state || targets.length < 2) return targets;
  const collection = collectedVariants(state, pokedex)[Number(Boolean(pet.shiny))];
  const newBranches = targets.filter(({ id }) => canCatchVariant(byId(pokedex, id), collection, pokedex));
  return newBranches.length ? newBranches : targets;
}

/** Evolution targets this pet can take right now. */
function evolutionOptions(pet, pokedex, state) {
  const level = levelForXp(pet.xp);
  return evolutionTargets(pet, pokedex, state).filter((e) => e.level <= level);
}

/** How far a pet is from its next evolution (the earliest, if it branches). Null if it has none. */
function evolutionProgress(pet, pokedex, state) {
  const targets = evolutionTargets(pet, pokedex, state);
  if (!targets.length) return null;
  const level = Math.min(...targets.map((e) => e.level));
  const need = xpForLevel(level);
  return { level, xpLeft: Math.max(0, need - pet.xp), progress: Math.min(1, pet.xp / need) };
}

function applyEvolution(state, pet, targetId, pokedex, events) {
  const fromId = pet.speciesId;
  const isNew = !state.dex.caught.includes(targetId);
  pet.speciesId = targetId;
  pet.evolvedAt = Date.now();
  delete pet.awaitingChoice;
  delete pet.formId; // show off the new evolution; earlier forms stay selectable
  recordCatch(state, targetId);
  state.log.push({ type: "evolved", uid: pet.uid, fromId, toId: targetId, at: pet.evolvedAt });
  if (state.log.length > 200) state.log.splice(0, state.log.length - 200);
  events.push({ type: "evolved", uid: pet.uid, fromId, toId: targetId, fromName: byId(pokedex, fromId)?.name, toName: byId(pokedex, targetId)?.name, isNew });
}

/** Auto-evolves single-path species; flags branching ones for a choice. Loops for multi-stage jumps. */
function checkEvolution(state, pet, pokedex, events) {
  for (let guard = 0; guard < 4; guard++) {
    if (pet.everstone) return;
    const species = byId(pokedex, pet.speciesId);
    const options = evolutionOptions(pet, pokedex, state);
    if (options.length === 0) return;
    if (species.evolvesTo.length === 1) {
      applyEvolution(state, pet, options[0].id, pokedex, events);
      continue;
    }
    if (!pet.awaitingChoice) {
      pet.awaitingChoice = true;
      events.push({ type: "evolution-choice", uid: pet.uid, speciesId: pet.speciesId, options: options.map((o) => o.id) });
    }
    return;
  }
}

// ---------- Trainer stars ----------
// Stars reward collecting and evolving: every Pokémon is worth 1, its first evolution 1 more
// and its second evolution 2 more (so a Charizard raised from Charmander is worth 4).
const CATCH_STARS = 1;
const EVO_STARS = [0, 1, 2]; // stars for reaching evolution stage 0 (base), 1, 2
const PERKS = [
  { stars: 50, id: "legendary", label: "Legendaries, Mythicals, Ultra Beasts" },
  { stars: 100, id: "shiny", label: "Shinies: 1 in 16 instead of 1 in 20" },
  { stars: 200, id: "choice2", label: "Choose 1 of 2 wild Pokémon" },
];

const stageOf = (speciesId, pokedex) => formsOf(speciesId, pokedex).length - 1;
const starsToStage = (stage) => EVO_STARS.slice(0, stage + 1).reduce((n, s) => n + s, 0);
const furthestStage = (speciesId, pokedex, guard = 0) => {
  const next = byId(pokedex, speciesId)?.evolvesTo ?? [];
  if (!next.length || guard > 4) return stageOf(speciesId, pokedex);
  return Math.max(...next.map((e) => furthestStage(e.id, pokedex, guard + 1)));
};

/**
 * The form a pet joined as. Saves from before `caughtAsId` assume the form wild encounters and
 * starters come in: the base of its line, or the stage after a baby (Pikachu, not Pichu).
 */
function caughtAs(pet, pokedex) {
  const chain = formsOf(pet.speciesId, pokedex);
  if (pet.caughtAsId != null && chain.includes(pet.caughtAsId)) return pet.caughtAsId;
  return chain.length > 1 && byId(pokedex, chain[0])?.baby ? chain[1] : chain[0];
}

/** Stars one Pokémon has earned. Evolution only goes forward, so stars are never lost. */
function petStars(pet, pokedex) {
  const from = stageOf(caughtAs(pet, pokedex), pokedex);
  return CATCH_STARS + starsToStage(stageOf(pet.speciesId, pokedex)) - starsToStage(from);
}

/** The most stars this Pokémon can reach by evolving fully. */
function petMaxStars(pet, pokedex) {
  const from = stageOf(caughtAs(pet, pokedex), pokedex);
  return CATCH_STARS + starsToStage(furthestStage(pet.speciesId, pokedex)) - starsToStage(from);
}

/** Stars its next evolution would add (0 when fully evolved). */
function nextEvolutionStars(pet, pokedex) {
  if (!(byId(pokedex, pet.speciesId)?.evolvesTo.length)) return 0;
  return EVO_STARS[stageOf(pet.speciesId, pokedex) + 1] ?? 0;
}

function totalStars(state, pokedex) {
  return state.pets.reduce((n, p) => n + petStars(p, pokedex), 0);
}

function perksFor(stars) {
  const has = (id) => stars >= PERKS.find((p) => p.id === id).stars;
  return {
    choices: has("choice2") ? 2 : 1,
    legendaryWeight: has("legendary") ? 0.35 : 0, // locked until the perk
    shinyOdds: has("shiny") ? 1 / 16 : SHINY_ODDS,
    next: PERKS.find((p) => stars < p.stars) ?? null,
  };
}

function starsEvent(before, after) {
  const unlocked = PERKS.filter((p) => before < p.stars && after >= p.stars);
  return { type: "stars", from: before, to: after, unlocked: unlocked.map((p) => p.label) };
}

function encounterRarity(species) {
  if (species?.ultraBeast) return "ultra-beast";
  if (species?.legendary) return "legendary";
  if (species?.mythical) return "mythical";
  return null;
}

/** Whether a saved encounter has a shiny or a legendary-class Pokémon, for the waiting tile's sparkles. */
function isRareEncounter(encounter, pokedex) {
  return (encounter?.options ?? []).some((o) => Boolean(o.shiny || encounterRarity(byId(pokedex, o.speciesId))));
}

function encounterPool(pokedex, state, perks = perksFor(0)) {
  const caught = new Set(state.dex.caught);
  return pokedex
    .filter((p) => p.pmd !== false) // the desktop pet needs PMD sprites
    .filter((p) => !p.evolvesFrom || byId(pokedex, p.evolvesFrom)?.baby)
    .map((p) => {
      let weight = encounterRarity(p) ? perks.legendaryWeight : 1;
      if (!caught.has(p.id)) weight *= 2; // nudge toward filling the Pokédex
      return { p, weight };
    })
    .filter((x) => x.weight > 0);
}

function collectedVariants(state, pokedex) {
  const collections = [false, true].map(() => ({ owned: new Set(), forms: new Set() }));
  for (const pet of state.pets) {
    const collection = collections[Number(Boolean(pet.shiny))];
    collection.owned.add(pet.speciesId);
    for (const id of formsOf(pet.speciesId, pokedex)) collection.forms.add(id);
  }
  return collections;
}

function canCatchVariant(species, collection, pokedex) {
  if (!species) return false;
  if (!collection.forms.has(species.id)) return true;
  // An existing pet can reach its remaining evolutions. Another catch is useful
  // once it evolves if the line still has a branch that needs its own pet.
  return !collection.owned.has(species.id) && species.evolvesTo.some(({ id }) =>
    canCatchVariant(byId(pokedex, id), collection, pokedex));
}

function encounterPools(state, pokedex, perks) {
  const pool = encounterPool(pokedex, state, perks);
  return collectedVariants(state, pokedex).map((collection) => {
    const unique = pool.filter(({ p }) => canCatchVariant(p, collection, pokedex));
    return { collection, repeats: unique.length === 0, entries: unique.length ? unique : pool };
  });
}

function rollFromPool(entries, rng, exclude) {
  const pool = entries.filter(({ p }) => !exclude.has(p.id));
  if (!pool.length) return null;
  const total = pool.reduce((s, x) => s + x.weight, 0);
  let r = rng() * total;
  let species = pool[pool.length - 1].p;
  for (const x of pool) {
    r -= x.weight;
    if (r <= 0) {
      species = x.p;
      break;
    }
  }
  const rare = encounterRarity(species);
  let level = rare ? 40 + Math.floor(rng() * 11) : 5 + Math.floor(rng() * 11);
  const firstEvo = Math.min(...species.evolvesTo.map((e) => e.level), Infinity);
  if (level >= firstEvo) level = Math.max(2, firstEvo - 1);
  return { species, level };
}

function rollEncounter(state, pokedex, rng, perks = perksFor(0), exclude = new Set()) {
  const shiny = rng() < perks.shinyOdds;
  const rolled = rollFromPool(encounterPools(state, pokedex, perks)[Number(shiny)].entries, rng, exclude);
  return rolled && { ...rolled, shiny, odds: Math.round(1 / perks.shinyOdds) };
}

function addEncounterChoice(options, pools, rng, shiny, odds) {
  const { entries } = pools[Number(shiny)];
  // Prefer different species, but keep the last available shiny (or regular)
  // even if the other choice is the same species in the opposite variant.
  const seen = new Set(options
    .filter((o) => entries.length > 1 || Boolean(o.shiny) === shiny)
    .map((o) => o.speciesId));
  const rolled = rollFromPool(entries, rng, seen);
  if (!rolled) return;
  const { species, level } = rolled;
  options.push({ speciesId: species.id, name: species.name, level, shiny, ...(shiny ? { odds } : {}) });
}

/**
 * Credits tokens and returns UI events for progression and newly saved encounters.
 * @param {{ tokensPerXp: number, encounterEvery: number }} settings
 */
function addTokens(state, tokens, { pokedex, settings, rng = Math.random }) {
  const events = [];
  if (!(tokens > 0)) return events;
  state.lifetimeTokens += tokens;

  const pet = equipped(state);
  const starsBefore = totalStars(state, pokedex);
  if (pet) {
    const before = levelForXp(pet.xp);
    pet.xp = Math.min(xpForLevel(MAX_LEVEL), pet.xp + tokens / settings.tokensPerXp);
    const after = levelForXp(pet.xp);
    if (after > before) events.push({ type: "level-up", uid: pet.uid, from: before, to: after });
    checkEvolution(state, pet, pokedex, events);
  }

  if (state.nextEncounterAt == null) state.nextEncounterAt = state.lifetimeTokens + settings.encounterEvery;
  // Cap a single burst so a misconfigured threshold can't flood the box.
  for (let n = 0; state.lifetimeTokens >= state.nextEncounterAt && n < 20; n++) {
    const milestone = state.nextEncounterAt;
    state.nextEncounterAt += settings.encounterEvery;
    if (!pet) continue;
    const perks = perksFor(totalStars(state, pokedex));
    const pools = encounterPools(state, pokedex, perks);
    const options = [];
    for (let i = 0; i < perks.choices; i++) {
      addEncounterChoice(options, pools, rng, rng() < perks.shinyOdds, Math.round(1 / perks.shinyOdds));
    }
    if (!options.length) continue;
    state.pendingEncounters ??= [];
    const id = `enc${milestone}`;
    state.pendingEncounters.push({ id, milestone, options });
    events.push({ type: "encounter-ready", id, options });
  }
  if (state.log.length > 200) state.log.splice(0, state.log.length - 200);
  const starsAfter = totalStars(state, pokedex);
  if (starsAfter > starsBefore) events.push(starsEvent(starsBefore, starsAfter));
  return events;
}

/**
 * Gives the equipped pet a share of its current level (0.01 = 1% of the XP from this level to the
 * next), for bonuses that should matter as much at Lv 60 as at Lv 10. Tokens and encounters are
 * untouched. Returns the same level-up, evolution and star events as addTokens.
 */
function grantLevelFraction(state, fraction, { pokedex }) {
  const events = [];
  const pet = equipped(state);
  if (!pet || !(fraction > 0)) return events;
  const before = levelForXp(pet.xp);
  if (before >= MAX_LEVEL) return events;
  const starsBefore = totalStars(state, pokedex);
  const span = xpForLevel(before + 1) - xpForLevel(before);
  pet.xp = Math.min(xpForLevel(MAX_LEVEL), pet.xp + fraction * span);
  const after = levelForXp(pet.xp);
  if (after > before) events.push({ type: "level-up", uid: pet.uid, from: before, to: after });
  checkEvolution(state, pet, pokedex, events);
  const starsAfter = totalStars(state, pokedex);
  if (starsAfter > starsBefore) events.push(starsEvent(starsBefore, starsAfter));
  return events;
}

function catchWild(state, o, milestone, rng) {
  const isNew = !state.dex.caught.includes(o.speciesId);
  const wild = newPet(state, o.speciesId, o.level, { rng, origin: "encounter", shiny: o.shiny });
  wild.metAtTokens = milestone;
  state.log.push({ type: "caught", uid: wild.uid, speciesId: o.speciesId, at: Date.now(), milestone });
  return { type: "encounter", uid: wild.uid, speciesId: o.speciesId, name: o.name, level: o.level, shiny: o.shiny, odds: o.odds, isNew };
}

/**
 * Claims one of the saved options for an encounter. The catch's star is announced only when it
 * unlocks a perk; the catch itself already gets a card.
 */
function chooseEncounter(state, id, speciesId, { rng = Math.random, pokedex = require("../../data/pokedex.json"), shiny } = {}) {
  const list = state.pendingEncounters ?? [];
  const i = list.findIndex((e) => e.id === id);
  if (i < 0) throw new Error("That encounter is gone");
  const encounter = list[i];
  const o = encounter.options.find((x) => x.speciesId === speciesId && (shiny == null || Boolean(x.shiny) === shiny));
  if (!o) throw new Error("Not one of the choices");
  const before = totalStars(state, pokedex);
  const perks = perksFor(before);
  const pools = encounterPools(state, pokedex, perks);
  const canClaim = (option) => {
    const species = byId(pokedex, option.speciesId);
    const pool = pools[Number(Boolean(option.shiny))];
    return species && (pool.repeats || canCatchVariant(species, pool.collection, pokedex));
  };
  if (!canClaim(o)) {
    const options = encounter.options.filter(canClaim);
    for (const stale of encounter.options.filter((option) => !canClaim(option))) {
      addEncounterChoice(options, pools, rng, Boolean(stale.shiny), stale.odds ?? 20);
    }
    if (!options.length) throw new Error("No replacement encounter is available");
    encounter.options = options;
    return [{ type: "encounter-ready", id, options }];
  }
  const [{ milestone }] = list.splice(i, 1);
  const caught = catchWild(state, o, milestone, rng);
  const events = [caught];
  const rarity = encounterRarity(byId(pokedex, speciesId));
  if (rarity) caught.rarity = rarity;
  const stars = starsEvent(before, totalStars(state, pokedex));
  if (stars.unlocked.length) events.push(stars);
  return events;
}

/** This species and every earlier stage of its line (base first), e.g. Charmander, Charmeleon, Charizard. */
function formsOf(speciesId, pokedex) {
  const chain = [];
  for (let id = speciesId, guard = 0; id && guard < 5; guard++) {
    chain.unshift(id);
    id = byId(pokedex, id)?.evolvesFrom ?? null;
  }
  return chain;
}

/** Which form the pet appears as. Evolution progress (speciesId) is unchanged. */
function setForm(state, uid, formId, { pokedex }) {
  const pet = state.pets.find((p) => p.uid === uid);
  if (!pet) throw new Error("No such pet");
  if (!formsOf(pet.speciesId, pokedex).includes(formId)) throw new Error("Not one of its forms");
  if (formId === pet.speciesId) delete pet.formId;
  else pet.formId = formId;
  recordCatch(state, formId);
}

function evolve(state, uid, targetId, { pokedex }) {
  const pet = state.pets.find((p) => p.uid === uid);
  if (!pet) throw new Error("No such pet");
  if (!evolutionOptions(pet, pokedex, state).some((o) => o.id === targetId)) throw new Error("Can't evolve into that yet");
  const before = totalStars(state, pokedex);
  const events = [];
  applyEvolution(state, pet, targetId, pokedex, events);
  checkEvolution(state, pet, pokedex, events);
  const after = totalStars(state, pokedex);
  if (after > before) events.push(starsEvent(before, after));
  return events;
}

function equip(state, uid, { pokedex }) {
  const pet = state.pets.find((p) => p.uid === uid);
  if (!pet) throw new Error("No such pet");
  state.equippedUid = uid;
  const events = [];
  checkEvolution(state, pet, pokedex, events);
  return events;
}

function updatePet(state, uid, patch, { pokedex }) {
  const pet = state.pets.find((p) => p.uid === uid);
  if (!pet) throw new Error("No such pet");
  if ("nickname" in patch) {
    const name = String(patch.nickname ?? "").trim().slice(0, 24);
    pet.nickname = name || null;
  }
  if (typeof patch.favorite === "boolean") pet.favorite = patch.favorite;
  const events = [];
  if ("everstone" in patch) {
    pet.everstone = Boolean(patch.everstone);
    if (!pet.everstone) checkEvolution(state, pet, pokedex, events);
  }
  return events;
}

/** Changing the threshold keeps progress toward the next encounter proportional. */
function retargetEncounters(state, oldEvery, newEvery) {
  if (state.nextEncounterAt == null || !(newEvery > 0)) return;
  const remaining = state.nextEncounterAt - state.lifetimeTokens;
  const fraction = Math.min(1, Math.max(0, remaining / oldEvery));
  state.nextEncounterAt = state.lifetimeTokens + Math.ceil(fraction * newEvery);
}

module.exports = {
  SHINY_ODDS,
  STARTERS,
  initialState,
  chooseStarter,
  addTokens,
  grantLevelFraction,
  evolve,
  equip,
  updatePet,
  equipped,
  evolutionOptions,
  evolutionLine,
  evolutionTargets,
  formsOf,
  setForm,
  petStars,
  petMaxStars,
  nextEvolutionStars,
  totalStars,
  perksFor,
  chooseEncounter,
  PERKS,
  levelForXp,
  xpForLevel,
  retargetEncounters,
  rollEncounter,
  isRareEncounter,
  evolutionProgress,
  encounterPool,
};
