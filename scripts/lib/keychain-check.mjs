// Keychain bookkeeping for scripts/verify-keychain.mjs: reading item attributes, proving which
// items a run created, and removing only those. `security` is reached through an injectable
// runner, so tests drive all of this with a fake and never touch the real Keychain.
//
// Safety rules:
// - Attributes only. Never -w or -g, so a secret is never read and no prompt is shown.
// - "Not found" (exit 44) is the only failure that means "no item". Any other failure throws, so a
//   broken lookup can't pass for "absent".
// - Before a profile encrypts anything, it must be the expected throwaway profile
//   (validateProfile). Otherwise the run stops before it touches the Keychain.
// - Absent before the run and present after isn't proof that the run made an item, because
//   something else could have created it meanwhile. An item counts as the run's own only if it
//   was claimed in the ledger. A claim needs all of these:
//   - the item was absent at the start of the run and right before that profile was first started,
//     and present right after its first encrypt call;
//   - its account and keychain are the ones that profile's Electron build uses;
//   - its creation time falls inside that window (Electron may create it at startup or on the
//     first encrypt).
//   At cleanup the item must still match the claim exactly (account, keychain, created, modified).
//   Anything else is left in place and reported, never deleted.
// - Cleanup only considers the Dev and Test items, never the installed app's item. It deletes by
//   service, account and keychain together.
// - If stopping the app processes failed, nothing is deleted (a live app could still be using or
//   recreating the item). The remaining items are reported instead.
// - Every error is returned or thrown, never dropped. The caller reports them and fails the run.

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";

export const ITEMS = Object.freeze({
  prod: "Agent PokePets Safe Storage",
  dev: "Agent PokePets Dev Safe Storage",
  test: "Agent PokePets Test Safe Storage",
});
/** The only items cleanup may ever remove. The installed app's item isn't one of them. */
export const CLEANABLE = Object.freeze(["dev", "test"]);
/** Electron names its item "<app name> Safe Storage" with account "<app name> Key". */
export const accountFor = (key) => ITEMS[key].replace(/ Safe Storage$/, " Key");
const NOT_FOUND = 44; // errSecItemNotFound
const CREDENTIAL_PREFIX = "com.osirispatience.agent-pokepets";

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

/** Milliseconds for a Keychain timestamp like "20261207205911Z" (UTC, whole seconds), or NaN. */
export function parseKeychainDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s ?? "");
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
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

/**
 * Throws unless `profile` (from window.pokepets.state()) is the expected throwaway profile:
 * a custom data folder inside `root`, the expected app name and dev flag, no hooks or login item,
 * and the per-folder credential namespace. Call it before any encrypt.
 */
export function validateProfile(profile, { appName, dev, dataDir, root }) {
  const problems = [];
  const isObj = profile !== null && typeof profile === "object";
  if (!isObj) throw new Error(`the app reported no profile (${JSON.stringify(profile)}), so nothing was encrypted`);
  const inside = (p) => typeof p === "string" && !path.relative(root, p).startsWith("..") && !path.isAbsolute(path.relative(root, p)) && path.relative(root, p) !== "";
  if (profile.kind !== "custom") problems.push(`kind is ${JSON.stringify(profile.kind)}, not "custom"`);
  if (profile.appName !== appName) problems.push(`app name is ${JSON.stringify(profile.appName)}, not ${JSON.stringify(appName)}`);
  if (profile.dev !== dev) problems.push(`dev is ${JSON.stringify(profile.dev)}, not ${dev}`);
  if (profile.dataDir !== dataDir) problems.push(`data folder is ${JSON.stringify(profile.dataDir)}, not ${JSON.stringify(dataDir)}`);
  if (!inside(profile.dataDir)) problems.push(`data folder ${JSON.stringify(profile.dataDir)} isn't inside ${root}`);
  if (typeof profile.dataDir === "string" && profile.appDir !== path.join(profile.dataDir, "app-dir")) problems.push(`app folder is ${JSON.stringify(profile.appDir)}, not inside the data folder`);
  if (profile.manageHooks !== false) problems.push("it would manage the agents' hooks");
  if (profile.manageLoginItem !== false) problems.push("it would manage the login item");
  const service = typeof profile.dataDir === "string" ? `${CREDENTIAL_PREFIX}.test.${crypto.createHash("sha256").update(profile.dataDir).digest("hex").slice(0, 16)}` : null;
  if (profile.credentialService !== service) problems.push(`credential namespace is ${JSON.stringify(profile.credentialService)}, not the throwaway one`);
  if (problems.length) throw new Error(`not the expected throwaway ${appName} profile, so nothing was encrypted: ${problems.join("; ")}`);
}

/**
 * Records which items this run provably created. `keychain` is the keychain Electron writes to
 * (the login keychain). observe() is called around a profile's first launch and first encrypt.
 */
