"use strict";
const fs = require("node:fs");
const path = require("node:path");
// Draws the tray Poké Ball: an alpha-only template image on macOS, and a multi-resolution
// full-color Poké Ball on Windows (where template images aren't supported and pure black
// would vanish on dark taskbars).

const WIN_ICON_PATH = path.join(__dirname, "..", "..", "assets", "icon.ico");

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

function pokeballColor(size, x, y) {
  const c = size / 2;
  const R = size * 0.46;
  const dx = x - c;
  const dy = y - c;
  const d = Math.hypot(dx, dy);
  if (d > R) return null;
  const stroke = size * 0.075;
  const band = size * 0.055;
  const button = size * 0.17;
  const ink = [32, 32, 36]; // R, G, B
  if (d >= R - stroke) return ink;
  if (d <= button * 0.65) return [250, 250, 252];
  if (d <= button + stroke) return ink;
  if (Math.abs(dy) <= band) return ink;
  return dy < 0 ? [227, 53, 13] : [244, 244, 248];
}

/** Returns a BGRA bitmap with 4×4 supersampling (alpha-only, for macOS template images). */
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

/** Returns a full-color BGRA bitmap with 4×4 supersampling (for Windows system tray). */
function colorPokeballBitmap(size) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const col = pokeballColor(size, x + (sx + 0.5) / ss, y + (sy + 0.5) / ss);
          if (col) {
            r += col[0];
            g += col[1];
            b += col[2];
            a += 1;
          }
        }
      }
      if (a) {
        const i = (y * size + x) * 4;
        // Electron createFromBitmap expects premultiplied BGRA on Windows/macOS.
        const alpha = a / (ss * ss);
        buf[i] = Math.round((b / a) * alpha);
        buf[i + 1] = Math.round((g / a) * alpha);
        buf[i + 2] = Math.round((r / a) * alpha);
        buf[i + 3] = Math.round(alpha * 255);
      }
    }
  }
  return buf;
}

function trayImage(nativeImage, { platform = process.platform, icoPath = WIN_ICON_PATH } = {}) {
  if (platform === "darwin") {
    const img = nativeImage.createFromBitmap(pokeballBitmap(36), { width: 36, height: 36, scaleFactor: 2 });
    img.setTemplateImage(true);
    return img;
  }
  if (platform === "win32" && typeof nativeImage.createFromPath === "function" && fs.existsSync(icoPath)) {
    const img = nativeImage.createFromPath(icoPath);
    if (img && (!img.isEmpty || !img.isEmpty())) return img;
  }
  return nativeImage.createFromBitmap(colorPokeballBitmap(32), { width: 32, height: 32 });
}

module.exports = { trayImage, pokeballBitmap, colorPokeballBitmap };
