// The Keychain check's safety rules, driven entirely by a fake `security`: nothing here touches the
// real Keychain or starts the app. scripts/verify-keychain.mjs itself is only imported or run
// without --real-keychain, with a stand-in `security` first on PATH that records every call.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { ITEMS, accountFor, cleanupOwned, createLedger, itemInfo, parseItem, parseKeychainDate, snapshot, stopOwned, validateProfile, withKeychainCleanup } from "../scripts/lib/keychain-check.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts/verify-keychain.mjs");
const LOGIN = "/Users/someone/Library/Keychains/login.keychain-db";

/** What `security find-generic-password -s <service>` prints (attributes only), in the real format. */
function output({ service, account, keychain = LOGIN, created = "20261207071739Z" }) {
  const hex = Buffer.from(`${created}\0`).toString("hex").toUpperCase();
  return [
    `keychain: "${keychain}"`,
    "version: 512",
    'class: "genp"',
    "attributes:",
    `    0x00000007 <blob>="${service}"`,
    "    0x00000008 <blob>=<NULL>",
    `    "acct"<blob>="${account}"`,
    `    "cdat"<timedate>=0x${hex}  "${created}\\000"`,
    '    "desc"<blob>=<NULL>',
    `    "mdat"<timedate>=0x${hex}  "${created}\\000"`,
    `    "svce"<blob>="${service}"`,
    '    "type"<uint32>=<NULL>',
    "",
  ].join("\n");
}

