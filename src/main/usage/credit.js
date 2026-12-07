"use strict";
const { addTokens } = require("../game");

/** Save gameplay and its receipt together before reporting any UI events. */
function saveGameCredit(store, { id, tokens }, context) {
  if (store.data.usageCreditId === id) return null;
  const draft = structuredClone(store.data);
  const events = addTokens(draft, tokens, context);
  draft.usageCreditId = id;
  store.save(draft);
  return events;
}

module.exports = { saveGameCredit };
