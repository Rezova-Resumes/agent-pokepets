# Notes for coding agents

When you launch the app to test something (`npm start`, Electron directly, the packaged app),
set `POKEPETS_HEADLESS=1`. The windows still open, so DevTools and tests work as usual, but they
are invisible, click-through and never take focus, so nothing pops up on the user's screen.
Use a throwaway profile too: `POKEPETS_HEADLESS=1 POKEPETS_DATA_DIR=$(mktemp -d) POKEPETS_DEBUG=1 npm start`.
`npm run e2e` and the release smoke test already do this.

## Council

When running the `council` skill here, the members are, all at their highest reasoning effort:

- Claude: `claude-opus-5-5` (provider `claudeAgent`)
- Codex: `gpt-6.2-sol` (provider `Other Acc`)
- Gemini: `gemini-4-neon` (provider `antigravity`)

Don't substitute another model if one is unavailable; stop and say which one.
For UI work, give each member the screenshot folders described in the spec (e.g.
`docs/settings-ui-spec.md`), not just the diff.
