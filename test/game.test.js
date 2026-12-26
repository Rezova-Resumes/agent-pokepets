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
const sequence = (...draws) => () => draws.shift();
const byNumber = (id) => POKEDEX[id - 1];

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
  assert.ok(s.pendingEncounters.every((e) => e.options.length === 1)); // a choice needs 200 stars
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

test("encounter rolls use the stated shiny odds before and after the perk", () => {
  const s = starter(1);
  for (const [stars, odds] of [[0, 20], [100, 16]]) {
    const perks = game.perksFor(stars);
    assert.equal(game.rollEncounter(s, POKEDEX, sequence(1 / odds - 0.001, 0, 0.5), perks).shiny, true);
    assert.equal(game.rollEncounter(s, POKEDEX, sequence(1 / odds, 0, 0.5), perks).shiny, false);
  }
});

test("regular and shiny repeats unlock independently after exhausting that variant", () => {
  const pokedex = [byNumber(128), byNumber(132)]; // Tauros and Ditto
  for (const exhausted of [false, true]) {
    const s = game.initialState();
    s.pets.push(
      { speciesId: 128, shiny: exhausted },
      { speciesId: 132, shiny: exhausted },
      { speciesId: 128, shiny: !exhausted },
    );
    for (const shiny of [false, true]) {
      const rolled = game.rollEncounter(s, pokedex, sequence(shiny ? 0 : 0.5, 0, 0.5));
      const expected = shiny === exhausted ? 128 : 132;
      assert.equal(rolled.shiny, shiny);
      assert.equal(rolled.species.id, expected);
      s.pendingEncounters.push({
        id: "test", milestone: 100,
        options: [{ speciesId: expected, name: rolled.species.name, level: rolled.level, shiny }],
      });
      const [event] = game.chooseEncounter(s, "test", expected, { pokedex });
      assert.equal(event.type, "encounter");
      assert.equal(s.pets.at(-1).shiny, shiny);
    }
  }
});

test("two choices can offer both variants of the last species without dropping a shiny", () => {
  const s = starter(4);
  game.equipped(s).everstone = true;
  const pokedex = [byNumber(1), byNumber(4)];
  // Older saves may have repeats. Give this one the 200-star choice perk.
  for (let i = 0; i < 199; i++) s.pets.push({ speciesId: 4, shiny: true });
  game.addTokens(s, settings.encounterEvery, { pokedex, settings, rng: sequence(0.5, 0, 0, 0, 0, 0) });
  const [{ id, options }] = s.pendingEncounters;
  assert.deepEqual(options.map((o) => [o.speciesId, o.shiny]), [[1, false], [1, true]]);
  for (const shiny of [false, true]) {
    const restored = JSON.parse(JSON.stringify(s));
    const [caught] = game.chooseEncounter(restored, id, 1, { pokedex, shiny });
    assert.equal(caught.shiny, shiny);
    assert.equal(restored.pets.at(-1).shiny, shiny);
    assert.equal(restored.pendingEncounters.length, 0);
  }
  // Both slots rolling the same variant gives one valid choice, never a premature repeat.
  game.addTokens(s, settings.encounterEvery, { pokedex, settings, rng: () => 0 });
  assert.deepEqual(s.pendingEncounters[1].options, [options[1]]);
});

test("refreshing a stale shiny keeps the valid regular choice even if only its shiny is left", () => {
  const pokedex = [byNumber(128), byNumber(132)];
  const s = game.initialState();
  s.pets.push({ speciesId: 128, shiny: true });
  const regular = { speciesId: 132, name: "Ditto", level: 9, shiny: false };
  const stale = { speciesId: 128, name: "Tauros", level: 7, shiny: true, odds: 16 };
  s.pendingEncounters.push({ id: "old", milestone: 100, options: [regular, stale] });
  const [refresh] = game.chooseEncounter(s, "old", 128, { pokedex, shiny: true });
  assert.equal(refresh.type, "encounter-ready");
  assert.deepEqual(refresh.options[0], regular);
  assert.equal(refresh.options[1].odds, 16);
  const [caught] = game.chooseEncounter(s, "old", 132, { pokedex, shiny: true });
  assert.equal(caught.shiny, true);
  assert.equal(caught.speciesId, 132);
});

