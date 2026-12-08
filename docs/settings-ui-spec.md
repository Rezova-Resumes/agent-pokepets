# Settings tab: council spec (draft)

The brief for improving the panel's Settings tab with the `council` skill. Council reviewers score
each round against this document, not against their own taste.

## Goal

Someone who just installed Agent PokePets can open Settings and, without reading docs:

1. find any setting within a couple of seconds,
2. tell what each control does and what state it is in now,
3. tell which rows need action from them (a missing hook, a signed-out T3 connection, a denied
   macOS permission) and what to do about it.

## Direction (decided)

- **Sections stay grouped by kind** (Pet, Agents, Hooks, Shortcuts, …). Don't regroup into one
  block per provider. Cross-linking a provider's rows (e.g. a hook problem pointing at its toggle)
  is fine.
- **Editing your own progress moves to an Advanced section**, collapsed by default: the Progress
  numbers (encounter rate, tokens per XP) and anything else that changes the game's balance.
- **Add the settings that are clearly missing.** If something people would reasonably expect to
  control is only possible by editing files, waiting, or not at all, add it. Look at what the
  app already does (`src/main/`) for behavior with a hard-coded value or no off switch that
  users would care about. Each new setting must earn its row: name the user who needs it in the
  round summary. Prefer extending an existing control (a new option in a segmented control) over
  a new row, and put niche ones in Advanced.
- **Stay uncluttered.** The tab should end up no longer to scroll than it is now, ideally
  shorter, even with additions. Ways to get there: Advanced for rarely changed settings, healthy
  status shown quietly (or not at all) instead of as a row, shorter hints, combining rows that
  configure the same thing.
- **T3 Code is a loose reference**, mostly for how it stays decluttered while still exposing
  everything: short labels, quiet defaults, details tucked behind disclosure rather than spelled
  out in every row. Borrow that restraint, not its layout or visual style; PokePets keeps its own
  look.

## Where it lives

- `src/renderer/panel.js`: `renderSettings()` and its helpers (`field`, `seg`, `toggle`,
  `numberField`, `t3ConnectionRows`, `appshotsRows`, `shortcutRow`, the hook controls).
- `src/renderer/panel.css`: the `.settings-*`, `.field`, `.seg`, `.switch` rules and anything
  only Settings uses.
- `src/renderer/theme.css`: tokens only. Add a token if you need one; don't restyle other tabs.

The panel is a fixed 380 × 580 frameless, non-resizable, transparent window with macOS `popover`
vibrancy. Settings scrolls inside it, under the trainer header and tabs.

## Current state

Settings is one long scrolling list of up to nine sections, in this order: Pet, Agents, T3 Code
sign-in, Progress, Hooks, Appshots, Keyboard shortcuts, App, Debug (only with `POKEPETS_DEBUG`).
Things worth looking at:

- **Providers are split across sections.** Claude Code, Codex and Antigravity have an on/off toggle
  under Agents and a hook status under Hooks. T3 Code has a toggle under Agents and its own sign-in
  section. To see "is Codex working?" you have to look in two places.
- **Status and action rows look the same as preferences.** "Not installed", a read-only T3 warning
  or a hook error is the same row style as "Size: S M L".
- **Hints mean different things.** Some describe the selected value (Motion, When dragged, Thread
  cards), some describe the control, some show a file path. Several are long enough to wrap to
  three or more lines at 380 px (Appshots, Show subagent threads).
- **Tuning knobs sit beside basics.** "Encounter every" (in millions of tokens) and "Tokens per XP"
  are game-balance numbers, in the same visual weight as "Show pet".
- **Long paths overflow.** The Claude Code hook row and "Development data" print full file paths
  that run off the right edge; the hook row's status is pushed out of view entirely.
- **One-off inline styles** (`style: "width:84px;text-align:right"` on number fields, the debug row)
  instead of classes.

These are observations, not a to-do list. The council may decide some are fine.

## Changing behavior and settings

Allowed, when it makes the tab clearer or the app easier to use: adding, removing, merging or
renaming settings, changing defaults or ranges, moving a setting elsewhere in the panel, and
the main-process or IPC changes that requires. Each such change needs:

