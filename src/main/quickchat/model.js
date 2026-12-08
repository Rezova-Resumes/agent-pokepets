"use strict";
// Quick Chat's rules, kept free of Electron so they can be tested: which projects, threads,
// models and modes the composer offers, and how a submission becomes exactly one T3 call.
//
// The renderer sends only ids and choices. Everything is checked here against what T3 itself
// returned (projects, threads, capabilities) and against the access level T3 granted, so a
// renderer can't make the app send anything T3 didn't offer, or run above that level.

const crypto = require("node:crypto");

const MAX_PROMPT_CHARS = 120_000; // T3's limit for a message
const MAX_TITLE_CHARS = 80;
const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const RUNTIME_LABELS = { "approval-required": "Approval required", "auto-accept-edits": "Auto-accept edits", auto: "Auto", "full-access": "Full access" };
const rank = (m) => RUNTIME_MODES.indexOf(m);
// Options that set an agent's own session mode, which can skip approvals. T3 only accepts them
// from full-access sign-ins, so they're hidden below that.
const SESSION_MODE_OPTIONS = new Set(["mode", "_t3/session-mode"]);
const EFFORT = /^(reasoningEffort|effort|effortLevel|thought_level|thinkingLevel|thinking_effort)$/i;
const OPTION_LABELS = { serviceTier: "Speed", fastMode: "Fast mode", ultracode: "Ultracode", thinking: "Thinking", mode: "Agent mode", autopilot: "Autopilot" };

class QuickChatError extends Error {
  constructor(message, code = "invalid") {
    super(message);
    this.code = code;
  }
}
const invalid = (m) => {
  throw new QuickChatError(m);
};

/** A readable label for an option value ("xhigh" → "Extra high"). */
function valueLabel(v) {
  if (v === true) return "On";
  if (v === false) return "Off";
  const known = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", ultrathink: "Ultrathink", none: "None", auto: "Auto", default: "Default", priority: "Priority" };
  return known[v] ?? String(v).replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** Runtime modes the composer may offer: within the grant, and ones the provider supports. */
function allowedRuntimeModes(access, provider) {
  if (!RUNTIME_MODES.includes(access)) return [];
  const supported = provider?.runtimeModes?.length ? provider.runtimeModes : RUNTIME_MODES;
  return RUNTIME_MODES.filter((m) => rank(m) <= rank(access) && supported.includes(m));
}

/** Providers that can start a thread now, with at least one model. */
function usableProviders(caps) {
  return (caps?.providers ?? []).filter((p) => Array.isArray(p.models) && p.models.length > 0 && (p.constraints ?? []).length === 0);
}

/** A model's options, split into thinking effort and the rest. Single-choice options are left out. */
function modelOptions(model, { access } = {}) {
  const opts = (model?.options ?? []).filter((o) => Array.isArray(o.values) && o.values.length > 1);
  const visible = opts.filter((o) => access === "full-access" || !SESSION_MODE_OPTIONS.has(o.id));
  const effort = visible.find((o) => EFFORT.test(o.id)) ?? null;
  const label = (o) => (o === effort ? "Thinking" : OPTION_LABELS[o.id] ?? valueLabel(o.id.replace(/([a-z])([A-Z])/g, "$1 $2")));
  const describe = (o) => ({ id: o.id, label: label(o), default: o.default ?? o.values[0], values: o.values.map((v) => ({ value: v, label: valueLabel(v) })) });
  return { effort: effort && describe(effort), others: visible.filter((o) => o !== effort).map(describe) };
}

/** T3's "No project" folder: scratch work outside any repository. */
const isScratch = (p) => p.title === "No project" || /\/\.t3\/scratch\/?$/.test(p.workspaceRoot ?? "");
/** Stands in for the scratch project when T3 hasn't made one yet; launches with `scratch: true`. */
const SCRATCH_ID = "scratch";

/**
 * Projects for the picker: scratch first (Quick Chat's default), then pinned in T3, then
 * recently used here, then the rest by last update.
 */
function sortProjects(projects, recentIds = []) {
  const live = (projects ?? []).filter((p) => p && typeof p.id === "string" && !p.archivedAt && !p.deletedAt);
  const recent = new Map(recentIds.map((id, i) => [id, i]));
  const group = (p) => (isScratch(p) ? -1 : p.pinnedAt ? 0 : recent.has(p.id) ? 1 : 2);
  const order = (p) => (p.pinnedAt ? -Date.parse(p.pinnedAt) : recent.has(p.id) ? recent.get(p.id) : -Date.parse(p.updatedAt ?? 0)) || 0;
  const out = live
    .map((p) => ({ p, g: group(p), o: order(p) }))
    .sort((a, b) => a.g - b.g || a.o - b.o || String(a.p.title).localeCompare(String(b.p.title)))
    .map(({ p }) => ({ id: p.id, title: isScratch(p) ? "No project" : p.title, path: p.workspaceRoot ?? null, scratch: isScratch(p), pinned: Boolean(p.pinnedAt), recent: recent.has(p.id), defaultModel: p.defaultModelSelection ?? null }));
  if (!out.some((p) => p.scratch)) out.unshift({ id: SCRATCH_ID, title: "No project", path: null, scratch: true, pinned: false, recent: false, defaultModel: null });
  return out;
}

const ACTIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);

