// An original pixel meadow in the spirit of the handheld openings: Ruby/Sapphire/Emerald's
// dewy plants and mountain horizon, Gold/Silver's forest, Crystal's tall-grass run. No
// characters; the focal point is a patch of tall grass that rustles, the same cue the app
// gives before a wild encounter. 320 × 180 logical pixels, drawn on the pixel grid.
const colors = {
  Day: {
    sky: ['2a62c8', '3a7cdf', '519aec', '72b6f2', '98cff5', 'c2e6f4'], sun: 'fff6c2', halo: 'd6eef6', at: [262, 44, 10],
    cloud: 'ffffff', cloudShade: 'c4dbef', far: '86a8d6', farLight: 'a9c4e6', near: '5b86bb', nearLight: '7aa1cf',
    forest: '2c7550', forestLight: '479757', forestDark: '1d5940', meadow: '58b558', meadowLight: '7ccd68',
    grassDark: '1b6a3a', grass: '2e8d45', grassLight: '68c95a', tip: 'b6ee7a', ink: '0d2618', shade: '2a568a', star: null,
  },
  Dusk: {
    sky: ['351b58', '622869', '9c3768', 'd8545a', 'f48650', 'ffc067'], sun: 'ffe28c', halo: 'ffad6c', at: [226, 90, 19],
    cloud: 'ffae98', cloudShade: 'bf6478', far: '7a3f72', farLight: '9a5278', near: '552c62', nearLight: '6e3a6c',
    forest: '3a2948', forestLight: '573a56', forestDark: '2a1c3a', meadow: '6e6236', meadowLight: '978444',
    grassDark: '2a3628', grass: '45562f', grassLight: '83863a', tip: 'e6be5e', ink: '22122b', shade: '5a2462', star: 'ffe8c0',
  },
  Dawn: {
    sky: ['3a88a6', '5fb0bf', '8ccbc0', 'bfe0b6', 'e6ecae', 'fff4c6'], sun: 'fffbe0', halo: 'f4f2bc', at: [64, 74, 12],
    cloud: 'ffffff', cloudShade: 'd4e6cc', far: '93bcac', farLight: 'b4d4bc', near: '6c9e8c', nearLight: '86b49c',
    forest: '2c875a', forestLight: '4fa666', forestDark: '1d684a', meadow: '68c65e', meadowLight: '97de70',
    grassDark: '165f3d', grass: '288f4f', grassLight: '70d468', tip: 'd0f68a', ink: '0b2424', shade: '27736a', star: null,
  },
};
// On the landing page the sky and clouds are separate canvases, so the clouds can glide with
// CSS transforms between pixel steps. Without them (the GIF capture) everything is drawn here.
const canvas = document.querySelector('canvas#scene') || document.querySelector('canvas');
const skyCanvas = document.getElementById('sky'), cloudCanvas = document.getElementById('clouds');
const mainCtx = canvas.getContext('2d');
let ctx = mainCtx;
const CLOUD_SPEED = 3.2; // logical px per second
const CLOUDS = [[20, 58, 34], [120, 70, 26], [210, 54, 40], [300, 76, 22], [-60, 66, 30], [380, 60, 32]];
let palette, tick = 0, width, offset;
// What the grass patch in the middle does: 'rustle' (a run is going), 'alert' (needs you),
// 'sparkle' (ready), or null (still).
let patch = 'rustle';
let patchY = 146; // the demo lifts it above its dialogue box
// A starter peeking out of the encounter patch. Sprites load from PokeAPI as the page opens,
// the same files the app downloads on first use, so the site never hosts them.
const SPRITES = 'https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/versions/generation-v/black-white/';
let peeker = null;
let requestedSprite;
function setPeeker(id) {
  const img = new Image();
  requestedSprite = img;
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (img !== requestedSprite) return;
    // Black/White stills are 96 × 96 with padding; find the top of the Pokémon itself.
    img.top = 20;
    try {
      const c = document.createElement('canvas'); c.width = c.height = 96;
      const x = c.getContext('2d'); x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, 96, 96).data;
      for (let i = 3; i < d.length; i += 4) if (d[i]) { img.top = Math.floor(i / 4 / 96); break; }
    } catch {}
    peeker = img;
    draw(tick);
  };
  img.src = SPRITES + id + '.png';
}
/** Where the peeking Pokémon's head is, for each patch state; null when hidden. */
function peekTop(cy, sec) {
  if (!peeker) return null;
  if (patch === 'rustle') return cy - 17 - (Math.floor(sec * 0.8) % 2 ? 2 : 0); // ducking, top of the head showing
  if (patch === 'alert') return cy - 30;                           // popped up
  if (patch === 'sparkle') return cy - 30 - [0, 3, 5, 6, 5, 3, 0, 0, 0, 0][Math.floor(sec * 4) % 10]; // hopping
  return null;
}
const P = (k) => palette[k];
function box(x, y, w, h, c) { if (!c) return; ctx.fillStyle = c; ctx.fillRect(Math.round(x) + offset, Math.round(y), Math.round(w), Math.round(h)); }
function poly(c, ...pts) {
  const ys = pts.filter((_, i) => i % 2);
  for (let y = Math.min(...ys); y < Math.max(...ys); y++) {
    const cuts = [];
    for (let a = 0, b = pts.length - 2; a < pts.length; b = a, a += 2) {
      const Y = pts[a + 1], Z = pts[b + 1];
      if ((Y <= y) != (Z <= y)) cuts.push(Math.round(pts[a] + (y - Y + 0.5) * (pts[b] - pts[a]) / (Z - Y)));
    }
    cuts.sort((a, b) => a - b);
    for (let i = 0; i < cuts.length; i += 2) box(cuts[i], y, cuts[i + 1] - cuts[i], 1, c);
  }
}
function disk(x, y, r, c) { for (let i = -r; i <= r; i++) { const a = Math.round(Math.sqrt(r * r - i * i)); box(x - a, y + i, 2 * a + 1, 1, c); } }
function star(x, y, s, c) { box(x - s, y, 2 * s + 1, 1, c); box(x, y - s, 1, 2 * s + 1, c); if (s >= 3) box(x - 1, y - 1, 3, 3, c); box(x, y, 1, 1, '#ffffff'); }

