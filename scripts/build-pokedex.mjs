// Builds data/pokedex.json for every Pokémon (#1–1025) from PokéAPI, plus whether PMD
// SpriteCollab has sprites for it (the desktop pet needs them).
// Run once with `npm run build:pokedex`. The app never calls PokéAPI's JSON API at runtime.
import { writeFile, mkdir } from "node:fs/promises";

const MAX_ID = 1025;
const PMD = "https://raw.githubusercontent.com/PMDCollab/SpriteCollab/master/sprite";
const API = "https://pokeapi.co/api/v2";
// PokéAPI doesn't supply a species flag for Ultra Beasts.
const ULTRA_BEAST_IDS = new Set([793, 794, 795, 796, 797, 798, 799, 803, 804, 805, 806]);

// Levels used when an evolution isn't triggered by a level in the games.
const FALLBACK_LEVEL = { friendship: 22, item: 28, trade: 34, other: 30 };

async function getJson(url, attempt = 1) {
  const res = await fetch(url);
  if (!res.ok) {
    if (attempt < 4) return getJson(url, attempt + 1);
    throw new Error(`${res.status} ${url}`);
  }
  return res.json();
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const idFromUrl = (url) => Number(url.split("/").filter(Boolean).pop());

function evolutionRule(details) {
  // A species can have several detail entries (different games). Prefer the simplest one.
  const levelUp = details.find((d) => d.trigger?.name === "level-up" && d.min_level);
  if (levelUp) return { level: levelUp.min_level, method: "level" };
  const item = details.find((d) => d.trigger?.name === "use-item" && d.item);
  if (item) return { level: FALLBACK_LEVEL.item, method: item.item.name };
  const friendly = details.find((d) => d.min_happiness || d.min_affection);
  if (friendly) {
    const time = friendly.time_of_day ? ` (${friendly.time_of_day})` : "";
    return { level: FALLBACK_LEVEL.friendship, method: `friendship${time}` };
  }
  if (details.some((d) => d.trigger?.name === "trade")) return { level: FALLBACK_LEVEL.trade, method: "trade" };
  const d = details[0] ?? {};
  if (d.known_move_type || d.known_move) return { level: FALLBACK_LEVEL.other, method: "special move" };
  if (d.location) return { level: FALLBACK_LEVEL.other, method: "special place" };
  return { level: FALLBACK_LEVEL.other, method: "special" };
}

const ids = Array.from({ length: MAX_ID }, (_, i) => i + 1);
console.log("Fetching species…");
const species = await pool(ids, 12, (id) => getJson(`${API}/pokemon-species/${id}`));

const chainUrls = [...new Set(species.map((s) => s.evolution_chain.url))];
console.log(`Fetching ${chainUrls.length} evolution chains…`);
const chains = await pool(chainUrls, 12, (url) => getJson(url));

const evolvesTo = new Map(); // id -> [{ id, level, method }]
function walk(node) {
  const fromId = idFromUrl(node.species.url);
  for (const child of node.evolves_to) {
    const toId = idFromUrl(child.species.url);
    if (fromId <= MAX_ID && toId <= MAX_ID) {
      const list = evolvesTo.get(fromId) ?? [];
      list.push({ id: toId, ...evolutionRule(child.evolution_details) });
      evolvesTo.set(fromId, list);
    }
    walk(child);
  }
}
chains.forEach((c) => walk(c.chain));

console.log("Checking PMD sprites…");
const pmd = await pool(ids, 24, async (id) => {
  const res = await fetch(`${PMD}/${String(id).padStart(4, "0")}/Walk-Anim.png`, { method: "HEAD" });
  return res.ok;
});

const genNumber = (s) => ({ i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9 })[s.generation.name.split("-")[1]] ?? 0;

const pokedex = species.map((s, i) => ({
  id: s.id,
  name: s.names.find((n) => n.language.name === "en")?.name ?? s.name,
  slug: s.name,
  evolvesFrom: s.evolves_from_species ? idFromUrl(s.evolves_from_species.url) : null,
  evolvesTo: evolvesTo.get(s.id) ?? [],
  legendary: s.is_legendary,
  mythical: s.is_mythical,
  ...(ULTRA_BEAST_IDS.has(s.id) ? { ultraBeast: true } : {}),
  baby: s.is_baby,
  captureRate: s.capture_rate,
  gen: genNumber(s),
  pmd: pmd[i],
}));

await mkdir(new URL("../data/", import.meta.url), { recursive: true });
await writeFile(new URL("../data/pokedex.json", import.meta.url), JSON.stringify(pokedex));
console.log(`Wrote ${pokedex.length} species, ${pokedex.filter((p) => p.pmd).length} with PMD sprites.`);
