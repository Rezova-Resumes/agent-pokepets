// Moved to src/main/update/install-core.js so the app's updater runs the same staged install.
export { PREVIOUS, MANIFEST, LOCK, InstallError, stamp, plan, upgradeProblems, install, backups, pruneBackups, recoverInterrupted, lockHolder, acquireLock, rollback } from "../../src/main/update/install-core.js";
