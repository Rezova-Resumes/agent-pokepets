// Draws a Poké Ball app icon and builds assets/icon.ico (cross-platform) and assets/icon.icns (macOS).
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

function color(x, y, size = SIZE) {
  const c = size / 2;
  const dx = x - c;
  const dy = y - c;
  const d = Math.hypot(dx, dy);
  const R = size * 0.4;
  if (d > R) return null;
  const ink = [34, 34, 38];
  if (d >= R - size * 0.03) return ink;
  const button = size * 0.12;
  if (d <= button * 0.62) return [250, 250, 250];
  if (d <= button * 0.78) return [210, 210, 214];
  if (d <= button + size * 0.035) return ink;
  if (Math.abs(dy) <= size * 0.035) return ink;
  if (dy < 0) {
    const shade = 1 - (Math.max(0, dy + R) / (2 * R)) * 0.25;
    return [Math.round(227 * shade), Math.round(53 * shade), Math.round(13 * shade)];
  }
  return [244, 244, 246];
}

function renderRgba(size, ss = 2) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = ss * ss;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const col = color(x + (sx + 0.5) / ss, y + (sy + 0.5) / ss, size);
          if (col) {
            r += col[0];
            g += col[1];
            b += col[2];
            a += 1;
          }
        }
      }
      const i = (y * size + x) * 4;
      if (a) {
        rgba[i] = Math.round(r / a);
        rgba[i + 1] = Math.round(g / a);
        rgba[i + 2] = Math.round(b / a);
        rgba[i + 3] = Math.round((a / samples) * 255);
      }
    }
  }
  return rgba;
}

/** Packs PNG images into a standard Windows .ico container. */
function packIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = header.length + dir.length;
  entries.forEach(({ size, data }, idx) => {
    const base = idx * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0; // palette
    dir[base + 3] = 0; // reserved
    dir.writeUInt16LE(1, base + 4); // color planes
    dir.writeUInt16LE(32, base + 6); // bits per pixel
    dir.writeUInt32LE(data.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.data)]);
}

const assets = path.join(__dirname, "..", "assets");
const master = path.join(assets, "icon-1024.png");
fs.writeFileSync(master, png(renderRgba(SIZE, 2), SIZE));

// Multi-resolution Windows .ico (16..256px PNG-compressed entries).
const icoEntries = [16, 24, 32, 48, 64, 128, 256].map((s) => ({
  size: s,
  data: png(renderRgba(s, s <= 64 ? 4 : 2), s),
}));
fs.writeFileSync(path.join(assets, "icon.ico"), packIco(icoEntries));
console.log("Wrote assets/icon.ico");

if (process.platform === "darwin") {
  const set = path.join(assets, "icon.iconset");
  fs.mkdirSync(set, { recursive: true });
  for (const s of [16, 32, 128, 256, 512]) {
    execFileSync("sips", ["-z", String(s), String(s), master, "--out", path.join(set, `icon_${s}x${s}.png`)], { stdio: "ignore" });
    execFileSync("sips", ["-z", String(s * 2), String(s * 2), master, "--out", path.join(set, `icon_${s}x${s}@2x.png`)], { stdio: "ignore" });
  }
  execFileSync("iconutil", ["-c", "icns", set, "-o", path.join(assets, "icon.icns")]);
  fs.rmSync(set, { recursive: true });
  console.log("Wrote assets/icon.icns");
}
