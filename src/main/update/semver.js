"use strict";
// Semantic versions for releases: MAJOR.MINOR.PATCH, with -beta.N for the beta channel.

const RE = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

function parse(v) {
  const m = RE.exec(String(v).trim().replace(/^v/, ""));
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], beta: m[4] === undefined ? null : +m[4] };
}

function format(v) {
  return `${v.major}.${v.minor}.${v.patch}${v.beta === null ? "" : `-beta.${v.beta}`}`;
}

/** Orders versions; a beta sorts before its release (1.0.0-beta.2 < 1.0.0). */
function compare(a, b) {
  const x = typeof a === "string" ? parse(a) : a;
  const y = typeof b === "string" ? parse(b) : b;
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] - y[k];
  if (x.beta === y.beta) return 0;
  if (x.beta === null) return 1;
  if (y.beta === null) return -1;
  return x.beta - y.beta;
}

/**
 * The next version.
 * - "patch" | "minor" | "major": a stable release. From a beta, "patch" finishes that beta's
 *   version (1.2.0-beta.3 → 1.2.0) when the bump matches.
 * - with beta: a beta of that bump, or the next beta number when already on one
 *   (1.1.0 + minor beta → 1.2.0-beta.1; 1.2.0-beta.1 + beta → 1.2.0-beta.2).
 * - an explicit "x.y.z" or "x.y.z-beta.n", which must be newer.
 */
function next(current, bump, { beta = false } = {}) {
  const cur = parse(current);
  if (!cur) throw new Error(`package.json version ${current} isn't MAJOR.MINOR.PATCH[-beta.N]`);
  let out;
  const explicit = parse(bump);
  if (explicit) out = explicit;
  else if (!["patch", "minor", "major"].includes(bump)) throw new Error(`Use patch, minor, major or an explicit version, not "${bump}".`);
  else if (beta && cur.beta !== null && bump === "patch") out = { ...cur, beta: cur.beta + 1 };
  else {
    const base = { major: cur.major, minor: cur.minor, patch: cur.patch, beta: null };
    // A beta's version hasn't been released yet, so "patch" from a beta finishes it.
    if (!(cur.beta !== null && bump === "patch")) {
      if (bump === "major") Object.assign(base, { major: cur.major + 1, minor: 0, patch: 0 });
      if (bump === "minor") Object.assign(base, { minor: cur.minor + 1, patch: 0 });
      if (bump === "patch") base.patch = cur.patch + 1;
    }
    out = beta ? { ...base, beta: 1 } : base;
  }
  if (compare(out, cur) <= 0) throw new Error(`${format(out)} isn't newer than ${current}.`);
  return format(out);
}

module.exports = { parse, format, compare, next };