const chars = {
  P: ['1111110', '1110011', '1110011', '1111111', '1111110', '1110000', '1110000', '1110000', '1110000'],
  O: ['0111110', '1110111', '1110111', '1110111', '1110111', '1110111', '1110111', '1110111', '0111110'],
  K: ['1110011', '1110111', '1111110', '1111100', '1111100', '1111110', '1110111', '1110111', '1110111'],
  E: ['111111', '111111', '111000', '111110', '111110', '111000', '111000', '111111', '111111'],
  T: ['1111111', '1111111', '0011100', '0011100', '0011100', '0011100', '0011100', '0011100', '0011100'],
  S: ['0111111', '1111111', '1110000', '1111100', '0111110', '0000111', '0000111', '1111111', '1111110'],
};
function logo() {
  const points = [];
  let left = 0;
  for (const [idx, char] of [...'POKEPETS'].entries()) {
    const bitmap = chars[char], h = idx === 0 || idx === 4 ? 24 : 20;
    for (let y = 0; y < h; y++) {
      const row = bitmap[Math.floor(y * 9 / h)];
      for (let x = 0; x < row.length * 2; x++) if (row[x >> 1] === '1') points.push([left + x + Math.round((h - y) / 5), y + 24 - h, y, h]);
    }
    left += bitmap[0].length * 2 + 3;
  }
  for (const [dx, dy, r, c] of [[0, 3, 3, P('ink')], [0, 0, 3, P('ink')], [0, 1, 2, P('shade')], [0, 0, 1, P('ink')], [0, 0, 0, null]]) {
    for (const [x, y, v, h] of points) box(160 - Math.floor(left / 2) + x + dx - r, 20 + y + dy - r, 2 * r + 1, 2 * r + 1, r ? c : v < 2 ? '#fffde0' : v < h * 0.48 ? '#ffe77e' : v < h - 2 ? '#ffbc38' : '#f47e27');
  }
}

