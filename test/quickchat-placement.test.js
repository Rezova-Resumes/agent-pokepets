"use strict";
// Composer placement against the pet window's real layout rules, at every screen edge, all pet
// sizes and several display arrangements.

const test = require("node:test");
const assert = require("node:assert/strict");
const { placeComposer, intersects, MARGIN } = require("../src/main/quickchat/placement");

// Mirrors main.js computePetLayout: a 340-wide window, cards above the pet (below near the top).
const PET_STAGE = { small: 150, medium: 196, large: 240 };
const PET_WIN_W = 340;
const PET_PAD = 8;
const TRAY_SPACE = 360;
function petLayout(anchor, size, a) {
  const stage = PET_STAGE[size];
  const h = stage + PET_PAD * 2 + TRAY_SPACE;
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const ax = clamp(anchor.x, a.x + stage / 2, a.x + a.width - stage / 2);
  const ay = clamp(anchor.y, a.y + stage + PET_PAD, a.y + a.height);
  const placement = ay - (h - PET_PAD) >= a.y ? "above" : "below";
  const x = Math.round(clamp(ax - PET_WIN_W / 2, a.x, a.x + a.width - PET_WIN_W));
  const y = Math.round(placement === "above" ? ay + PET_PAD - h : ay - stage - PET_PAD);
  const pet = { x: ax - stage / 2, y: placement === "above" ? y + h - PET_PAD - stage : y + PET_PAD, width: stage, height: stage };
  const cards = placement === "above" ? { x, y, width: PET_WIN_W, height: pet.y - y } : { x, y: pet.y + stage, width: PET_WIN_W, height: y + h - (pet.y + stage) };
  return { pet, cards, placement };
}

const DISPLAYS = {
  // MacBook-style: menu bar 25, Dock at the bottom.
  laptop: { x: 0, y: 25, width: 1512, height: 870 },
  // A second display to the left, taller, at negative coordinates.
  leftTall: { x: -1080, y: -500, width: 1080, height: 1895 },
  // A small display above the main one.
  above: { x: 200, y: -768, width: 1024, height: 743 },
};
const SIZES = [
  { width: 380, height: 116 }, // collapsed
  { width: 380, height: 360 }, // advanced section and a menu open
];

const within = (r, a) => r.x >= a.x + MARGIN - 1 && r.y >= a.y + MARGIN - 1 && r.x + r.width <= a.x + a.width - MARGIN + 1 && r.y + r.height <= a.y + a.height - MARGIN + 1;

test("at every edge, size and display: inside the usable area, never over the pet or its cards", () => {
  let count = 0;
  for (const [name, a] of Object.entries(DISPLAYS)) {
    const xs = [a.x, a.x + a.width * 0.25, a.x + a.width / 2, a.x + a.width * 0.75, a.x + a.width];
    const ys = [a.y, a.y + a.height * 0.3, a.y + a.height / 2, a.y + a.height * 0.8, a.y + a.height];
    for (const petSize of Object.keys(PET_STAGE)) {
      for (const x of xs) {
        for (const y of ys) {
          const { pet, cards } = petLayout({ x, y }, petSize, a);
          for (const size of SIZES) {
            const p = placeComposer({ pet, cards, workArea: a, size });
            const r = { x: p.x, y: p.y, ...size };
            const where = `${name} ${petSize} pet at (${Math.round(x)},${Math.round(y)}) ${size.height}px tall → ${p.side}`;
            assert.ok(within(r, a), `${where}: outside the usable area`);
            if (p.fits) {
              assert.ok(!intersects(r, cards), `${where}: covers the cards`);
              assert.ok(!intersects(r, pet), `${where}: covers the pet`);
            }
            count++;
          }
        }
      }
    }
  }
  assert.ok(count > 400);
});

test("below the pet, centered on it, when there's room", () => {
  const a = DISPLAYS.laptop;
  const { pet, cards } = petLayout({ x: 756, y: 640 }, "medium", a);
  const p = placeComposer({ pet, cards, workArea: a, size: SIZES[0] });
  assert.equal(p.side, "below");
  assert.equal(p.x + 190, Math.round(pet.x + pet.width / 2), "centered");
  assert.equal(p.y, pet.y + pet.height + 4, "just under the pet");
  assert.equal(p.pointer, 190);
});

test("at the screen bottom (the default spot), beside the pet rather than over the cards", () => {
  const a = DISPLAYS.laptop;
  const { pet, cards } = petLayout({ x: a.x + a.width - 110, y: a.y + a.height - 16 }, "medium", a);
  const p = placeComposer({ pet, cards, workArea: a, size: SIZES[0] });
  assert.equal(p.side, "left");
  assert.ok(p.x + 380 <= pet.x, "left of the pet");
  // The pointer is at the pet's middle.
  assert.equal(p.y + p.pointer, Math.round(pet.y + pet.height / 2));
  // At the bottom-left corner it goes to the right.
  const l = petLayout({ x: a.x + 40, y: a.y + a.height }, "medium", a);
  assert.equal(placeComposer({ pet: l.pet, cards: l.cards, workArea: a, size: SIZES[0] }).side, "right");
});

test("near the screen edges below the pet, it slides sideways and keeps pointing at the pet", () => {
  const a = DISPLAYS.laptop;
  const { pet, cards } = petLayout({ x: a.x + a.width - 20, y: 640 }, "small", a);
  const p = placeComposer({ pet, cards, workArea: a, size: SIZES[0] });
  assert.equal(p.side, "below");
  assert.equal(p.x, a.x + a.width - MARGIN - 380);
  assert.ok(p.pointer > 190, "pointer moved toward the pet");
});

test("cards below the pet near the top: the composer avoids them", () => {
  const a = DISPLAYS.laptop;
  const { pet, cards, placement } = petLayout({ x: 756, y: a.y + 210 }, "medium", a);
  assert.equal(placement, "below");
  const p = placeComposer({ pet, cards, workArea: a, size: SIZES[0] });
  assert.notEqual(p.side, "below");
  assert.ok(!intersects({ x: p.x, y: p.y, ...SIZES[0] }, cards));
});

test("growing keeps its side when it still fits, so it doesn't jump while you type", () => {
  const a = DISPLAYS.laptop;
  const { pet } = petLayout({ x: 756, y: 400 }, "medium", a);
  const tall = { width: 380, height: 300 };
  assert.equal(placeComposer({ pet, cards: null, workArea: a, size: tall }).side, "below");
  assert.equal(placeComposer({ pet, cards: null, workArea: a, size: tall, prefer: "left" }).side, "left");
});