/** A fake Keychain behind a fake `security` runner. `items` maps service → { account, created }. */
function fakeKeychain(items = {}, { failLookup = null, failDelete = null, deleteIsNoop = false } = {}) {
  const state = new Map(Object.entries(items));
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const [cmd, , service] = args;
    if (cmd === "find-generic-password") {
      if (args.includes("-w") || args.includes("-g")) throw new Error("the secret must never be requested");
      if (failLookup?.(service)) return { status: 51, stdout: "", stderr: "security: User interaction is not allowed." };
      const it = state.get(service);
      if (!it) return { status: 44, stdout: "", stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." };
      return { status: 0, stdout: output({ service, ...it }), stderr: "" };
    }
    if (cmd === "delete-generic-password") {
      const account = args[args.indexOf("-a") + 1];
      const keychain = args.at(-1);
      if (failDelete?.(service)) return { status: 25, stdout: "", stderr: "security: delete failed" };
      const it = state.get(service);
      if (!it || it.account !== account || (it.keychain ?? LOGIN) !== keychain) return { status: 44, stdout: "", stderr: "not found" };
      if (!deleteIsNoop) state.delete(service);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected security call: ${args.join(" ")}`);
  };
  const deletes = () => calls.filter((a) => a[0] === "delete-generic-password").map((a) => a[2]);
  return { state, calls, run, deletes };
}

const PROD = { account: "Agent PokePets Key", created: "20261207204908Z" };
const DEV = { account: "Agent PokePets Dev Key", created: "20261207071739Z" };
const TEST = { account: "Agent PokePets Test Key", created: "20261207205911Z" };
const quiet = () => {};

test("parseItem reads the attributes from real-format output", () => {
  assert.deepEqual(parseItem(output({ service: ITEMS.dev, ...DEV })), {
    keychain: LOGIN,
    service: ITEMS.dev,
    account: "Agent PokePets Dev Key",
    created: "20261207071739Z",
    modified: "20261207071739Z",
  });
});

test("itemInfo: found, not found (exit 44), and any other failure throws instead of reading as absent", () => {
  const kc = fakeKeychain({ [ITEMS.dev]: DEV }, { failLookup: (s) => s === ITEMS.test });
  assert.equal(itemInfo(ITEMS.dev, { run: kc.run }).account, DEV.account);
  assert.equal(itemInfo(ITEMS.prod, { run: kc.run }), null);
  assert.throws(() => itemInfo(ITEMS.test, { run: kc.run }), /couldn't look up "Agent PokePets Test Safe Storage" \(exit 51\): security: User interaction is not allowed/);
  assert.throws(() => itemInfo(ITEMS.dev, { run: () => ({ status: 0, stdout: output({ service: "Something Else", account: "x" }), stderr: "" }) }), /unexpected item/);
  assert.throws(
    () =>
      itemInfo(ITEMS.dev, {
        run: () => {
          throw new Error("couldn't run security: ENOENT");
        },
      }),
    /ENOENT/,
  );
  for (const args of kc.calls) assert.ok(!args.includes("-w") && !args.includes("-g"), "never asks for the secret");
});

test("snapshot throws if any lookup fails", () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD }, { failLookup: (s) => s === ITEMS.dev });
  assert.throws(() => snapshot({ run: kc.run }), /couldn't look up "Agent PokePets Dev Safe Storage"/);
});

const at = (stamp) => parseKeychainDate(stamp);
/** Observes `key` as the experiment does, around a first launch and encrypt that ran from 0.4 s before to 0.6 s after the item's timestamp. */
function observe(ledger, key, kc, { runBefore = null, pre = null, startedAt, finishedAt } = {}) {
  const post = itemInfo(ITEMS[key], { run: kc.run });
  const t = at(post?.created ?? TEST.created);
  return ledger.observe(key, { runBefore, pre, post, startedAt: startedAt ?? t - 400, finishedAt: finishedAt ?? t + 600 });
}

const ROOT_TMP = "/private/var/folders/xy/T/pp-keychain-abc";
const DATA = `${ROOT_TMP}/packaged-data`;
const goodProfile = (over = {}) => ({
  kind: "custom",
  dev: false,
  appName: "Agent PokePets Test",
  dataDir: DATA,
  appDir: `${DATA}/app-dir`,
  port: 0,
  manageHooks: false,
  manageLoginItem: false,
  credentialService: `com.osirispatience.agent-pokepets.test.${crypto.createHash("sha256").update(DATA).digest("hex").slice(0, 16)}`,
  ...over,
});
const EXPECT = { appName: "Agent PokePets Test", dev: false, dataDir: DATA, root: ROOT_TMP };

test("validateProfile accepts only the expected throwaway profile", () => {
  validateProfile(goodProfile(), EXPECT);
  const bad = {
    "the installed profile": goodProfile({ kind: "prod", appName: "Agent PokePets", dataDir: "/Users/someone/Library/Application Support/Agent PokePets", appDir: "/Users/someone/.agent-pokepets", manageHooks: true, manageLoginItem: true, credentialService: "com.osirispatience.agent-pokepets.prod" }),
    "the default dev profile": goodProfile({ kind: "dev", dev: true, appName: "Agent PokePets Dev" }),
    "another app name": goodProfile({ appName: "Agent PokePets Dev" }),
    "the wrong dev flag": goodProfile({ dev: true }),
    "another data folder": goodProfile({ dataDir: `${ROOT_TMP}/dev-data` }),
    "a data folder outside the temp root": goodProfile({ dataDir: "/Users/someone/Library/Application Support/Agent PokePets Dev" }),
    "the temp root itself": goodProfile({ dataDir: ROOT_TMP }),
    "an app folder outside the data folder": goodProfile({ appDir: "/Users/someone/.agent-pokepets-dev" }),
    "hook management": goodProfile({ manageHooks: true }),
    "login item management": goodProfile({ manageLoginItem: true }),
    "a shared credential namespace": goodProfile({ credentialService: "com.osirispatience.agent-pokepets.dev" }),
  };
  for (const [label, profile] of Object.entries(bad)) assert.throws(() => validateProfile(profile, EXPECT), /not the expected throwaway Agent PokePets Test profile, so nothing was encrypted/, label);
  for (const profile of [null, undefined, "prod", 0]) assert.throws(() => validateProfile(profile, EXPECT), /reported no profile/);
});

test("a profile that fails validation stops the run before any encrypt, and nothing is deleted", async () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD });
  const encrypts = [];
  const out = await withKeychainCleanup({
    run: kc.run,
    keychain: LOGIN,
    log: quiet,
    experiment: async () => {
      // As runRealCheck does: validate, then encrypt.
      validateProfile(goodProfile({ kind: "prod", appName: "Agent PokePets" }), EXPECT);
      encrypts.push("encrypt");
    },
  });
  assert.deepEqual(encrypts, []);
  assert.match(out.errors[0].message, /nothing was encrypted/);
  assert.deepEqual(kc.deletes(), []);
});

test("parseKeychainDate reads Keychain timestamps as UTC and rejects anything else", () => {
  assert.equal(at("20261207205911Z"), Date.UTC(2026, 11, 7, 20, 59, 11));
  for (const s of [null, "", "20261207205911", "2026-12-07T20:59:11Z", "20261207205911Z\\000"]) assert.ok(Number.isNaN(at(s)), String(s));
});

test("the ledger claims an item only with full evidence that this run's encrypt created it", () => {
  const kc = fakeKeychain({ [ITEMS.test]: TEST });
  assert.equal(accountFor("test"), TEST.account);
  const ok = createLedger({ keychain: LOGIN });
  assert.equal(observe(ok, "test", kc).claim?.account, TEST.account);
  assert.match(observe(ok, "test", kc).reason, /already claimed/);

  const t = at(TEST.created);
  const refused = {
    "it existed before the run": [kc, { runBefore: { account: TEST.account } }],
    "it existed before this profile was first started": [kc, { pre: { account: TEST.account } }],
    "first launch and encrypt didn't create it": [fakeKeychain({}), {}],
    "unexpected account": [fakeKeychain({ [ITEMS.test]: { ...TEST, account: "Someone Else" } }), {}],
    "not /Users/someone/Library/Keychains/login.keychain-db": [fakeKeychain({ [ITEMS.test]: { ...TEST, keychain: "/Users/someone/Library/Keychains/other.keychain-db" } }), {}],
    "outside this profile's first launch and encrypt": [kc, { startedAt: t + 1500, finishedAt: t + 3000 }],
    "outside this profile's first launch and encrypt ": [kc, { startedAt: t - 5000, finishedAt: t - 1200 }],
  };
  for (const [reason, [k, opts]] of Object.entries(refused)) {
    const r = observe(createLedger({ keychain: LOGIN }), "test", k, opts);
    assert.equal(r.claim, undefined, reason);
    assert.ok(r.reason.includes(reason.trim()), `${reason}: ${r.reason}`);
  }
  const modified = fakeKeychain({});
  modified.state.set(ITEMS.test, TEST);
  const post = { ...itemInfo(ITEMS.test, { run: modified.run }), modified: "20261207210000Z" };
  assert.match(createLedger({ keychain: LOGIN }).observe("test", { runBefore: null, pre: null, post, startedAt: t, finishedAt: t + 500 }).reason, /modified after it was created/);
  const prod = fakeKeychain({ [ITEMS.prod]: PROD });
  assert.match(observe(createLedger({ keychain: LOGIN }), "prod", prod).reason, /only the Dev and Test items/);
});

test("cleanupOwned removes a claimed item, by service, account and keychain", () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD, [ITEMS.dev]: DEV });
  const before = snapshot({ run: kc.run });
  const ledger = createLedger({ keychain: LOGIN });
  kc.state.set(ITEMS.test, TEST); // the packaged test profile's first encrypt
  assert.ok(observe(ledger, "test", kc).claim);
  const logs = [];
  const r = cleanupOwned(before, ledger, { run: kc.run, log: (m) => logs.push(m) });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.remaining, []);
  assert.deepEqual(r.removed, [ITEMS.test]);
  assert.deepEqual(
    kc.calls.find((a) => a[0] === "delete-generic-password"),
    ["delete-generic-password", "-s", ITEMS.test, "-a", TEST.account, LOGIN],
  );
  assert.ok(kc.state.has(ITEMS.prod) && kc.state.has(ITEMS.dev), "pre-existing items stay");
  assert.match(logs.join("\n"), /removed the Agent PokePets Test Safe Storage item/);
});

test("absent before and present after isn't proof: an unclaimed item is left in place and reported", () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD });
  const before = snapshot({ run: kc.run });
  kc.state.set(ITEMS.test, TEST);
  kc.state.set(ITEMS.dev, DEV);
  const r = cleanupOwned(before, createLedger({ keychain: LOGIN }), { run: kc.run, log: quiet });
  assert.deepEqual(kc.deletes(), []);
  assert.deepEqual(r.removed, []);
  assert.deepEqual(
    r.remaining.map((i) => [i.service, i.account, i.reason]),
    [
      [ITEMS.dev, DEV.account, "this run didn't establish that it created it"],
      [ITEMS.test, TEST.account, "this run didn't establish that it created it"],
    ],
  );
  assert.ok(kc.state.has(ITEMS.test) && kc.state.has(ITEMS.dev));
});

test("a claimed item that was replaced or changed since is left in place", () => {
  const kc = fakeKeychain({});
  const before = snapshot({ run: kc.run });
  const ledger = createLedger({ keychain: LOGIN });
  kc.state.set(ITEMS.test, TEST);
  assert.ok(observe(ledger, "test", kc).claim);
  kc.state.set(ITEMS.test, { ...TEST, created: "20261207210500Z" }); // something recreated it
  const r = cleanupOwned(before, ledger, { run: kc.run, log: quiet });
  assert.deepEqual(kc.deletes(), []);
  assert.match(r.remaining[0].reason, /changed since this run created it/);
});

test("cleanupOwned never deletes pre-existing Dev or Test items, or the installed app's item", () => {
  const kc = fakeKeychain({ [ITEMS.dev]: DEV, [ITEMS.test]: TEST });
  const before = snapshot({ run: kc.run });
  const ledger = createLedger({ keychain: LOGIN });
  assert.match(observe(ledger, "test", kc, { runBefore: before.test }).reason, /existed before the run/);
  kc.state.set(ITEMS.prod, PROD); // appeared during the run, still not ours to delete
  const r = cleanupOwned(before, ledger, { run: kc.run, log: quiet });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.remaining, [], "prod is never even considered; pre-existing items aren't the run's");
  assert.deepEqual(kc.deletes(), []);
  assert.deepEqual([...kc.state.keys()].sort(), [ITEMS.prod, ITEMS.dev, ITEMS.test].sort());
});

test("cleanupOwned reports, never swallows, a failed or ineffective delete and still tries the rest", () => {
  const kc = fakeKeychain({}, { failDelete: (s) => s === ITEMS.dev });
  const before = snapshot({ run: kc.run });
  const ledger = createLedger({ keychain: LOGIN });
  kc.state.set(ITEMS.dev, { ...DEV, created: TEST.created });
  kc.state.set(ITEMS.test, TEST);
  assert.ok(observe(ledger, "dev", kc).claim && observe(ledger, "test", kc).claim);
  const r = cleanupOwned(before, ledger, { run: kc.run, log: quiet });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /couldn't remove "Agent PokePets Dev Safe Storage" \(account "Agent PokePets Dev Key"\): exit 25: security: delete failed/);
  assert.deepEqual(r.removed, [ITEMS.test]);

  const noop = fakeKeychain({}, { deleteIsNoop: true });
  const before2 = snapshot({ run: noop.run });
  const ledger2 = createLedger({ keychain: LOGIN });
  noop.state.set(ITEMS.test, TEST);
  assert.ok(observe(ledger2, "test", noop).claim);
  const r2 = cleanupOwned(before2, ledger2, { run: noop.run, log: quiet });
  assert.match(r2.errors[0]?.message ?? "", /still there after deleting/);
  assert.deepEqual(r2.removed, []);
});

test("cleanupOwned deletes nothing when it can't read the items, and says so", () => {
  const kc = fakeKeychain({});
  const before = snapshot({ run: kc.run });
  const ledger = createLedger({ keychain: LOGIN });
  kc.state.set(ITEMS.test, TEST);
  assert.ok(observe(ledger, "test", kc).claim);
  const broken = fakeKeychain({ [ITEMS.test]: TEST }, { failLookup: (s) => s === ITEMS.prod });
  const r = cleanupOwned(before, ledger, { run: broken.run, log: quiet });
  assert.equal(r.after, null);
  assert.deepEqual(broken.deletes(), []);
  assert.match(r.errors[0].message, /cleanup skipped, couldn't read the items/);
});

test("withKeychainCleanup removes the run's claimed items after a successful run, after teardown", async () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD });
  const order = [];
  const out = await withKeychainCleanup({
    run: kc.run,
    keychain: LOGIN,
    log: quiet,
    experiment: async ({ before, ledger }) => {
      assert.deepEqual(before, { prod: { keychain: LOGIN, service: ITEMS.prod, account: PROD.account, created: PROD.created, modified: PROD.created }, dev: null, test: null });
      kc.state.set(ITEMS.dev, { ...DEV, created: TEST.created });
      kc.state.set(ITEMS.test, TEST);
      assert.ok(observe(ledger, "dev", kc).claim && observe(ledger, "test", kc).claim);
      order.push("experiment");
      return "ok";
    },
    teardown: async () => order.push(`teardown (deletes so far: ${kc.deletes().length})`),
  });
  assert.equal(out.result, "ok");
  assert.deepEqual(out.errors, []);
  assert.deepEqual(order, ["experiment", "teardown (deletes so far: 0)"]);
  assert.deepEqual(kc.deletes().sort(), [ITEMS.dev, ITEMS.test].sort());
  assert.deepEqual([...kc.state.keys()], [ITEMS.prod]);
});

test("withKeychainCleanup still cleans up the claimed item when the experiment fails, and returns the error", async () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD, [ITEMS.dev]: DEV });
  let tornDown = false;
  const out = await withKeychainCleanup({
    run: kc.run,
    keychain: LOGIN,
    log: quiet,
    experiment: async ({ ledger }) => {
      kc.state.set(ITEMS.test, TEST);
      assert.ok(observe(ledger, "test", kc).claim);
      throw new Error("timed out: packagedTest-again panel");
    },
    teardown: async () => {
      tornDown = true;
    },
  });
  assert.ok(tornDown);
  assert.deepEqual(
    out.errors.map((e) => e.message),
    ["timed out: packagedTest-again panel"],
  );
  assert.deepEqual(kc.deletes(), [ITEMS.test], "only the item the failed run created");
  assert.ok(kc.state.has(ITEMS.prod) && kc.state.has(ITEMS.dev));
});

test("withKeychainCleanup leaves an item that appeared during a failed run but was never claimed", async () => {
  const kc = fakeKeychain({});
  const out = await withKeychainCleanup({
    run: kc.run,
    keychain: LOGIN,
    log: quiet,
    experiment: async () => {
      kc.state.set(ITEMS.test, TEST); // e.g. the launch failed before the claim was recorded
      throw new Error("timed out: packagedTest start");
    },
  });
  assert.deepEqual(kc.deletes(), []);
  assert.deepEqual(
    out.cleanup.remaining.map((i) => i.service),
    [ITEMS.test],
  );
});

test("if teardown fails, nothing is deleted and the remaining items are listed", async () => {
  const kc = fakeKeychain({ [ITEMS.prod]: PROD });
  const out = await withKeychainCleanup({
    run: kc.run,
    keychain: LOGIN,
    log: quiet,
    experiment: async ({ ledger }) => {
      kc.state.set(ITEMS.test, TEST);
      assert.ok(observe(ledger, "test", kc).claim);
    },
    teardown: async () => {
      throw new Error("app processes still running: 4242");
    },
  });
  assert.deepEqual(kc.deletes(), [], "a claimed item isn't deleted while the app may still be running");
  assert.deepEqual(
    out.errors.map((e) => e.message),
    ["teardown failed: app processes still running: 4242"],
  );
  assert.deepEqual(
    out.cleanup.remaining.map((i) => [i.service, i.account, i.keychain, i.reason]),
    [[ITEMS.test, TEST.account, LOGIN, "not deleted because the app processes couldn't be confirmed stopped"]],
  );
  assert.ok(kc.state.has(ITEMS.test) && kc.state.has(ITEMS.prod));
});

test("withKeychainCleanup runs nothing if the first snapshot fails or the keychain isn't given", async () => {
  const kc = fakeKeychain({}, { failLookup: () => true });
  let ran = false;
  const experiment = async () => {
    ran = true;
  };
  await assert.rejects(withKeychainCleanup({ run: kc.run, keychain: LOGIN, log: quiet, experiment }), /couldn't look up/);
  await assert.rejects(withKeychainCleanup({ run: fakeKeychain({}).run, log: quiet, experiment }), /needs the expected keychain path/);
  assert.equal(ran, false);
  assert.deepEqual(kc.deletes(), []);
});

test("stopOwned kills every owned process and fails, listing PIDs, if any survive or can't be checked", async () => {
  const owner = (alive) => {
    const o = { killed: 0, killAllSync: () => o.killed++, verified: () => alive() };
    return o;
  };
  const a = owner(() => []);
  let polls = 0;
  const b = owner(() => (++polls < 3 ? [{ pid: 11 }] : []));
  await stopOwned([a, b], { timeoutMs: 1000, intervalMs: 5 });
  assert.equal(a.killed + b.killed, 2);

  const stuck = owner(() => [{ pid: 4242 }, { pid: 4243 }]);
  await assert.rejects(stopOwned([a, stuck], { timeoutMs: 30, intervalMs: 5 }), /app processes still running: 4242, 4243/);
  const blind = owner(() => {
    throw new Error("ps failed");
  });
  await assert.rejects(stopOwned([blind], { timeoutMs: 30, intervalMs: 5 }), /ps failed/);
});

/** Runs node with a recording stand-in `security` first on PATH and a private TMPDIR. */
function runIsolated(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-vk-test-"));
  try {
    const bin = path.join(dir, "bin");
    const tmp = path.join(dir, "tmp");
    fs.mkdirSync(bin);
    fs.mkdirSync(tmp);
    const calls = path.join(dir, "calls.log");
    fs.writeFileSync(path.join(bin, "security"), `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp };
    delete env.ELECTRON_RUN_AS_NODE;
    const r = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, securityCalls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "", tmpEntries: fs.readdirSync(tmp) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("importing verify-keychain.mjs runs nothing: no security calls, no temp folders, no output, no exit", () => {
  const r = runIsolated(["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL("../scripts/verify-keychain.mjs", import.meta.url).href)}); console.log("imported", typeof m.main);`]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "imported function");
  assert.equal(r.stderr, "");
  assert.equal(r.securityCalls, "");
  assert.deepEqual(r.tmpEntries, []);
});

test("verify-keychain.mjs refuses to run without --real-keychain", () => {
  for (const args of [[], ["--yes"], ["--real-keychain", "--extra"]]) {
    const r = runIsolated([SCRIPT, ...args]);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /only runs when asked for explicitly/);
    assert.equal(r.securityCalls, "", "no Keychain access");
    assert.deepEqual(r.tmpEntries, []);
  }
});

test("main runs the real check only with the flag; the npm script passes it", async () => {
  const { main, REAL_FLAG } = await import("../scripts/verify-keychain.mjs");
  let calls = 0;
  const realCheck = async () => (calls++, 0);
  const errors = [];
  assert.equal(await main([], { realCheck, error: (m) => errors.push(m), log: quiet }), 2);
  assert.equal(calls, 0);
  assert.equal(await main([REAL_FLAG], { realCheck, error: (m) => errors.push(m), log: quiet }), 0);
  assert.equal(calls, 1);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts["verify:keychain"], /verify-keychain\.mjs --real-keychain$/);
});

test("waitFor's timeout says what last went wrong instead of hiding it", async () => {
  const { waitFor } = await import("../scripts/verify-keychain.mjs");
  await assert.rejects(
    waitFor(
      () => {
        throw new Error("ECONNREFUSED 127.0.0.1:9222");
      },
      50,
      "dev panel",
      { intervalMs: 10 },
    ),
    /timed out: dev panel \(last error: ECONNREFUSED 127\.0\.0\.1:9222\)/,
  );
  await assert.rejects(waitFor(() => false, 30, "dev start", { intervalMs: 10 }), (err) => err.message === "timed out: dev start");
  assert.equal(await waitFor(() => 7, 30, "x"), 7);
});
