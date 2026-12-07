"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const game = require("../src/main/game");
const { JsonStore } = require("../src/main/store");
const POKEDEX = require("../data/pokedex.json");

const settings = { tokensPerXp: 25_000, encounterEvery: 100_000_000 };
const ctx = (rng = () => 0.5) => ({ pokedex: POKEDEX, settings, rng });
const level = (s) => game.levelForXp(game.equipped(s).xp);

function starter(id) {
  const s = game.initialState();
  game.chooseStarter(s, id, { settings, rng: () => 0.5 });
  return s;
}

test("level curve: Lv 16 needs about 102M tokens at 25k/XP", () => {
  assert.equal(game.levelForXp(4095), 15);
  assert.equal(game.levelForXp(4096), 16);
  assert.equal(game.xpForLevel(16) * settings.tokensPerXp, 102_400_000);
});

test("starter begins at Lv 5 and the first encounter is 100M away", () => {
  const s = starter(4);
  assert.equal(level(s), 5);
  assert.equal(s.nextEncounterAt, 100_000_000);
});

test("crossing 100M saves one encounter until claimed, including after a restart", () => {
  const s = starter(4);
  let events = game.addTokens(s, 99_999_999, ctx());
  assert.equal(events.filter((e) => e.type === "encounter-ready").length, 0);
  events = game.addTokens(s, 1, ctx());
  const ready = events.filter((e) => e.type === "encounter-ready");
  assert.equal(ready.length, 1);
  assert.equal(s.pets.length, 1);
  events = game.addTokens(s, 10, ctx());
  assert.equal(events.filter((e) => e.type === "encounter-ready").length, 0);
  assert.equal(s.nextEncounterAt, 200_000_000);
  const restored = JSON.parse(JSON.stringify(s));
  assert.equal(restored.pendingEncounters.length, 1);
  const { id, options } = ready[0];
  const [reward] = game.chooseEncounter(restored, id, options[0].speciesId, { rng: () => 0.75 });
  assert.equal(reward.type, "encounter");
  assert.equal(reward.speciesId, options[0].speciesId);
  assert.equal(restored.pets.length, 2);
  assert.equal(restored.pets[1].metAtTokens, 100_000_000);
  assert.equal(restored.pendingEncounters.length, 0);
  assert.throws(() => game.chooseEncounter(restored, id, reward.speciesId), /encounter is gone/);
  assert.equal(restored.pets.length, 2);
});

test("an older save can queue a burst of encounters without auto-catching overflow", () => {
  const s = starter(1);
  delete s.pendingEncounters;
  for (const speciesId of [6, 9]) s.pets.push({ uid: `old-${speciesId}`, speciesId, xp: game.xpForLevel(30) });
  const events = game.addTokens(s, 600_000_000, ctx());
  assert.equal(s.pets.length, 3);
  assert.equal(events.filter((e) => e.type === "encounter-ready").length, 6);
  assert.equal(events.filter((e) => e.type === "encounter").length, 0);
  assert.ok(s.pendingEncounters.every((e) => e.options.length >= 2));
  assert.deepEqual(s.pendingEncounters.map((e) => e.milestone), [
    100_000_000, 200_000_000, 300_000_000, 400_000_000, 500_000_000, 600_000_000,
  ]);
});

test("Charmander auto-evolves through Charmeleon to Charizard", () => {
  const s = starter(4);
  const events = game.addTokens(s, game.xpForLevel(36) * settings.tokensPerXp, ctx());
  const evolved = events.filter((e) => e.type === "evolved").map((e) => e.toId);
  assert.deepEqual(evolved, [5, 6]);
  assert.equal(game.equipped(s).speciesId, 6);
});

test("a favorite survives evolution and a profile reload, and can be cleared", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-favorites-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "game.json");
  const oldSave = starter(4);
  delete oldSave.pets[0].favorite;
  fs.writeFileSync(file, JSON.stringify(oldSave));

  const store = new JsonStore(file, game.initialState());
  const pet = game.equipped(store.data);
  assert.deepEqual(game.updatePet(store.data, pet.uid, { favorite: true }, ctx()), []);
  game.addTokens(store.data, (game.xpForLevel(16) - pet.xp) * settings.tokensPerXp, ctx());
  store.save();

  const reloaded = new JsonStore(file, game.initialState());
  const evolved = game.equipped(reloaded.data);
  assert.equal(evolved.uid, pet.uid);
  assert.equal(evolved.speciesId, 5);
  assert.equal(evolved.favorite, true);
  game.updatePet(reloaded.data, pet.uid, { favorite: false }, ctx());
  reloaded.save();
  assert.equal(game.equipped(new JsonStore(file, game.initialState()).data).favorite, false);
});

