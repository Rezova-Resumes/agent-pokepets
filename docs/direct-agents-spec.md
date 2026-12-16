# Direct agents for Quick Chat (design spec)

Status: draft, not built. Written 2026-12-16 against Claude Code 2.1.332, Codex CLI 0.178.0-alpha.5
(bundled in `/Applications/ChatGPT.app`) and Gemini CLI 0.60.0. Every protocol detail marked
**verify** was read from `--help` or the generated schema, not tried end to end.

## Goal

Quick Chat today sends everything through T3 Code's MCP server (`t3_thread_launch`,
`t3_thread_send`, see `src/main/quickchat/model.js`). It works with several model providers,
but only through T3: it needs a T3 sign-in, and what you can pick is whatever T3 exposes.

This spec makes **sending directly the default**: Quick Chat starts and talks to Claude Code,
Codex and Gemini CLI itself, using the sign-ins those tools already have (subscriptions, not API
keys). Quick Chat then works with no T3 sign-in at all.

Orchestration apps become optional **orchestrators**. Settings → Quick Chat → **Send through**
picks one route for all new chats: **Directly** (default) or **Orchestrator**. Picking
Orchestrator shows an **Orchestrator** row with a menu of the ones PokePets supports (T3 Code
first, from today's code; Orca and herdr later), each with its state (Connected, Found, Not
found). One that isn't connected shows its Connect button in that row. The composer looks the
same either way, so a model never appears twice.

Non-goals:

- Calling model APIs directly (Anthropic, OpenAI and Gemini APIs). That needs API keys billed per
  token, gives the model no repo or tools, and isn't what Quick Chat is for.
- A chat client. Cards don't gain replies, diffs, follow-up boxes or agent labels. The only card
  addition is answering approvals. Conversations continue in the agent's own app or terminal.

## Destinations

Quick Chat's controller talks to a `Destination` instead of calling T3 directly:

```js
/** One place Quick Chat can send to. The T3 code becomes the first implementation. */
interface Destination {
  id: "t3" | "claude" | "codex" | "gemini" | "orca" | "herdr";
  label: string;
  status(): { ready: boolean, error?: string };             // installed, signed in
  capabilities(): Promise<{
    models: { id, label, efforts?: string[] }[],
    modes: string[],              // permission modes this destination offers (see Modes)
    images: boolean,
    existingThreads: boolean,     // can send to a thread it didn't start
    dedupe: "request-id" | "session-id" | "none",
  }>;
  projects(): Promise<Project[]>;                        // folders it can run in
  threads(projectId): Promise<Thread[]>;                 // ones Quick Chat may continue
  launch(choice, { requestId, images }): Promise<Launched>;
  send(threadId, text, { requestId, images, steer: false }): Promise<Sent>;
  answer(approvalId, decision): Promise<void>;           // direct destinations only
}
```

`model.js` keeps its role: it checks the renderer's choices against what the destination
reported and turns them into one call. Each rule that's T3-specific today (access grant, request
ids, the queue-only send) becomes a capability check.

The composer doesn't get a new picker. With **Send through: Directly**, the existing model menu
lists each installed agent as a provider group (Claude Code, Codex, Gemini CLI), with its models
under it, the same way it lists T3's providers today. It scrolls when long. Agents that aren't
installed or signed in are left out.

## Per-agent chats

Every direct chat has the same life cycle, and looks like any other agent's card:

1. **Launch.** Quick Chat starts a session in the chosen folder with a model, effort and access
   level, and sends the first prompt.
2. **Card.** A working (spinning) card appears the moment Send succeeds. PokePets started the
   process and knows its session id, so it doesn't wait for a hook. When the agent's hooks
   arrive (`src/main/sources/hooks.js`), they carry the same session id and merge into that card
   instead of adding a second one.
3. **Needs you.** The card turns amber, the pet hops and the cry plays, as today, with the usual
   "Needs you · …" line. If PokePets can answer the request, **Deny** and **Allow** appear under
   that line (see Approvals).
4. **Ready.** The usual green card. Clicking it opens the thread: the Codex app for Codex, or a
   terminal running `claude --resume` / `gemini --resume` for the others.

### Approving from cards, across the app

Deny / Allow appear on any "needs you" card or row that PokePets can answer, wherever it shows:

