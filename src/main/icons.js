"use strict";
// Draws the menu-bar Poké Ball as a macOS template image (alpha only), 18pt at 2x.

function pokeballAlpha(size, x, y) {
  const c = size / 2;
  const R = size * 0.46;
  const dx = x - c;
  const dy = y - c;
  const d = Math.hypot(dx, dy);
  if (d > R) return 0;
  const stroke = size * 0.075;
  const band = size * 0.06;
  const button = size * 0.17;
  if (d <= button * 0.55) return 1; // button core
  if (d <= button) return 0; // gap around the button
  if (d <= button + stroke) return 1; // button ring
  if (d >= R - stroke) return 1; // outline
  if (Math.abs(dy) <= band) return 1; // middle band
  return dy < 0 ? 1 : 0; // filled top half
}

/** Returns a BGRA bitmap with 4×4 supersampling. */
function pokeballBitmap(size) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let a = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) a += pokeballAlpha(size, x + (sx + 0.5) / ss, y + (sy + 0.5) / ss);
      const i = (y * size + x) * 4;
      buf[i + 3] = Math.round((a / (ss * ss)) * 255);
    }
  }
  return buf;
}

function trayImage(nativeImage) {
  const img = nativeImage.createFromBitmap(pokeballBitmap(36), { width: 36, height: 36, scaleFactor: 2 });
  img.setTemplateImage(true);
  return img;
}

module.exports = { trayImage, pokeballBitmap };