- **A reason in the round's summary**, in one line: what was confusing or missing before.
- **Existing users keep their choices.** A renamed or merged setting reads the old saved value
  (`settings.json` in the data dir) and maps it; nobody's pet, sources or shortcuts reset on
  upgrade. Removed settings fall back to what the user had chosen where it still makes sense.
- **A test** in `test/` for any migration or new main-process logic.
- **Nothing silently lost.** If a capability goes away (not just moves), list it in the summary so
  Osiris can veto it.

## Constraints (hard: a round that breaks one fails)

- **Conditional rows stay meaningful.** Rows that depend on `state.profile`, `state.dev`,
  `state.debug`, `state.health`, `state.appshots` or the T3 connection status still appear only
  when they apply (installed app vs dev build, macOS version, signed in or out).
- **Re-render safety stays intact.** `renderSettings()` re-runs on every state push. It must still
  skip re-rendering while a shortcut is recording or a text/number input has focus, and must not
  lose scroll position, focus or an open control on a re-render.
- **Fits the window.** Nothing overflows horizontally or truncates at 380 px. No horizontal scroll.
- **Light and dark.** Both read well. Use `theme.css` tokens, no hard-coded colors.
- **Keyboard and screen readers.** Every control reachable by Tab, has a visible focus ring and an
  accessible name. Segmented controls expose which option is selected (`aria-pressed` or a radio
  group).
- **No dependencies, no build step.** Plain DOM through the existing `el()` helper; the CSP stays as
  it is (`script-src 'self'`, `style-src 'self'`).
- **Other tabs untouched.** Agents, Party, the trainer header, the starter overlay and the pet
  window look and behave exactly as before.
- **`npm test` and `npm run e2e` pass.** The e2e script finds shortcut rows by `.keycap` and
  `.field`; if those change, update the script in the same round.

## What reviewers score (out of 10)

Weight roughly equally:

1. **Findability and completeness.** Grouping and order match how people think about the app,
   everyday settings come first and Advanced holds the rest. Nothing important is missing, and
   nothing is there that only a developer would want outside Advanced or Debug.
2. **Clarity.** Labels are short and plain. Hints add something the label doesn't, follow one
   convention, and fit in two lines at 380 px where possible.
3. **State and action.** Problems and required actions stand out from preferences, and each says
   what to do. Healthy status is quiet.
4. **Visual consistency.** Spacing, alignment, control sizes and type scale are consistent across
   sections and match the rest of the panel.
5. **Code quality.** `renderSettings()` stays readable; repeated patterns go through the existing
   helpers. No speculative abstractions.

Don't deduct for missing automated visual tests when the round includes the screenshots below.

## Proof each round

Screenshots come from `npm run shots:settings` (`scripts/settings-shots.mjs`). It runs a headless
throwaway profile and writes light and dark captures at 380 × 580, 2x, to `shots/settings/`: one
PNG per scrolled screen plus `*-full.png` for the whole tab, and an `index.md` describing the run.
It takes about 5 seconds.

- **Before any edits**, once: `npm run shots:settings -- --out shots/settings-baseline`.
- **Each round**, before asking for scores: `npm run shots:settings`, then give every reviewer the
  paths to `shots/settings-baseline/` and `shots/settings/` (they read the PNGs directly), plus
  `npm test` and `npm run e2e` output and the diff.

Reviewers judge the screenshots, not only the code. The capture uses a flat stand-in for the
panel's vibrancy background and a fresh profile (hooks not installed, T3 signed out, Debug
visible), so don't score those as regressions.

## Stopping

- Done when every council member scores at least 9.
- Stop after 5 rounds regardless, and report the remaining disagreements instead of continuing.
- Keep the scope to this spec. Bigger ideas (a settings search box, a separate settings window,
  redesigning other tabs) go in the final report as suggestions, not in the diff.

## Out of scope

- The Agents and Party tabs, the trainer header, the starter overlay, the pet window, except
  where a setting's change needs a matching change there.
- How hooks get installed and how T3 sign-in works under the hood; only how they're presented
  and controlled from Settings.