export function createLedger({ keychain }) {
  const claims = new Map(); // key → item attributes at creation
  return {
    claims,
    /** Returns { claim } or { reason } (why the item isn't provably this run's). */
    observe(key, { runBefore, pre, post, startedAt, finishedAt }) {
      const service = ITEMS[key];
      const no = (reason) => ({ reason: `"${service}" isn't provably from this run: ${reason}` });
      if (!CLEANABLE.includes(key)) return no("only the Dev and Test items can be claimed");
      if (claims.has(key)) return no("it was already claimed");
      if (runBefore) return no("it existed before the run");
      if (pre) return no("it existed before this profile was first started");
      if (!post) return no("this profile's first launch and encrypt didn't create it");
      if (post.service !== service) return no(`unexpected service ${JSON.stringify(post.service)}`);
      if (post.account !== accountFor(key)) return no(`unexpected account ${JSON.stringify(post.account)}`);
      if (post.keychain !== keychain) return no(`it's in ${JSON.stringify(post.keychain)}, not ${keychain}`);
      const created = parseKeychainDate(post.created);
      const from = Math.floor(startedAt / 1000) * 1000;
      const to = Math.ceil(finishedAt / 1000) * 1000;
      if (!(created >= from && created <= to)) return no(`created ${post.created}, outside this profile's first launch and encrypt (${new Date(from).toISOString()} to ${new Date(to).toISOString()})`);
      if (post.modified !== post.created) return no("it was modified after it was created");
      const claim = { ...post };
      claims.set(key, claim);
      return { claim };
    },
  };
}

const sameItem = (a, b) => ["service", "account", "keychain", "created", "modified"].every((k) => a?.[k] === b?.[k]);

/**
 * Deletes the Dev and Test items this run provably created. Never throws; returns
 * { after, removed, remaining, errors }. `remaining` lists items present now but absent at the start
 * that were left in place, each with the reason. With `skipReason`, nothing is deleted and every
 * such item is listed. `after` is null if the lookup failed, in which case nothing is deleted.
 */
export function cleanupOwned(before, ledger, { run = runSecurity, log = console.log, skipReason = null } = {}) {
  const errors = [];
  const removed = [];
  const remaining = [];
  let after;
  try {
    after = snapshot({ run });
  } catch (err) {
    errors.push(new Error(`Keychain cleanup skipped, couldn't read the items: ${err.message}`, { cause: err }));
    return { after: null, removed, remaining, errors };
  }
  for (const key of CLEANABLE) {
    const it = after[key];
    const service = ITEMS[key];
    if (!it || before[key]) continue; // absent now, or there before the run: never ours to delete
    const leave = (reason) => remaining.push({ service, account: it.account, keychain: it.keychain, created: it.created, reason });
    if (skipReason) {
      leave(skipReason);
      continue;
    }
    const claim = ledger?.claims.get(key);
    if (!claim) {
      leave("this run didn't establish that it created it");
      continue;
    }
    if (!sameItem(claim, it)) {
      leave(`it changed since this run created it (now ${JSON.stringify(it)})`);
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
  return { after, removed, remaining, errors };
}

/**
 * Stops every owned app process and confirms none is left. Throws, listing the PIDs, if any
 * survive or if the process table can't be read.
 */
export async function stopOwned(owners, { timeoutMs = 5000, intervalMs = 150 } = {}) {
  for (const o of owners) o.killAllSync();
  const end = Date.now() + timeoutMs;
  for (;;) {
    const left = owners.flatMap((o) => o.verified());
    if (!left.length) return;
    if (Date.now() >= end) throw new Error(`app processes still running: ${left.map((r) => r.pid).join(", ")}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Snapshots the items, then runs `experiment({ before, ledger })`. Afterwards it always runs
 * `teardown` (stop the app processes) and then the Keychain cleanup, even if the experiment threw.
 * If the teardown fails, the cleanup deletes nothing and only lists what's left. If the first
 * snapshot fails, nothing runs. Resolves with { before, result, cleanup, errors }; every error from
 * the experiment, teardown and cleanup is in `errors`.
 */
export async function withKeychainCleanup({ experiment, teardown = async () => {}, keychain, run = runSecurity, log = console.log }) {
  if (!keychain) throw new Error("withKeychainCleanup needs the expected keychain path");
  const before = snapshot({ run });
  const ledger = createLedger({ keychain });
  const errors = [];
  let result;
  try {
    result = await experiment({ before, ledger });
  } catch (err) {
    errors.push(err);
  }
  let skipReason = null;
  try {
    await teardown();
  } catch (err) {
    errors.push(new Error(`teardown failed: ${err?.message ?? err}`, { cause: err }));
    skipReason = "not deleted because the app processes couldn't be confirmed stopped";
  }
  const cleanup = cleanupOwned(before, ledger, { run, log, skipReason });
  errors.push(...cleanup.errors);
  return { before, result, cleanup, errors };
}
