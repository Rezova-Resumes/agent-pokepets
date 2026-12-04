// Builds data/pokedex.json for Gen 1–2 (#1–251) from PokéAPI.
// Run once with `npm run build:pokedex`. The app never calls PokéAPI's JSON API at runtime.
import { writeFile, mkdir } from "node:fs/promises";

const MAX_ID = 251;
const API = "https://pokeapi.co/api/v2";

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
  // A species can have several detail entries (e.g. different games). Prefer a level-up one.
  const levelUp = details.find((d) => d.trigger?.name === "level-up" && d.min_level);
  if (levelUp) return { level: levelUp.min_level, method: "level" };
  const d = details[0] ?? {};
  const trigger = d.trigger?.name;
  if (trigger === "level-up" && d.min_happiness) {
    const time = d.time_of_day ? ` (${d.time_of_day})` : "";
    return { level: FALLBACK_LEVEL.friendship, method: `friendship${time}` };
  }
  if (trigger === "use-item") return { level: FALLBACK_LEVEL.item, method: d.item?.name ?? "item" };
  if (trigger === "trade") return { level: FALLBACK_LEVEL.trade, method: "trade" };
  return { level: FALLBACK_LEVEL.other, method: trigger ?? "other" };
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

const pokedex = species.map((s) => ({
  id: s.id,
  name: s.names.find((n) => n.language.name === "en")?.name ?? s.name,
  slug: s.name,
  evolvesFrom: s.evolves_from_species ? idFromUrl(s.evolves_from_species.url) : null,
  evolvesTo: evolvesTo.get(s.id) ?? [],
  legendary: s.is_legendary,
  mythical: s.is_mythical,
  baby: s.is_baby,
  captureRate: s.capture_rate,
}));

await mkdir(new URL("../data/", import.meta.url), { recursive: true });
await writeFile(new URL("../data/pokedex.json", import.meta.url), JSON.stringify(pokedex));
console.log(`Wrote ${pokedex.length} species.`);
