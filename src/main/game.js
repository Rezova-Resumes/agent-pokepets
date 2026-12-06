"use strict";
// Pokémon progression, driven only by tokens. Pure functions over a plain state object so it
// can be unit-tested and persisted as JSON.
//
// - XP: the equipped pet earns 1 XP per `tokensPerXp` tokens. Level = floor(cbrt(XP)) (the games'
//   "medium fast" curve), so Lv 16 ≈ 102M tokens and Lv 36 ≈ 1.17B at the default 25k/XP.
// - Encounters: one every `encounterEvery` lifetime tokens, from all generations (Pokémon with
//   PMD sprites only). Catches are automatic; 1 in 20 is shiny.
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
    everstone: false,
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

/** Evolution targets this pet can take right now. */
function evolutionOptions(pet, pokedex) {
  const species = byId(pokedex, pet.speciesId);
  if (!species) return [];
  const level = levelForXp(pet.xp);
  return species.evolvesTo.filter((e) => e.level <= level);
}

function applyEvolution(state, pet, targetId, pokedex, events) {
  const fromId = pet.speciesId;
  pet.speciesId = targetId;
  pet.evolvedAt = Date.now();
  delete pet.awaitingChoice;
  delete pet.formId; // show off the new evolution; earlier forms stay selectable
  recordCatch(state, targetId);
  events.push({ type: "evolved", uid: pet.uid, fromId, toId: targetId, fromName: byId(pokedex, fromId)?.name, toName: byId(pokedex, targetId)?.name });
}

/** Auto-evolves single-path species; flags branching ones for a choice. Loops for multi-stage jumps. */
function checkEvolution(state, pet, pokedex, events) {
  for (let guard = 0; guard < 4; guard++) {
    if (pet.everstone) return;
    const species = byId(pokedex, pet.speciesId);
    const options = evolutionOptions(pet, pokedex);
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

function encounterPool(pokedex, state) {
  const caught = new Set(state.dex.caught);
  return pokedex
    .filter((p) => p.pmd !== false) // the desktop pet needs PMD sprites
    .filter((p) => !p.evolvesFrom || byId(pokedex, p.evolvesFrom)?.baby)
    .map((p) => {
      let weight = p.legendary || p.mythical ? 0.12 : 1;
      if (!caught.has(p.id)) weight *= 2; // nudge toward filling the Pokédex
      return { p, weight };
    });
}

function rollEncounter(state, pokedex, rng) {
  const pool = encounterPool(pokedex, state);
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
  const rare = species.legendary || species.mythical;
  let level = rare ? 40 + Math.floor(rng() * 11) : 5 + Math.floor(rng() * 11);
  const firstEvo = Math.min(...species.evolvesTo.map((e) => e.level), Infinity);
  if (level >= firstEvo) level = Math.max(2, firstEvo - 1);
  return { species, level, shiny: rng() < SHINY_ODDS };
}

/**
 * Credits tokens. Returns UI events: level-up, evolved, evolution-choice, encounter.
 * @param {{ tokensPerXp: number, encounterEvery: number }} settings
 */
function addTokens(state, tokens, { pokedex, settings, rng = Math.random }) {
  const events = [];
  if (!(tokens > 0)) return events;
  state.lifetimeTokens += tokens;

  const pet = equipped(state);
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
    const { species, level, shiny } = rollEncounter(state, pokedex, rng);
    const wild = newPet(state, species.id, level, { rng, origin: "encounter", shiny });
    wild.metAtTokens = milestone;
    state.log.push({ type: "caught", uid: wild.uid, speciesId: species.id, at: Date.now(), milestone });
    events.push({ type: "encounter", uid: wild.uid, speciesId: species.id, name: species.name, level, shiny });
  }
  if (state.log.length > 200) state.log.splice(0, state.log.length - 200);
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
  if (!evolutionOptions(pet, pokedex).some((o) => o.id === targetId)) throw new Error("Can't evolve into that yet");
  const events = [];
  applyEvolution(state, pet, targetId, pokedex, events);
  checkEvolution(state, pet, pokedex, events);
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
  evolve,
  equip,
  updatePet,
  equipped,
  evolutionOptions,
  formsOf,
  setForm,
  levelForXp,
  xpForLevel,
  retargetEncounters,
  rollEncounter,
  encounterPool,
};