/** A tall-grass tuft: three pointed blades with a lit left edge, leaning by `lean`. */
function tuft(x, y, s, lean, fill, lit, tip) {
  for (const [dx, hgt] of [[-0.75, 1.5], [0.75, 1.6], [0, 2.1]]) {
    const bx = x + dx * s, top = y - hgt * s, tx = bx + lean * s * 0.5;
    poly(fill, bx - s * 0.55, y, tx, top, bx + s * 0.55, y);
    box(tx, top, 1, 1, tip);
    box(Math.round((bx - s * 0.55 + tx) / 2), Math.round((y + top) / 2), 1, Math.max(1, Math.round(s * 0.5)), lit);
  }
}
function cloud(x, y, w) {
  const r = Math.round(w / 5);
  for (const [dx, dy, k] of [[0, 0, 1], [r * 1.3, -r * 0.6, 1.25], [r * 2.6, 0, 0.95], [r * 3.6, r * 0.25, 0.7]]) disk(x + dx, y + dy, Math.round(r * k), P('cloud'));
  box(x - r, y + r * 0.45, w, Math.max(1, Math.round(r * 0.55)), P('cloudShade'));
}
function draw(sec = 0) {
  tick = sec;
  const t = sec; // seconds
  palette = Object.fromEntries(Object.entries(colors[document.body.dataset.theme]).map(([k, v]) => [k, Array.isArray(v) ? (typeof v[0] === 'string' ? v.map((h) => '#' + h) : v) : v && '#' + v]));
  width = canvas.width; offset = Math.floor((width - 320) / 2);
  const L = -offset, R = width - offset;
  let seed = 911; const rnd = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2 ** 32);

  if (skyCanvas) {
    skyCanvas.height = 180;
    if (skyCanvas.width !== width) skyCanvas.width = width;
    ctx = skyCanvas.getContext('2d');
  }
  // Sky in six bands, with short streaks of the next band where they meet.
  for (let y = 0; y < 112; y++) box(L, y, width, 1, P('sky')[Math.min(5, Math.floor(y / 17))]);
  for (let i = 0; i < 120; i++) {
    const band = 1 + Math.floor(rnd() * 5), y = band * 17 - 1 - Math.floor(rnd() * 3);
    box(L + rnd() * width, y, 2 + rnd() * 14, 1, P('sky')[band]);
  }
  if (P('star')) for (let i = 0; i < 40; i++) { const x = L + rnd() * width, y = rnd() * 40; if ((i + Math.floor(sec * 1.2)) % 9 === 0) star(x, y, 1, P('star')); else box(x, y, 1, 1, P('star')); }

  // Sun and halo.
  const [sx, sy, sr] = palette.at;
  disk(sx, sy, sr + 6, P('sky')[Math.min(5, Math.floor(sy / 17) + 1)]);
  disk(sx, sy, sr + 3, P('halo'));
  disk(sx, sy, sr, P('sun'));

  // Drifting clouds: a strip twice the scene's width, slid by CSS (see moveClouds).
  if (cloudCanvas) {
    const key = document.body.dataset.theme + width;
    if (cloudCanvas.dataset.key !== key) {
      cloudCanvas.dataset.key = key;
      cloudCanvas.width = width * 2;
      const keep = offset;
      ctx = cloudCanvas.getContext('2d'); offset = 0;
      for (const copy of [-width, 0, width, 2 * width]) for (const [cx, cy, w] of CLOUDS) cloud(copy + (((cx + keep) % width) + width) % width, cy, w);
      offset = keep;
    }
    ctx = mainCtx;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  } else {
    const span = width + 120;
    for (const [cx, cy, w] of CLOUDS) cloud(L + ((((cx + offset + Math.floor(sec * CLOUD_SPEED)) % span) + span) % span) - 60, cy, w);
  }

  // Two mountain ridges, lit on the side facing the sun.
  for (const [base, a, b, f, fill, lit] of [[86, 9, 5, 0.031, P('far'), P('farLight')], [97, 6, 4, 0.052, P('near'), P('nearLight')]]) {
    let prev = null;
    for (let x = L; x < R; x++) {
      const y = Math.round(base - a * Math.sin(x * f + 1) - b * Math.sin(x * f * 2.3 + 2) - Math.abs(Math.sin(x * f * 0.5)) * 6);
      box(x, y, 1, 120 - y, fill);
      if (prev !== null && (y < prev) === (sx < x)) box(x, y, 1, 2, lit);
      prev = y;
    }
  }

  // Forest edge: rounded crowns with a lit cap.
  for (let x = L - 6; x < R + 6; x += 6 + Math.floor(rnd() * 5)) {
    const r = 5 + Math.floor(rnd() * 4), y = 104 - Math.floor(rnd() * 5);
    disk(x, y, r, P('forest'));
    disk(x - 1, y - 2, Math.max(1, r - 3), P('forestLight'));
  }
  box(L, 104, width, 10, P('forest'));
  for (let x = L; x < R; x += 3) box(x, 110 + Math.floor(rnd() * 3), 2, 4, P('forestDark'));

  // Meadow: rolling, with paler mown stripes.
  for (let x = L; x < R; x++) {
    const y = Math.round(112 + 2 * Math.sin(x * 0.045));
    box(x, y, 1, 70, P('meadow'));
  }
  for (let i = 0; i < 4; i++) for (let x = L; x < R; x += 2) box(x + (i % 2), 116 + i * 5 + Math.round(Math.sin(x * 0.03 + i) * 1.5), 1, 1, P('meadowLight'));

  // Rows of route grass, bigger toward the viewer. The middle patch is the encounter patch.
  const cx = 160, cy = patchY;
  for (let r = 0; r < 5; r++) {
    const s = 1.6 + r * 0.7, y = 119 + r * 5.5, step = Math.round(s * 4.6);
    for (let x = L - step + (r % 2) * Math.round(step / 2); x < R + step; x += step) {
      const near = Math.abs(x - cx) < 30 && y > cy - 12;
      if (near) continue;
      const lean = Math.sin(sec * 0.9 + x * 0.12 + r) * 0.35;
      tuft(x, y, s, lean, (r + Math.round(x / step)) % 3 ? P('grass') : P('grassDark'), P('grassLight'), P('tip'));
    }
  }

  // The encounter patch.
  const shake = patch === 'rustle' || patch === 'alert' ? (Math.floor(sec * 2.2) % 2 ? 1 : -1) : 0;
  const patchTuft = ([dx, dy, s]) => tuft(cx + dx, cy + dy, s, shake * 0.9 + Math.sin(sec * 0.9 + dx) * 0.2, P('grassDark'), P('grassLight'), P('tip'));
  [[-12, -6, 6], [12, -6, 6], [0, -7, 7]].forEach(patchTuft);
  const top = peekTop(cy, sec);
  if (top !== null) {
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, canvas.width, cy - 1); ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(peeker, cx - 48 + offset + (patch === 'rustle' ? shake : 0), top - peeker.top);
    ctx.restore();
  }
  [[-20, 0, 7], [20, 0, 7], [-7, 1, 8], [7, 1, 8]].forEach(patchTuft);
  if (patch === 'rustle') {
    for (let i = 0; i < 6; i++) {
      const a = sec * 1.6 + i * 1.05, rr = 9 + ((Math.floor(sec * 2.5) + i * 3) % 7);
      box(cx + Math.cos(a) * rr * 1.5, cy - 22 - Math.abs(Math.sin(a)) * rr, 2, 1, i % 2 ? P('tip') : P('grassLight'));
    }
  }
  if (patch === 'alert') {
    const by = (top !== null ? top - 19 : cy - 42) - (Math.floor(sec * 1.4) % 2);
    box(cx - 5, by, 11, 14, P('ink'));
    box(cx - 4, by + 1, 9, 12, '#ffffff');
    box(cx - 1, by + 3, 3, 5, '#e2373d');
    box(cx - 1, by + 10, 3, 2, '#e2373d');
    box(cx - 1, by + 14, 3, 1, P('ink'));
    box(cx, by + 15, 1, 1, P('ink'));
  }
  if (patch === 'sparkle') {
    for (const [dx, dy, ph] of [[-20, -18, 0], [18, -22, 2], [2, -30, 4], [-6, -12, 1], [24, -8, 3]]) {
      const s = (Math.floor(sec * 2.2) + ph) % 5; if (s < 4) star(cx + dx, cy + dy - 8, s < 2 ? 1 : 2, P('sun'));
    }
  }

  // Foreground: a dark band of blades framing the scene, taller at the edges.
  box(L, 148, width, 32, P('ink'));
  for (let x = L - 4; x < R + 4; x += 2) {
    const edge = Math.min(1, Math.max(0, (Math.abs(x - 160) - 70) / 110));
    const h = 3 + rnd() * 5 + edge * (20 + rnd() * 18);
    const lean = Math.sin(sec * 0.7 + x * 0.08) * (1 + edge * 2);
    poly(P('ink'), x - 2, 149, x + lean, 149 - h, x + 2, 149);
  }
  // Dew catching the light on the tallest blades.
  for (const [x, ph] of [[L + 14, 0], [L + 33, 5], [R - 20, 3]]) if ((Math.floor(sec * 1.5) + ph) % 10 < 6) { box(x, 128 + ((Math.floor(sec * 1.5) + ph) % 10 > 3 ? 1 : 0), 2, 2, P('halo')); box(x, 128, 1, 1, '#ffffff'); }
  for (let i = 0; i < 30; i++) { const x = L + rnd() * width, y = 152 + rnd() * 26; if (Math.abs(x - 160) > 95) box(x, y, 1, 1, P('grass')); }

  if (!document.body.classList.contains("demo")) logo();
}

/** Slides the cloud strip smoothly; call every animation frame on the landing page. */
function moveClouds(sec) {
  if (!cloudCanvas) return;
  const scale = canvas.getBoundingClientRect().width / canvas.width;
  const loop = canvas.width * scale;
  cloudCanvas.style.transform = `translate3d(${-Math.round((sec * CLOUD_SPEED * scale) % loop)}px,0,0)`;
}
