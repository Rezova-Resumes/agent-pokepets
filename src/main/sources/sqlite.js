"use strict";

// Windows has no system sqlite3 CLI. Keep the database read-only and bound lock waits.
function readSqlite(file, sql) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true, timeout: 100 });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

module.exports = { readSqlite };
