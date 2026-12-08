"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../scripts/lib/semver.mjs");

test("stable bumps", async () => {
  const { next } = await load();
  assert.equal(next("0.1.0", "patch"), "0.1.1");
  assert.equal(next("0.1.9", "minor"), "0.2.0");
  assert.equal(next("0.9.3", "major"), "1.0.0");
  assert.equal(next("0.1.0", "0.3.0"), "0.3.0");
});

test("beta channel", async () => {
  const { next } = await load();
  assert.equal(next("0.1.0", "minor", { beta: true }), "0.2.0-beta.1");
  assert.equal(next("0.2.0-beta.1", "patch", { beta: true }), "0.2.0-beta.2"); // next beta
  assert.equal(next("0.2.0-beta.2", "patch"), "0.2.0"); // finish the beta
  assert.equal(next("0.2.0-beta.2", "minor"), "0.3.0");
  assert.equal(next("0.2.0-beta.2", "0.2.0-beta.5"), "0.2.0-beta.5");
});

test("refuses older, equal and malformed versions", async () => {
  const { next } = await load();
  assert.throws(() => next("0.2.0", "0.1.9"), /isn't newer/);
  assert.throws(() => next("0.2.0", "0.2.0"), /isn't newer/);
  assert.throws(() => next("0.2.0", "0.2.0-beta.1"), /isn't newer/); // a beta sorts before its release
  assert.throws(() => next("0.2.0", "huge"), /Use patch, minor, major/);
  assert.throws(() => next("0.2", "patch"), /isn't MAJOR.MINOR.PATCH/);
  assert.throws(() => next("0.2.0", "0.3.0-rc.1"), /Use patch, minor, major/);
});

test("ordering", async () => {
  const { compare } = await load();
  const sorted = ["1.0.0", "0.2.0-beta.2", "0.2.0", "0.2.0-beta.10", "0.1.1"].sort(compare);
  assert.deepEqual(sorted, ["0.1.1", "0.2.0-beta.2", "0.2.0-beta.10", "0.2.0", "1.0.0"]);
});