- the cards above the pet;
- the Agents tab in the panel (same buttons under the row's status line).

Nothing else changes on cards or rows. When PokePets can't answer a request, the card is exactly
today's card and clicking it opens the thread to answer there.

| Session | Can approve from the card |
|---|---|
| Started from Quick Chat (Directly) | yes |
| Codex app thread | maybe, through the app-server daemon (**verify**) |
| T3 thread | no (`t3_pending_request` can't approve permissions) |
| Terminal session (Claude, Gemini, …) | no |

### Claude Code

| | |
|---|---|
| Start | `claude -p --output-format stream-json --input-format stream-json --session-id <uuid> --model <m> --effort <e> --permission-mode <mode> --name <title>`, cwd = project |
| Prompt and follow-ups | JSON user messages on stdin (stream input keeps one process for the session) |
| Events | stream-json on stdout: assistant text, tool use, result, session id |
| Approvals | `--permission-prompt-tool` pointing at a PokePets MCP tool, **verify**. The Claude Agent SDK's `canUseTool` callback does the same and may be simpler (it drives the same CLI) |
| Models | No list command. A fixed list of aliases (opus, sonnet, haiku, fable) plus anything the user types |
| Images | Image content blocks in the stream-json user message, **verify** |
| Continue later | Session saved under `~/.claude/projects`; `claude --resume <id>` in a terminal |
| Dedupe | We pick the session id up front (`--session-id`). A retry with the same id resumes instead of starting a second session, **verify** |

Process lifetime: the `claude` process is a child of PokePets, so quitting PokePets mid-turn stops
the turn. The session survives on disk and can be resumed. The updater already waits for working
cards before restarting, and quitting with a direct turn running should ask first.

### Codex

| | |
|---|---|
| Start | JSON-RPC over `codex app-server proxy`, which connects to the local app-server daemon (`codex app-server daemon start`). Fallback: run `codex app-server` over stdio |
| Calls | `initialize`, then `thread/start` {cwd, model, approvalPolicy, sandbox}, then `turn/start` {threadId, input, effort} |
| Follow-ups | `turn/start` when idle. `turn/steer` exists but is never used, to match T3's "never steer" rule. `codex queue --thread <id> --message …` queues for a busy thread |
| Events | `turn/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`, `thread/status/changed` |
| Approvals | Server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput` |
| Models | `model/list` |
| Images | `localImage` input items, so no upload step |
| Continue later | The thread is a normal Codex thread. It should appear in the Codex app's list, **verify** |
| Dedupe | `turn/start` takes `clientUserMessageId`. Whether Codex dedupes on it is unknown, **verify** |

The binary isn't on PATH on this Mac; it's at
`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex` (the merged ChatGPT/Codex app,
bundle id `com.openai.codex`). Finding it belongs in `agent-paths.js`.

Using the daemon means the Codex session keeps running if PokePets quits, unlike Claude.

### Gemini CLI

| | |
|---|---|
| Start | `gemini --acp` (Agent Client Protocol over stdio), or `gemini -p … -o stream-json --approval-mode <m> -m <model> --session-id <uuid>` for one-shot turns |
| Approvals | ACP has a permission request the client answers; `-p` mode can't ask, so it's limited to `plan` / `auto_edit` |
| Modes | `default`, `auto_edit`, `yolo`, `plan` |
| Continue later | `gemini --resume` |

ACP is worth a closer look because OpenCode and others speak it too. One ACP adapter could cover
several agents, with Claude and Codex keeping their own protocols because those expose more.

### More agents over time

Each agent PokePets already shows cards for (`AGENT_LABELS` in `src/main/sources/hooks.js`, plus
the eight added in v0.3.1) can become an in-app agent once it has a launcher. They fall into
three groups:

- **Own protocol:** Claude Code (stream-json / Agent SDK), Codex (app-server). Written one by one.
- **ACP:** Gemini CLI, OpenCode and other CLIs that speak the Agent Client Protocol. One adapter,
  plus a small entry per agent (binary path, how to start it, model list).
- **No headless mode** (IDE-only agents such as Cursor's editor, Windsurf/Devin, Antigravity,
  Junie): cards and XP only. You reach them through an orchestrator (Orca lists ~40 agents) or their
  own app.

Settings → Quick Chat lists every detected agent with its state: In Quick Chat, Available (has a
launcher, turned off), or Cards only.

## Approvals

This is the hard part. Through T3, approvals happen in T3's UI. A headless agent has nobody to
ask, so PokePets has to answer them or the agent stops and waits forever.

- The card's existing line says what's being asked ("Needs you · Run npm test"). Below it:
  **Deny** and **Allow** (allow once). For the full command or patch, click the card to open the
  thread.
- Questions from the agent (Codex `item/tool/requestUserInput`, an ACP prompt) get no inline box:
  clicking the card opens the thread.
- PokePets never approves anything by itself. No "always allow" in the first version.
- If PokePets quits with an approval pending, it's denied (Claude) or left pending in the daemon
  (Codex).
- Until approvals work for an agent, it offers only access levels that don't ask (see Access).

## Access

Access stays in the options panel (⌘,), so the bar doesn't get busier: the Mode row is renamed
**Access**, and ⌘5 still opens it. There's no keyboard cycling. The row is hidden when sending to an
existing thread, which keeps its own mode.

Its menu has one line per level and a short description:

| Level | Description | Claude Code | Codex | Gemini CLI | T3 |
|---|---|---|---|---|---|
| Plan only | Reads and plans. Changes nothing. | `plan` | `read-only` | `plan` | (none) |
| Ask before edits, default | Asks before changing files or running commands. | `manual` | `workspace-write`, `untrusted` | `default` | Approval required |
| Edit automatically | Edits files. Asks before commands. | `acceptEdits` | `workspace-write`, `on-request` | `auto_edit` | Auto-accept edits |
| Full access | Runs anything without asking. | `bypassPermissions` | `danger-full-access`, `never` | `yolo` | Full access |

- Quick Chat uses no amber at all: no pills above the text box, no dot on the options button and no highlighted rows. In the app, amber means an agent needs you.
- The starting level is the agent's own configured default when it has one (Claude Code `permissions.defaultMode`, Codex `approval_policy` and `sandbox_mode`, Gemini CLI's settings), else Ask before edits. Through T3 it's the lowest mode, since T3 doesn't expose a default.
- Levels the agent doesn't offer are left out. Through an orchestrator they're capped by what it allows (T3's grant), as today.
- **Full access** is greyed with "Turn on in Settings first" until Settings → Quick Chat → Full
  access is on.
- Until card approvals work for an agent, **Ask** is left out for it and the default is
  **Edit automatically**, so nothing stalls with nobody to answer.

Mapping notes (**verify** each): Claude's `auto` and `dontAsk` modes and Codex's `granular`
approval policy don't fit a single level, so they're left out at first.

## Retries and duplicates

Without T3's request ids, a lost answer could mean a second agent starts. The rules:

- Claude: we pick the session id, so a retry with the same message resumes that session instead
  of starting a new one.
- Codex: reuse `clientUserMessageId` on a retry. Until we know Codex dedupes on it, an unclear
  launch is shown as "may have started" with the thread list refreshed, and Send asks before
  trying again.
- Never retry automatically. This keeps the current controller's rule.

## Images and Appshots

Codex and Claude both take images inline, so the T3 upload step goes away for them. The
validation in `quickchat/attachments.js` stays. Images to a running session are never sent as a
steer.

## Fan-out (later)

"Send to several": one prompt to 2–4 agents at once, each in its own git worktree
(`git worktree add`, named after the agent and a short id). Each gets an ordinary card. Only
offered inside a git repo. Comparing and merging the results is out of scope.

## Phases

1. Split T3 out behind `Destination` with no behavior change. Tests keep passing.
2. The Mode row becomes Access; drop the pills, the options dot and amber row values.
3. Codex sent directly, without the Ask level. The model menu gains provider groups, and
   Settings gains **Send through** (Directly / Orchestrator).
4. Claude sent directly, same limits.
5. Deny / Allow on cards and Agents rows, then the Ask level.
6. Gemini through ACP. Look at ACP for others.
7. Orca and herdr in the Orchestrator menu. herdr's `events.subscribe` as a card source.
8. Fan-out.

## To verify before building

- Claude: images in stream-json input; how `--permission-prompt-tool` works; what `--session-id`
  does when the id already exists.
- Codex: whether threads from the daemon show in the Codex app; whether `clientUserMessageId`
  dedupes; whether `codex app-server` is stable enough (it's marked experimental).
- Gemini: the ACP permission flow; whether `--session-id` plus `--resume` works headless.
- All: that hook events from these headless runs reach PokePets the same as interactive ones.
