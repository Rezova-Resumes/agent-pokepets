"use strict";
// Pixel-art magnification for PMD sheets.
// MMPX: Copyright 2020 Morgan McGuire & Mara Gagiu, MIT license.
// https://casual-effects.com/research/McGuire2021PixelArt/ (ported from the reference C code)
(function (global) {
  function luma(c) {
    const a = (c >>> 24) & 255;
    return (((c >>> 16) & 255) + ((c >>> 8) & 255) + (c & 255) + 1) * (256 - a);
  }
  const eq2 = (B, a, b) => B === a && B === b;
  const eq3 = (B, a, b, c) => B === a && B === b && B === c;
  const eq4 = (B, a, b, c, d) => B === a && B === b && B === c && B === d;
  const any3 = (B, a, b, c) => B === a || B === b || B === c;
  const none2 = (B, a, b) => B !== a && B !== b;
  const none4 = (B, a, b, c, d) => B !== a && B !== b && B !== c && B !== d;

  /** 2× MMPX. src: Uint32Array of w*h pixels (RGBA bytes, little-endian). */
  function mmpx2x(src, w, h) {
    const dst = new Uint32Array(w * h * 4);
    const mx = w - 1;
    const my = h - 1;
    const at = (x, y) => src[(y < 0 ? 0 : y > my ? my : y) * w + (x < 0 ? 0 : x > mx ? mx : x)];
    const dw = w * 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const A = at(x - 1, y - 1), B = at(x, y - 1), C = at(x + 1, y - 1);
        const D = at(x - 1, y), E = at(x, y), F = at(x + 1, y);
        const G = at(x - 1, y + 1), H = at(x, y + 1), I = at(x + 1, y + 1);
        let J = E, K = E, L = E, M = E;
        if (A !== E || B !== E || C !== E || D !== E || F !== E || G !== E || H !== E || I !== E) {
          const P = at(x, y - 2), S = at(x, y + 2), Q = at(x - 2, y), R = at(x + 2, y);
          const Bl = luma(B), Dl = luma(D), El = luma(E), Fl = luma(F), Hl = luma(H);
          // 1:1 slope rules
          if (D === B && D !== H && D !== F && (El >= Dl || E === A) && any3(E, A, C, G) && (El < Dl || A !== D || E !== P || E !== Q)) J = D;
          if (B === F && B !== D && B !== H && (El >= Bl || E === C) && any3(E, A, C, I) && (El < Bl || C !== B || E !== P || E !== R)) K = B;
          if (H === D && H !== F && H !== B && (El >= Hl || E === G) && any3(E, A, G, I) && (El < Hl || G !== H || E !== S || E !== Q)) L = H;
          if (F === H && F !== B && F !== D && (El >= Fl || E === I) && any3(E, C, G, I) && (El < Fl || I !== H || E !== R || E !== S)) M = F;
          // Intersection rules
          if (E !== F && eq4(E, C, I, D, Q) && eq2(F, B, H) && F !== at(x + 3, y)) K = M = F;
          if (E !== D && eq4(E, A, G, F, R) && eq2(D, B, H) && D !== at(x - 3, y)) J = L = D;
          if (E !== H && eq4(E, G, I, B, P) && eq2(H, D, F) && H !== at(x, y + 3)) L = M = H;
          if (E !== B && eq4(E, A, C, H, S) && eq2(B, D, F) && B !== at(x, y - 3)) J = K = B;
          if (Bl < El && eq4(E, G, H, I, S) && none4(E, A, D, C, F)) J = K = B;
          if (Hl < El && eq4(E, A, B, C, P) && none4(E, D, G, I, F)) L = M = H;
          if (Fl < El && eq4(E, A, D, G, Q) && none4(E, B, C, I, H)) K = M = F;
          if (Dl < El && eq4(E, C, F, I, R) && none4(E, B, A, G, H)) J = L = D;
          // 2:1 slope rules
          if (H !== B) {
            if (H !== A && H !== E && H !== C) {
              if (eq3(H, G, F, R) && none2(H, D, at(x + 2, y - 1))) L = M;
              if (eq3(H, I, D, Q) && none2(H, F, at(x - 2, y - 1))) M = L;
            }
            if (B !== I && B !== G && B !== E) {
              if (eq3(B, A, F, R) && none2(B, D, at(x + 2, y + 1))) J = K;
              if (eq3(B, C, D, Q) && none2(B, F, at(x - 2, y + 1))) K = J;
            }
          }
          if (F !== D) {
            if (D !== I && D !== E && D !== C) {
              if (eq3(D, A, H, S) && none2(D, B, at(x + 1, y + 2))) J = L;
              if (eq3(D, G, B, P) && none2(D, H, at(x + 1, y - 2))) L = J;
            }
            if (F !== E && F !== A && F !== G) {
              if (eq3(F, C, H, S) && none2(F, B, at(x - 1, y + 2))) K = M;
              if (eq3(F, I, B, P) && none2(F, H, at(x - 1, y - 2))) M = K;
            }
          }
        }
        const o = y * 2 * dw + x * 2;
        dst[o] = J;
        dst[o + 1] = K;
        dst[o + dw] = L;
        dst[o + dw + 1] = M;
      }
    }
    return dst;
  }

  /** 2× EPX / Scale2x. */
  function epx2x(src, w, h) {
    const dst = new Uint32Array(w * h * 4);
    const at = (x, y) => src[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
    const dw = w * 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const B = at(x, y - 1), D = at(x - 1, y), E = at(x, y), F = at(x + 1, y), H = at(x, y + 1);
        const o = y * 2 * dw + x * 2;
        dst[o] = D === B && B !== F && D !== H ? D : E;
        dst[o + 1] = B === F && B !== D && F !== H ? F : E;
        dst[o + dw] = D === H && D !== B && H !== F ? D : E;
        dst[o + dw + 1] = H === F && D !== H && B !== F ? F : E;
      }
    }
    return dst;
  }

  /** Applies a 2× filter `passes` times. Returns { data, w, h }. */
  function upscale(pixels, w, h, passes, fn = mmpx2x) {
    let data = pixels;
    for (let i = 0; i < passes; i++) {
      data = fn(data, w, h);
      w *= 2;
      h *= 2;
    }
    return { data, w, h };
  }

  const api = { mmpx2x, epx2x, upscale };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else global.PixelUpscale = api;
})(typeof window !== "undefined" ? window : globalThis);