/** Threads for the picker: top-level, not archived, newest first. Marks ones above the grant. */
function threadChoices(list, access) {
  return (list?.threads ?? [])
    .filter((t) => t && typeof t.threadId === "string" && t.relationshipToParent !== "subagent" && !t.archived)
    .map((t) => ({
      id: t.threadId,
      title: t.title || "Untitled thread",
      status: t.status ?? null,
      busy: ACTIVE.has(t.status),
      runtimeMode: t.runtimeMode ?? null,
      model: t.model ?? null,
      providerInstanceId: t.providerInstanceId ?? null,
      updatedAt: t.updatedAt ?? null,
      // T3 refuses sends to a thread that runs with more than this sign-in may use.
      blocked: RUNTIME_MODES.includes(t.runtimeMode) && rank(t.runtimeMode) > rank(access) ? `Runs with ${RUNTIME_LABELS[t.runtimeMode]}, more than this sign-in allows` : null,
    }));
}

/** A thread title from the prompt's first line. */
function titleFrom(prompt) {
  const line = String(prompt).trim().split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : line || "Quick Chat";
}

const newRequestId = () => `pokepets-qc-${crypto.randomUUID()}`;

/**
 * Turns the composer's choices into one T3 tool call, checking each against T3's own data.
 * @param {object} input
 * @param {{ prompt: string, projectId: string, threadId?: string|null, providerInstanceId?: string, model?: string, options?: Record<string, string|boolean>, runtimeMode?: string }} input.choice
 * @param {string} input.access        The level T3 granted.
 * @param {object} input.caps          orchestrator_capabilities.
 * @param {object[]} input.projects    t3_project_list projects.
 * @param {object} [input.threads]     t3_thread_list for the project, for existing threads.
 * @param {string} input.clientRequestId  Reused for a retry of the same submission, so T3 runs it once.
 * @param {object[]} [input.attachments]   T3 attachment references (uploaded images), up to 8.
 * @returns {{ tool: string, args: object, summary: object }}
 */