test("a queued shiny duplicate refreshes to another shiny and preserves its milestone and odds", () => {
  const s = starter(1);
  game.updatePet(s, s.equippedUid, { everstone: true }, ctx());
  const rng = sequence(0, 0, 0.5, 0, 0, 0.5);
  game.addTokens(s, settings.encounterEvery * 2, ctx(rng));
  const restored = JSON.parse(JSON.stringify(s));
  const [first, second] = restored.pendingEncounters;
  assert.ok([first, second].every(({ options }) => options[0].speciesId === 1 && options[0].shiny));
  game.chooseEncounter(restored, first.id, 1, ctx(() => 0.75));
  assert.equal(restored.pets.filter((pet) => pet.speciesId === 1).length, 2);
  const [refresh] = game.chooseEncounter(restored, second.id, 1, ctx(() => 0));
  assert.equal(refresh.type, "encounter-ready");
  assert.equal(refresh.id, second.id);
  assert.equal(restored.pendingEncounters[0].milestone, second.milestone);
  assert.equal(restored.pets.length, 2);
  const [replacement] = refresh.options;
  assert.notEqual(replacement.speciesId, 1);
  assert.equal(replacement.shiny, true);
  assert.equal(replacement.odds, 20);
  const [caught] = game.chooseEncounter(restored, second.id, replacement.speciesId, ctx(() => 0.9));
  assert.equal(caught.type, "encounter");
  assert.equal(restored.pets.at(-1).metAtTokens, second.milestone);
});