test("favorites belong to individual pets even when they share a species", () => {
  const s = starter(25);
  const pet = game.equipped(s);
  const duplicate = { ...pet, uid: "second-pikachu", shiny: true };
  s.pets.push(duplicate);

  game.updatePet(s, duplicate.uid, { favorite: true }, ctx());
  assert.equal(pet.favorite, false);
  assert.equal(duplicate.favorite, true);
  assert.equal(s.equippedUid, pet.uid);
  assert.throws(() => game.updatePet(s, "missing", { favorite: true }, ctx()), /No such pet/);
});

test("Everstone blocks evolution; removing it evolves", () => {
  const s = starter(4);
  const pet = game.equipped(s);
  game.updatePet(s, pet.uid, { everstone: true }, ctx());
  game.addTokens(s, game.xpForLevel(20) * settings.tokensPerXp, ctx());
  assert.equal(pet.speciesId, 4);
  const events = game.updatePet(s, pet.uid, { everstone: false }, ctx());
  assert.equal(events[0].type, "evolved");
  assert.equal(pet.speciesId, 5);
});

test("Eevee waits for a choice, and only eligible branches are offered", () => {
  const s = starter(133);
  const pet = game.equipped(s);
  let events = game.addTokens(s, (game.xpForLevel(22) - pet.xp) * settings.tokensPerXp, ctx());
  const choice = events.find((e) => e.type === "evolution-choice");
  const expected = POKEDEX[132].evolvesTo.filter((e) => e.level <= 22).map((e) => e.id).sort();
  assert.deepEqual(choice.options.sort(), expected);
  assert.ok(expected.includes(196) && expected.includes(197) && !expected.includes(134));
  assert.throws(() => game.evolve(s, pet.uid, 134, ctx()));
  events = game.evolve(s, pet.uid, 197, ctx());
  assert.equal(pet.speciesId, 197);
  assert.equal(pet.awaitingChoice, undefined);
  // A choice is only announced once.
  const s2 = starter(133);
  game.addTokens(s2, game.xpForLevel(23) * settings.tokensPerXp, ctx());
  const again = game.addTokens(s2, 1000, ctx());
  assert.equal(again.filter((e) => e.type === "evolution-choice").length, 0);
});

test("only the equipped pet earns XP", () => {
  const s = starter(1);
  game.addTokens(s, 100_000_000, ctx());
  const [{ id, options }] = s.pendingEncounters;
  game.chooseEncounter(s, id, options[0].speciesId, { rng: () => 0.75 });
  const wild = s.pets[1];
  const xp = wild.xp;
  game.addTokens(s, 50_000_000, ctx());
  assert.equal(wild.xp, xp);
});

test("encounters are base forms below their first evolution level", () => {
  const s = starter(1);
  for (let i = 0; i < 300; i++) {
    const { species, level: lv } = game.rollEncounter(s, POKEDEX, Math.random);
    const pre = species.evolvesFrom ? POKEDEX[species.evolvesFrom - 1] : null;
    assert.ok(!pre || pre.baby, `${species.name} should be a base form`);
    const first = Math.min(...species.evolvesTo.map((e) => e.level), Infinity);
    assert.ok(lv < first, `${species.name} Lv ${lv} >= ${first}`);
  }
});

test("changing the encounter threshold keeps proportional progress", () => {
  const s = starter(1);
  game.addTokens(s, 75_000_000, ctx());
  game.retargetEncounters(s, 100_000_000, 200_000_000);
  assert.equal(s.nextEncounterAt - s.lifetimeTokens, 50_000_000);
});

test("shiny encounters come up about 1 in 20", () => {
  assert.equal(game.SHINY_ODDS, 1 / 20);
  let seed = 42;
  const rng = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const s = starter(1);
  let shiny = 0;
  for (let i = 0; i < 20000; i++) if (game.rollEncounter(s, POKEDEX, rng).shiny) shiny++;
  assert.ok(shiny > 850 && shiny < 1150, `${shiny} shinies in 20000`);
});

