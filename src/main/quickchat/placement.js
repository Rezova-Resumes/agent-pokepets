"use strict";
// Where the Quick Chat composer goes, relative to the pet. Pure, so every edge, pet size and
// display arrangement can be tested.
//
// Preference: directly below the pet, centered on it, with a small pointer at the pet. If that
// doesn't fit, beside the pet (left, then right), then above everything. It never covers the
// agent cards and always stays inside the display's usable area (menu bar and Dock excluded).

const GAP = 4; // between the pet and the composer's pointer
const MARGIN = 8; // from the edges of the usable area

const intersects = (a, b) => Boolean(a && b) && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/**
 * @param {object} o
 * @param {{x,y,width,height}} o.pet        The pet's stage on screen.
 * @param {{x,y,width,height}|null} o.cards The area the agent cards may use, or null.
 * @param {{x,y,width,height}} o.workArea   The usable area of the pet's display.
 * @param {{width,height}} o.size           The composer window's size.
 * @param {string} [o.prefer]               Keep this side if it still fits (avoids jumping while typing).
 * @param {number} [o.inset]                Transparent margin of the window around the card (for its shadow).
 *   Placement and all checks use the card; the returned x, y are the window's.
 * @returns {{ x, y, side: "below"|"left"|"right"|"above", pointer: number, fits: boolean }}
 *   `pointer` is where the pet is along the card's edge facing it, in card pixels.
 */
function placeComposer({ pet, cards, workArea: a, size, prefer, inset = 0 }) {
  const w = size.width - 2 * inset;
  const h = size.height - 2 * inset;
  const cx = pet.x + pet.width / 2;
  const cy = pet.y + pet.height / 2;
  const minX = a.x + MARGIN;
  const maxX = a.x + a.width - MARGIN - w;
  const minY = a.y + MARGIN;
  const maxY = a.y + a.height - MARGIN - h;
  const cardsAbove = cards && cards.y + cards.height <= pet.y + 1;

  const candidates = {
    // Centered under the pet; slides sideways at the edges, the pointer still on the pet.
    below: () => ({ x: clamp(cx - w / 2, minX, maxX), y: pet.y + pet.height + GAP, pointerAxis: "x" }),
    // Beside the pet, centered on it vertically.
    left: () => ({ x: pet.x - GAP - w, y: clamp(cy - h / 2, minY, maxY), pointerAxis: "y" }),
    right: () => ({ x: pet.x + pet.width + GAP, y: clamp(cy - h / 2, minY, maxY), pointerAxis: "y" }),
    // Above the pet, and above the cards when they're above it.
    above: () => ({ x: clamp(cx - w / 2, minX, maxX), y: (cardsAbove ? Math.min(cards.y, pet.y) : pet.y) - GAP - h, pointerAxis: "x" }),
  };
  const fits = (r) => r.x >= minX - 0.5 && r.x <= maxX + 0.5 && r.y >= minY - 0.5 && r.y <= maxY + 0.5 && !intersects({ ...r, width: w, height: h }, cards) && !intersects({ ...r, width: w, height: h }, pet);

  const order = ["below", "left", "right", "above"];
  if (prefer && order.includes(prefer)) order.unshift(...order.splice(order.indexOf(prefer), 1));
  for (const side of order) {
    const r = candidates[side]();
    if (fits(r)) return finish(side, r, true);
  }
  // Nothing fits cleanly (a tiny display): below the pet, pushed inside the usable area.
  const r = candidates.below();
  return finish("below", { ...r, y: clamp(r.y, minY, maxY) }, false);

  function finish(side, r, ok) {
    const x = Math.round(r.x);
    const y = Math.round(r.y);
    const pointer = r.pointerAxis === "x" ? cx - x : cy - y;
    return { x: x - inset, y: y - inset, side, pointer: Math.round(clamp(pointer, 18, (r.pointerAxis === "x" ? w : h) - 18)), fits: ok };
  }
}

/**
 * Where the pet should sit while Quick Chat is open, so its cards fit above it and the composer
 * fits right below it. Moves the pet as little as possible, and shrinks the card area (down to
 * `minTray`) only if moving isn't enough. Null if even that doesn't fit; then the pet stays put
 * and the composer goes beside it.
 *
 * `want.y` is the pet's bottom edge, as in main.js computePetLayout. The pet window spans
 * from `bottom + pad - (stage + 2 pad + tray)` to `bottom + pad`.
 * @returns {{ anchor: {x,y}, tray: number } | null}
 */
function planVertical({ want, stage, workArea: a, composerHeight, tray, minTray, pad }) {
  const maxBottom = a.y + a.height - MARGIN - composerHeight - GAP;
  const minBottom = (t) => a.y + stage + pad + t;
  if (minBottom(tray) <= maxBottom) return { anchor: { x: want.x, y: clamp(want.y, minBottom(tray), maxBottom) }, tray };
  const fitted = Math.floor(maxBottom - a.y - stage - pad);
  if (fitted < minTray) return null;
  return { anchor: { x: want.x, y: maxBottom }, tray: fitted };
}

module.exports = { placeComposer, planVertical, intersects, GAP, MARGIN };
