// Draws a Poké Ball app icon and builds assets/icon.icns with sips + iconutil (macOS).
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { execFileSync } = require("node:child_process");

const SIZE = 1024;

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function color(x, y) {
  const c = SIZE / 2;
  const dx = x - c;
  const dy = y - c;
  const d = Math.hypot(dx, dy);
  const R = SIZE * 0.4;
  if (d > R) return null;
  const ink = [34, 34, 38];
  if (d >= R - SIZE * 0.03) return ink;
  const button = SIZE * 0.12;
  if (d <= button * 0.62) return [250, 250, 250];
  if (d <= button * 0.78) return [210, 210, 214];
  if (d <= button + SIZE * 0.035) return ink;
  if (Math.abs(dy) <= SIZE * 0.035) return ink;
  if (dy < 0) {
    const shade = 1 - Math.max(0, dy + R) / (2 * R) * 0.25;
    return [Math.round(227 * shade), Math.round(53 * shade), Math.round(13 * shade)];
  }
  return [244, 244, 246];
}

const rgba = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    // 2×2 supersampling
    let r = 0, g = 0, b = 0, a = 0;
    for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      const col = color(x + ox, y + oy);
      if (col) {
        r += col[0];
        g += col[1];
        b += col[2];
        a += 1;
      }
    }
    const i = (y * SIZE + x) * 4;
    if (a) {
      rgba[i] = r / a;
      rgba[i + 1] = g / a;
      rgba[i + 2] = b / a;
      rgba[i + 3] = (a / 4) * 255;
    }
  }
}

const assets = path.join(__dirname, "..", "assets");
const set = path.join(assets, "icon.iconset");
fs.mkdirSync(set, { recursive: true });
const master = path.join(assets, "icon-1024.png");
fs.writeFileSync(master, png(rgba, SIZE));
for (const s of [16, 32, 128, 256, 512]) {
  execFileSync("sips", ["-z", String(s), String(s), master, "--out", path.join(set, `icon_${s}x${s}.png`)], { stdio: "ignore" });
  execFileSync("sips", ["-z", String(s * 2), String(s * 2), master, "--out", path.join(set, `icon_${s}x${s}@2x.png`)], { stdio: "ignore" });
}
execFileSync("iconutil", ["-c", "icns", set, "-o", path.join(assets, "icon.icns")]);
fs.rmSync(set, { recursive: true });
console.log("Wrote assets/icon.icns");
