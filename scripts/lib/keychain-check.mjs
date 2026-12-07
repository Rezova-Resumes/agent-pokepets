// Keychain bookkeeping for scripts/verify-keychain.mjs: reading item attributes and removing only
// the items a run created. `security` is reached through an injectable runner, so tests drive all
// of this with a fake and never touch the real Keychain.
//
// Safety rules:
// - Attributes only. Never -w or -g, so a secret is never read and no prompt is shown.
// - "Not found" (exit 44) is the only failure that means "no item". Any other failure throws, so a
//   broken lookup can't pass for "absent" and get an item treated as created by this run.
// - Cleanup only considers the Dev and Test items, never the installed app's item. It deletes one
//   only if it was absent before the run and present after, and only by service, account and
//   keychain together.
// - Every error is returned or thrown, never dropped. The caller reports them and fails the run.

import { spawnSync } from "node:child_process";

export const ITEMS = Object.freeze({
  prod: "Agent PokePets Safe Storage",
  dev: "Agent PokePets Dev Safe Storage",
  test: "Agent PokePets Test Safe Storage",
});
/** The only items cleanup may ever remove. The installed app's item isn't one of them. */
export const CLEANABLE = Object.freeze(["dev", "test"]);
const NOT_FOUND = 44; // errSecItemNotFound

/** Runs `security` and returns { status, stdout, stderr }. Throws if it couldn't be started. */
export function runSecurity(args) {
  const r = spawnSync("security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) throw new Error(`couldn't run security: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Parses `security find-generic-password` output (attributes only). */
export function parseItem(out) {
  const lines = out.split("\n");
  const line = (k) => lines.find((l) => l.includes(`"${k}"<`)) ?? "";
  const blob = (k) => /<blob>="([^"]*)"/.exec(line(k))?.[1] ?? null;
  const date = (k) => /<timedate>=0x[0-9A-F]+\s+"([^"\\]+)/.exec(line(k))?.[1] ?? null;
  const keychain = /^keychain: "([^"]+)"/m.exec(out)?.[1] ?? null;
  return { keychain, service: blob("svce"), account: blob("acct"), created: date("cdat"), modified: date("mdat") };
}

/** The item's attributes, or null if there is none. Throws on any other `security` failure. */
export function itemInfo(service, { run = runSecurity } = {}) {
  const r = run(["find-generic-password", "-s", service]);
  if (r.status === NOT_FOUND) return null;
  if (r.status !== 0) throw new Error(`security couldn't look up "${service}" (exit ${r.status}): ${r.stderr.trim() || "no message"}`);
  const info = parseItem(r.stdout);
  if (info.service !== service) throw new Error(`security returned an unexpected item for "${service}": ${JSON.stringify(info)}`);
  return info;
}

/** { prod, dev, test } → attributes or null. Throws if any lookup fails. */
export function snapshot({ run = runSecurity } = {}) {
  return Object.fromEntries(Object.entries(ITEMS).map(([k, s]) => [k, itemInfo(s, { run })]));
}

/** The cleanable items absent in `before` and present in `after`. */
export function createdItems(before, after) {
  return CLEANABLE.filter((k) => !before[k] && after[k]).map((k) => ({ key: k, ...after[k] }));
}

/**
 * Deletes the Dev and Test items this run created. Never throws; returns
 * { after, removed, errors }. `after` is null if the lookup failed, in which case nothing is deleted.
 */
export function cleanupCreated(before, { run = runSecurity, log = console.log } = {}) {
  const errors = [];
  const removed = [];
  let after;
  try {
    after = snapshot({ run });
  } catch (err) {
    errors.push(new Error(`Keychain cleanup skipped, couldn't read the items: ${err.message}`, { cause: err }));
    return { after: null, removed, errors };
  }
  for (const it of createdItems(before, after)) {
    const service = ITEMS[it.key];
    if (!it.account || !it.keychain) {
      errors.push(new Error(`left "${service}" in place: its account or keychain couldn't be read (${JSON.stringify(it)})`));
      continue;
    }
    try {
      const r = run(["delete-generic-password", "-s", service, "-a", it.account, it.keychain]);
      if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr.trim() || "no message"}`);
      if (itemInfo(service, { run })) throw new Error("it's still there after deleting");
      removed.push(service);
      log(`✔ removed the ${service} item this run created`);
    } catch (err) {
      errors.push(new Error(`couldn't remove "${service}" (account "${it.account}"): ${err.message}`, { cause: err }));
    }
  }
  return { after, removed, errors };
}

/**
 * Snapshots the items, runs `experiment({ before })`, then always runs `teardown` (stop the app
 * processes) and the Keychain cleanup, even if the experiment threw. If the first snapshot fails,
 * nothing runs. Resolves with { before, result, cleanup, errors }; every error from the
 * experiment, teardown and cleanup is in `errors`.
 */
export async function withKeychainCleanup({ experiment, teardown = async () => {}, run = runSecurity, log = console.log }) {
  const before = snapshot({ run });
  const errors = [];
  let result;
  try {
    result = await experiment({ before });
  } catch (err) {
    errors.push(err);
  }
  try {
    await teardown();
  } catch (err) {
    errors.push(new Error(`teardown failed: ${err?.message ?? err}`, { cause: err }));
  }
  const cleanup = cleanupCreated(before, { run, log });
  errors.push(...cleanup.errors);
  return { before, result, cleanup, errors };
}