test("a wild ancestor can be caught again for a missing branch after the previous pet evolves", () => {
  const pokedex = [byNumber(128), ...[280, 281, 282, 475].map(byNumber)];
  const s = game.initialState();
  const first = { uid: "first", speciesId: 280, xp: game.xpForLevel(100) };
  s.pets.push(first); // An older pet without caughtAsId or shiny.
  const roll = (shiny = false) => game.rollEncounter(s, pokedex, sequence(shiny ? 0 : 0.5, 0.99, 0.5));
  assert.equal(roll().species.id, 128);
  game.equip(s, first.uid, { pokedex });
  assert.equal(first.speciesId, 281);
  assert.equal(roll().species.id, 128); // Existing Kirlia can still fill either branch.
  game.evolve(s, first.uid, 282, { pokedex });
  const { species, level } = roll();
  assert.equal(species.id, 280);
  s.pendingEncounters.push({
    id: "branch", milestone: 100,
    options: [{ speciesId: species.id, name: species.name, level, shiny: false }],
  });
  game.chooseEncounter(s, "branch", 280, { pokedex, rng: () => 0.7 });
  const second = s.pets.at(-1);
  second.xp = game.xpForLevel(100);
  game.equip(s, second.uid, { pokedex });
  assert.equal(second.speciesId, 281);
  assert.throws(() => game.evolve(s, second.uid, 282, { pokedex }), /Can't evolve into that yet/);
  game.evolve(s, second.uid, 475, { pokedex });
  assert.equal(roll().species.id, 128);
  assert.equal(roll(true).species.id, 280);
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

test("stars: 1 per Pokémon, +1 for its first evolution, +2 for its second", () => {
  const s = starter(4);
  const pet = game.equipped(s);
  assert.equal(pet.caughtAsId, 4);
  assert.equal(game.petStars(pet, POKEDEX), 1);
  assert.equal(game.petMaxStars(pet, POKEDEX), 4);
  assert.equal(game.nextEvolutionStars(pet, POKEDEX), 1);
  let events = game.addTokens(s, (game.xpForLevel(20) - pet.xp) * settings.tokensPerXp, ctx());
  assert.equal(pet.speciesId, 5);
  assert.equal(game.petStars(pet, POKEDEX), 2);
  assert.deepEqual(events.find((e) => e.type === "stars"), { type: "stars", from: 1, to: 2, unlocked: [] });
  assert.equal(game.nextEvolutionStars(pet, POKEDEX), 2);
  game.addTokens(s, (game.xpForLevel(36) - pet.xp) * settings.tokensPerXp, ctx());
  assert.equal(pet.speciesId, 6);
  assert.equal(game.petStars(pet, POKEDEX), 4);
  assert.equal(game.nextEvolutionStars(pet, POKEDEX), 0);
  game.addTokens(s, (game.xpForLevel(90) - pet.xp) * settings.tokensPerXp, ctx());
  assert.equal(game.petStars(pet, POKEDEX), 4); // levels alone don't pay
  game.setForm(s, pet.uid, 4, ctx());
  assert.equal(game.petStars(pet, POKEDEX), 4); // nor does showing an earlier form cost any
  // Single-stage Pokémon are worth 1.
  assert.equal(game.petStars({ speciesId: 128, xp: game.xpForLevel(40) }, POKEDEX), 1);
  assert.equal(game.petMaxStars({ speciesId: 128 }, POKEDEX), 1);
  assert.equal(game.totalStars(s, POKEDEX), 4);
});

test("stars: babies count from the form a Pokémon joined as, older saves from its base form", () => {
  // A Pichu that evolves earns both evolutions; a wild Pikachu only Raichu's 2.
  assert.equal(game.petStars({ speciesId: 26, caughtAsId: 172 }, POKEDEX), 4);
  assert.equal(game.petStars({ speciesId: 25, caughtAsId: 25 }, POKEDEX), 1);
  assert.equal(game.petStars({ speciesId: 26, caughtAsId: 25 }, POKEDEX), 3);
  assert.equal(game.petMaxStars({ speciesId: 25, caughtAsId: 25 }, POKEDEX), 3);
  // Saves without caughtAsId assume the encounter form: Pikachu rather than Pichu.
  assert.equal(game.petStars({ speciesId: 26 }, POKEDEX), 3);
  assert.equal(game.petStars({ speciesId: 172 }, POKEDEX), 1);
  assert.equal(game.petStars({ speciesId: 6 }, POKEDEX), 4);
  // Eevee's branches are one evolution.
  assert.equal(game.petMaxStars({ speciesId: 133 }, POKEDEX), 2);
});

test("perks: rare species unlock at 50 stars, 1 in 16 shinies at 100, a choice of 2 at 200", () => {
  const rare = (p) => p.legendary || p.mythical || p.ultraBeast;
  const rarePool = (stars) => game.encounterPool(POKEDEX, game.initialState(), game.perksFor(stars)).filter(({ p }) => rare(p));
  assert.equal(rarePool(49).length, 0);
  const unlocked = rarePool(50);
  assert.ok(unlocked.some(({ p }) => p.legendary));
  assert.ok(unlocked.some(({ p }) => p.mythical));
  assert.deepEqual(unlocked.filter(({ p }) => p.ultraBeast).map(({ p, weight }) => [p.id, weight]),
    [793, 794, 795, 796, 797, 798, 799, 803, 805, 806].map((id) => [id, 0.7]));
  assert.equal(POKEDEX[804 - 1].ultraBeast, true); // Naganadel is reached by evolving Poipole.
  assert.equal(game.perksFor(99).shinyOdds, 1 / 20);
  assert.equal(game.perksFor(100).shinyOdds, 1 / 16);
  assert.equal(game.perksFor(199).choices, 1);
  assert.equal(game.perksFor(200).choices, 2);
  assert.equal(game.perksFor(200).next, null);
  assert.equal(game.perksFor(10).next.stars, 50);

  const s = starter(1);
  for (let i = 0; i < 2000; i++) {
    const { species } = game.rollEncounter(s, POKEDEX, Math.random);
    assert.ok(!rare(species), `${species.name} before 50 stars`);
  }
  // 49 Pokémon worth 4 each, plus the starter: 197 stars.
  for (let i = 0; i < 49; i++) s.pets.push({ uid: "x" + i, speciesId: 6, xp: game.xpForLevel(36) });
  assert.equal(game.totalStars(s, POKEDEX), 197);
  let events = game.addTokens(s, 100_000_000, ctx(Math.random));
  assert.equal(events.find((e) => e.type === "encounter-ready").options.length, 1);
  // Evolving the Bulbasaur starter twice crosses 200.
  events = game.addTokens(s, (game.xpForLevel(32) - game.equipped(s).xp) * settings.tokensPerXp, ctx(Math.random));
  const stars = events.find((e) => e.type === "stars");
  assert.equal(stars.to, 200);
  assert.deepEqual(stars.unlocked, ["Choose 1 of 2 wild Pokémon"]);
  events = game.addTokens(s, 100_000_000, ctx(Math.random));
  const choice = events.find((e) => e.type === "encounter-ready");
  assert.equal(choice.options.length, 2);
  assert.equal(new Set(choice.options.map((o) => o.speciesId)).size, 2);
  const before = s.pets.length;
  assert.throws(() => game.chooseEncounter(s, choice.id, -1), /Not one of the choices/);
  const [caught] = game.chooseEncounter(s, choice.id, choice.options[1].speciesId, { pokedex: POKEDEX });
  assert.equal(caught.speciesId, choice.options[1].speciesId);
  assert.equal(s.pets.length, before + 1);
  assert.equal(game.totalStars(s, POKEDEX), 201);
  assert.throws(() => game.chooseEncounter(s, choice.id, choice.options[0].speciesId));
});

test("Ultra Beasts roll rare encounter levels, capped below their first evolution", () => {
  const s = game.initialState();
  const perks = game.perksFor(50);
  const nihilego = POKEDEX[793 - 1];
  const poipole = POKEDEX[803 - 1];
  assert.equal(game.rollEncounter(s, [nihilego], () => 0, perks).level, 40);
  assert.equal(game.rollEncounter(s, [nihilego], () => 0.99, perks).level, 50);
  assert.equal(game.rollEncounter(s, [poipole], () => 0.99, perks).level, poipole.evolvesTo[0].level - 1);
});

test("catching a saved encounter looks up its rarity without changing the save format", () => {
  for (const [speciesId, rarity] of [[144, "legendary"], [151, "mythical"], [793, "ultra-beast"], [25, undefined]]) {
    const s = starter(1);
    const options = [{ speciesId, name: POKEDEX[speciesId - 1].name, level: 12, shiny: true, odds: 20 }];
    s.pendingEncounters = [{ id: "enc100", milestone: 100, options }];
    const [caught] = game.chooseEncounter(s, "enc100", speciesId, { pokedex: POKEDEX });
    assert.equal(caught.rarity, rarity);
    assert.equal(caught.shiny, true);
    assert.equal(caught.odds, 20);
  }
});

test("a waiting encounter is rare when any option is shiny or legendary", () => {
  const rare = (...options) => game.isRareEncounter({ options }, POKEDEX);
  assert.equal(rare({ speciesId: 25 }), false);
  assert.equal(rare({ speciesId: 25, shiny: true }), true);
  assert.equal(rare({ speciesId: 25 }, { speciesId: 144 }), true);
  assert.equal(rare({ speciesId: 151 }), true);
  assert.equal(rare({ speciesId: 793 }), true);
  assert.equal(game.isRareEncounter(undefined, POKEDEX), false);
});

test("evolution progress counts XP to the next evolution and stops at the last form", () => {
  const s = starter(4);
  const pet = game.equipped(s);
  assert.deepEqual(game.evolutionProgress(pet, POKEDEX, s), { level: 16, xpLeft: 4096 - 125, progress: 125 / 4096 });
  pet.speciesId = 133; // Eevee: the earliest of its branches
  assert.equal(game.evolutionProgress(pet, POKEDEX, s).level, 22);
  pet.speciesId = 6;
  assert.equal(game.evolutionProgress(pet, POKEDEX, s), null);
});

test("evolving says whether the new form is new to the Pokédex", () => {
  const s = starter(4);
  const evolved = () => game.addTokens(s, (4096 - game.equipped(s).xp) * settings.tokensPerXp, ctx()).find((e) => e.type === "evolved");
  assert.equal(evolved().isNew, true);
  Object.assign(game.equipped(s), { speciesId: 4, xp: 125 });
  assert.equal(evolved().isNew, false);
});

test("a catch says whether the species is new to the Pokédex", () => {
  const s = starter(1);
  const option = (shiny) => ({ speciesId: 25, name: "Pikachu", level: 12, shiny });
  s.pendingEncounters = [{ id: "a", milestone: 1, options: [option(false)] }, { id: "b", milestone: 2, options: [option(true)] }];
  assert.equal(game.chooseEncounter(s, "a", 25, { pokedex: POKEDEX })[0].isNew, true);
  assert.equal(game.chooseEncounter(s, "b", 25, { pokedex: POKEDEX })[0].isNew, false);
});

test("catching announces its star only when it unlocks a perk", () => {
  const s = starter(1);
  game.equipped(s).everstone = true; // keep evolution stars out of it
  for (let i = 0; i < 12; i++) s.pets.push({ uid: "x" + i, speciesId: 6 });
  assert.equal(game.totalStars(s, POKEDEX), 49);
  game.addTokens(s, 200_000_000, ctx());
  const [first, second] = s.pendingEncounters;
  let events = game.chooseEncounter(s, first.id, first.options[0].speciesId, { pokedex: POKEDEX });
  assert.deepEqual(events[1], { type: "stars", from: 49, to: 50, unlocked: ["Legendaries, Mythicals, Ultra Beasts"] });
  events = game.chooseEncounter(s, second.id, second.options[0].speciesId, { pokedex: POKEDEX });
  assert.equal(events.length, 1);
});

test("shiny encounters carry the odds they were rolled at", () => {
  const s = starter(1);
  const shiny = (perks) => game.rollEncounter(s, POKEDEX, () => 0, perks);
  assert.equal(shiny(game.perksFor(0)).odds, 20);
  assert.equal(shiny(game.perksFor(100)).odds, 16);
});

test("evolutionLine lists each stage with the level that reaches it, and branch options", () => {
  const charmander = game.evolutionLine(4, POKEDEX);
  assert.deepEqual(charmander.stages.map((st) => [st.name, st.level]), [["Charmander", null], ["Charmeleon", 16], ["Charizard", 36]]);
  assert.deepEqual(charmander.branches, []);
  const eevee = game.evolutionLine(133, POKEDEX);
  assert.deepEqual(eevee.stages.map((st) => st.name), ["Eevee"]);
  assert.equal(eevee.branches.length, 8);
  assert.ok(eevee.branches.some((b) => b.name === "Vaporeon" && b.level === 28 && b.method === "water-stone"));
  const pikachu = game.evolutionLine(25, POKEDEX);
  assert.deepEqual(pikachu.stages.map((st) => [st.name, st.level, st.method]), [["Pikachu", null, null], ["Raichu", 28, "thunder-stone"]]);
  for (const id of game.STARTERS) assert.ok(game.evolutionLine(id, POKEDEX).stages.length >= 1, `starter ${id}`);
});
