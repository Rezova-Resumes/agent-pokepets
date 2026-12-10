// What goes into the packaged app. An allowlist: anything not listed stays out, so local
// development files (.env, notes, keys, editor folders, test data) can't ship by accident.
// Paths are relative to the project root with a leading "/", as electron-packager passes them.

/**
 * Files and folders that ship. Folders end in "/". The in-app updater (src/main/update/) ships with
 * src/; on Windows it runs scripts/install-win.ps1, the same installer `npm run install-app:win` uses.
 */
export const SHIP = ["/package.json", "/src/", "/data/", "/assets/hook.sh", "/assets/hook.ps1", "/assets/icon.ico", "/scripts/install-win.ps1"];

// Never ship these, even inside an allowed folder.
const DENIED_NAMES = [
  /^\.env(\..*)?$/i, // .env, .env.local, ...
  /^\.(npmrc|netrc|yarnrc(\.yml)?|git-credentials|pgpass)$/i,
  /^\.(git|svn|hg|vscode|idea|cursor|claude|codex|kiro)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p8|p12|pfx|cer|crt|mobileprovision|keychain(-db)?|sqlite3?|db|log|bak|swp|orig)$/i,
  /^(credentials|secrets?|tokens?)(\.(json|txt|ya?ml|toml|ini))?$/i, // data files; code like token.js is fine
  /^\.DS_Store$/,
  /\.pokepets-backup-/,
];

/** The reason a path may not ship, or null if it's fine. */
export function deniedReason(rel) {
  for (const part of rel.split("/").filter(Boolean)) {
    const hit = DENIED_NAMES.find((re) => re.test(part));
    if (hit) return `"${part}" matches ${hit}`;
  }
  return null;
}

/** For electron-packager's `ignore`: true to leave the path out. Folders that lead to an allowed path are kept. */
export function shouldIgnore(rel) {
  if (rel === "" || rel === "/") return false;
  if (deniedReason(rel)) return true;
  const inside = SHIP.some((s) => (s.endsWith("/") ? rel.startsWith(s) || `${rel}/` === s : rel === s));
  const leadsTo = SHIP.some((s) => s.startsWith(`${rel}/`));
  return !(inside || leadsTo);
}

// Credentials that must never appear in shipped file contents.
const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bsk-(ant-)?[A-Za-z0-9_-]{32,}\b/, // OpenAI / Anthropic keys
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, // Slack
  /-----BEGIN (RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
];

/** The secret patterns found in a file's contents. */
export function secretsIn(text) {
  return SECRET_PATTERNS.filter((re) => re.test(text)).map(String);
}

/**
 * Checks a packaged file list against what should ship.
 * @param {string[]} packaged  Files (not folders) in app.asar, "/"-prefixed.
 * @param {string[]} tracked   Files git tracks, "/"-prefixed.
 * @returns {string[]} problems; empty when the package is exactly the tracked, allowed files.
 */
export function auditPackage(packaged, tracked) {
  const expected = new Set(tracked.filter((f) => !shouldIgnore(f)));
  const problems = [];
  for (const f of packaged) {
    const why = deniedReason(f);
    if (why) problems.push(`${f} must not ship (${why})`);
    else if (!expected.has(f)) problems.push(`${f} isn't a tracked, allowed file`);
  }
  const have = new Set(packaged);
  for (const f of expected) if (!have.has(f)) problems.push(`${f} is missing from the package`);
  return problems;
}