function buildSubmission({ choice, access, caps, projects, threads, clientRequestId, attachments = [] }) {
  if (!choice || typeof choice !== "object") invalid("Nothing to send.");
  const prompt = typeof choice.prompt === "string" ? choice.prompt.trim() : "";
  if (!prompt && !attachments.length) invalid("Type a message first.");
  if (attachments.length > 8) invalid("Up to 8 images per message.");
  if (prompt.length > MAX_PROMPT_CHARS) invalid(`That's ${prompt.length.toLocaleString()} characters; T3 accepts up to ${MAX_PROMPT_CHARS.toLocaleString()}.`);
  if (!RUNTIME_MODES.includes(access)) invalid(access === "read-only" ? "This T3 sign-in is read only, so it can't send messages. Connect again with Approval required." : "Connect T3 Code in Settings first.");
  if (typeof clientRequestId !== "string" || !/^[\w.:-]{8,256}$/.test(clientRequestId)) invalid("Missing request id.");
  const project = choice.projectId === SCRATCH_ID ? { id: SCRATCH_ID, title: "No project" } : (projects ?? []).find((p) => p.id === choice.projectId && !p.archivedAt && !p.deletedAt);
  if (!project) invalid("Pick a project.");
  const where = project.id === SCRATCH_ID ? { scratch: true } : { projectId: project.id };

  if (choice.threadId) {
    if (project.id === SCRATCH_ID) invalid("That thread isn't in this project anymore. Pick it again.");
    const thread = threadChoices(threads, access).find((t) => t.id === choice.threadId);
    if (!thread) invalid("That thread isn't in this project anymore. Pick it again.");
    if (thread.blocked) invalid(`${thread.blocked}.`);
    const summary = { kind: "send", projectId: project.id, project: project.title, providerInstanceId: thread.providerInstanceId, threadId: thread.id, thread: thread.title, queued: thread.busy };
    if (attachments.length) {
      // T3 sends images to an existing thread only with mode "auto", which steers a running
      // agent, and takes no request id. The controller asks before using it (see controller.js).
      return {
        tool: "t3_thread_send_attachments",
        args: { threadId: thread.id, ...(prompt ? { message: prompt } : {}), attachments },
        summary: { ...summary, kind: "send-attachments", queued: false, steers: thread.busy, images: attachments.length },
        retryable: false,
      };
    }
    // Always "queue": a running agent is never steered or interrupted. It gets the message
    // as its next turn.
    return {
      tool: "t3_thread_send",
      args: { threadId: thread.id, message: prompt, mode: "queue", clientRequestId },
      summary,
      retryable: true,
    };
  }

  const provider = usableProviders(caps).find((p) => p.providerInstanceId === choice.providerInstanceId);
  if (!provider) invalid("Pick a model.");
  const model = provider.models.find((m) => m.id === choice.model);
  if (!model) invalid("That model isn't available anymore. Pick it again.");
  const modes = allowedRuntimeModes(access, provider);
  if (!modes.length) invalid(`${provider.displayName ?? provider.providerInstanceId} has no runtime mode this sign-in may use.`);
  const runtimeMode = choice.runtimeMode ?? modes[0];
  if (!modes.includes(runtimeMode)) invalid(`${RUNTIME_LABELS[runtimeMode] ?? "That mode"} is more than this sign-in allows, or this model doesn't offer it.`);

  // Only options T3 advertised for this model, with advertised values, and only ones that
  // differ from the default, so T3's defaults apply otherwise.
  const { effort, others } = modelOptions(model, { access });
  const allowed = new Map([effort, ...others].filter(Boolean).map((o) => [o.id, o]));
  const options = [];
  for (const [id, value] of Object.entries(choice.options ?? {})) {
    const o = allowed.get(id);
    if (!o) invalid(`${id} isn't an option for this model.`);
    if (!o.values.some((v) => v.value === value)) invalid(`${valueLabel(value)} isn't a choice for ${o.label}.`);
    if (value !== o.default) options.push({ id, value });
  }
  const modelSelection = { instanceId: provider.providerInstanceId, model: model.id, ...(options.length ? { options } : {}) };
  return {
    tool: "t3_thread_launch",
    args: { ...where, title: titleFrom(prompt || "Image"), ...(prompt ? { message: prompt } : {}), ...(attachments.length ? { attachments } : {}), modelSelection, runtimeMode, interactionMode: "default", clientRequestId },
    retryable: true,
    summary: { kind: "launch", images: attachments.length, projectId: project.id, project: project.title, providerInstanceId: provider.providerInstanceId, title: titleFrom(prompt || "Image"), provider: provider.displayName ?? provider.providerInstanceId, model: model.label ?? model.id, runtimeMode, options },
  };
}

module.exports = {
  buildSubmission,
  allowedRuntimeModes,
  usableProviders,
  modelOptions,
  sortProjects,
  threadChoices,
  titleFrom,
  valueLabel,
  newRequestId,
  QuickChatError,
  SCRATCH_ID,
  isScratch,
  RUNTIME_MODES,
  RUNTIME_LABELS,
  MAX_PROMPT_CHARS,
};