test("encounters only use Pokémon with PMD sprites, from every generation", () => {
  const s = starter(1);
  const pool = game.encounterPool(POKEDEX, s);
  assert.ok(pool.every((x) => x.p.pmd));
  const gens = new Set(pool.map((x) => x.p.gen));
  assert.equal(gens.size, 9);
  assert.ok(game.STARTERS.every((id) => POKEDEX[id - 1].pmd));
});

test("forms: a Charizard can appear as Charmander or Charmeleon without losing progress", () => {
  const s = starter(4);
  const pet = game.equipped(s);
  game.addTokens(s, game.xpForLevel(36) * settings.tokensPerXp, ctx());
  assert.deepEqual(game.formsOf(pet.speciesId, POKEDEX), [4, 5, 6]);
  const xp = pet.xp;
  game.setForm(s, pet.uid, 4, ctx());
  assert.equal(pet.formId, 4);
  assert.equal(pet.speciesId, 6);
  assert.equal(pet.xp, xp);
  game.addTokens(s, 1_000_000, ctx()); // more tokens don't undo the choice
  assert.equal(pet.formId, 4);
  game.setForm(s, pet.uid, 6, ctx());
  assert.equal(pet.formId, undefined);
  assert.throws(() => game.setForm(s, pet.uid, 1, ctx()));
  // Pikachu can show as Pichu, its baby form.
  assert.deepEqual(game.formsOf(25, POKEDEX), [172, 25]);
});

test("stars: Lv 10/20/30 give one each, a final evolution gives two, at most 5 per Pokémon", () => {
  const s = starter(4);
  const pet = game.equipped(s);
  assert.equal(game.petStars(pet, POKEDEX), 0);
  game.addTokens(s, (game.xpForLevel(20) - pet.xp) * settings.tokensPerXp, ctx());
  assert.equal(game.petStars(pet, POKEDEX), 2); // Lv 10, 20 (Charmeleon isn't final)
  game.addTokens(s, (game.xpForLevel(36) - pet.xp) * settings.tokensPerXp, ctx());
  assert.equal(pet.speciesId, 6);
  assert.equal(game.petStars(pet, POKEDEX), 5); // Lv 10/20/30 + 2 for Charizard
  game.addTokens(s, (game.xpForLevel(90) - pet.xp) * settings.tokensPerXp, ctx());
  assert.equal(game.petStars(pet, POKEDEX), 5); // capped: grinding one Pokémon stops paying
  // Single-stage Pokémon don't get the final-evolution stars.
  assert.equal(game.petStars({ speciesId: 128, xp: game.xpForLevel(40) }, POKEDEX), 3);
});

test("perks: 10 stars offer a choice of 2, 20 a choice of 3 with no repeats", () => {
  assert.equal(game.perksFor(4).choices, 1);
  assert.equal(game.perksFor(10).choices, 2);
  const p = game.perksFor(20);
  assert.equal(p.choices, 3);
  assert.equal(game.perksFor(40).shinyOdds, 1 / 16);
  const s = starter(1);
  // Give the trainer 20 stars: four finished Pokémon.
  for (const id of [6, 9, 3, 149]) s.pets.push({ uid: "x" + id, speciesId: id, xp: game.xpForLevel(30) });
  assert.equal(game.totalStars(s, POKEDEX), 20);
  const events = game.addTokens(s, 100_000_000, ctx(Math.random));
  const choice = events.find((e) => e.type === "encounter-ready");
  assert.equal(choice.options.length, 3);
  assert.equal(new Set(choice.options.map((o) => o.speciesId)).size, 3);
  const before = s.pets.length;
  assert.throws(() => game.chooseEncounter(s, choice.id, -1), /Not one of the choices/);
  assert.equal(s.pendingEncounters[0].id, choice.id);
  const [caught] = game.chooseEncounter(s, choice.id, choice.options[1].speciesId);
  assert.equal(caught.speciesId, choice.options[1].speciesId);
  assert.equal(s.pets.length, before + 1);
  assert.equal(s.pendingEncounters.length, 0);
  assert.throws(() => game.chooseEncounter(s, choice.id, choice.options[0].speciesId));
});
