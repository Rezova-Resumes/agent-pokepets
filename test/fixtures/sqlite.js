"use strict";
const { DatabaseSync } = require("node:sqlite");

function fixtureSql(file, statement, { query = false } = {}) {
  const db = new DatabaseSync(file);
  try {
    if (query) return JSON.stringify(db.prepare(statement).all());
    db.exec(statement);
  } finally {
    db.close();
  }
}

module.exports = { fixtureSql };
