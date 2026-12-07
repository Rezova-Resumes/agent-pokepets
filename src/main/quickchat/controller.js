"use strict";
// Quick Chat's state in the main process: the draft (memory only), the remembered choices,
// and submission, with protection against duplicates.
//
// Duplicate protection:
// - One submission at a time.
// - Each submission gets a clientRequestId. T3 runs a launch or send with the same id only once.
//   Every submission that didn't clearly succeed keeps its id, keyed by its message and target,
//   so sending it again later reuses that id and can't start a second agent, even if other
//   messages were sent in between. A failure is never taken as proof that nothing ran: the ids
//   are dropped only after a success, or after a day.
// - The client never resends by itself, except when T3 confirms the call didn't run.
// - The same message to the same target right after it was sent is refused for a few seconds.
//
// Images are checked here, then uploaded only when you press Send, each once: an image that
// uploaded but whose message didn't go through is reused on the next try instead of uploaded
// again. A new thread with images is as safe to retry as one without (same request id).
// Images to an existing thread use T3's attachment send, which steers a running agent and can't
// be deduplicated, so it needs an explicit confirmation each time, and again after an unclear
// outcome.

const crypto = require("node:crypto");
const model = require("./model");
const { validateImages, AttachmentError } = require("./attachments");
const { McpNotExecutedError, McpAuthError, McpToolError, McpProtocolError } = require("../t3/mcp");
const { T3Unavailable, T3Untrusted } = require("../t3/server");

const RECENT_PROJECTS = 8;
const RESEND_GUARD_MS = 10_000;
const KEEP_REQUEST_IDS_MS = 24 * 3600 * 1000;
const MAX_UNCERTAIN = 100;

/** Same message, images and target: a retry of the same submission. */
const fingerprint = (c, digests = []) => JSON.stringify([String(c.prompt ?? "").trim(), c.projectId, c.threadId ?? null, c.providerInstanceId ?? null, c.model ?? null, c.options ?? {}, c.runtimeMode ?? null, digests]);
const MAX_UPLOADED = 64;

class QuickChat {
  /**
   * @param {object} o
   * @param {import("../t3/connection").T3Connection} o.connection
   * @param {{ get(): object, set(patch: object): void }} o.memory  Remembered choices (settings).
   * @param {(info: object) => void} [o.onSent]
   * @param {() => number} [o.now]
   */
  constructor({ connection, memory, onSent = () => {}, now = Date.now, newRequestId = model.newRequestId }) {
    Object.assign(this, { connection, memory, onSent, now, newRequestId });
    this.draft = ""; // never written to disk
    this.sending = false;
    this.uncertain = new Map(); // fingerprint → { clientRequestId, at }: submissions that didn't clearly succeed
    this.uploaded = new Map(); // sha256 → T3 attachment reference, for images whose message hasn't gone through
    this.maybeSent = new Set(); // fingerprints of image sends to a thread whose outcome is unknown
    this.lastSent = null; // { fingerprint, at }
  }

  setDraft(text) {
    this.draft = typeof text === "string" ? text.slice(0, model.MAX_PROMPT_CHARS + 1000) : "";
  }

  /** What the composer shows. Never includes a token. */
  async load({ refresh = false } = {}) {
    const c = this.connection.view();
    const base = { connection: { status: c.status, access: c.access, error: c.error, label: c.label }, draft: this.draft, sending: this.sending, memory: this.#memory() };
    if (c.status !== "connected") return { ...base, ready: false };
    if (c.access === "read-only") return { ...base, ready: false };
    try {
      const [projects, caps] = await Promise.all([this.connection.projects({ refresh }), this.connection.capabilities({ refresh })]);
      const providers = model.usableProviders(caps).map((p) => ({
        id: p.providerInstanceId,
        name: p.displayName ?? p.providerInstanceId,
        driver: p.driverKind,
        runtimeModes: model.allowedRuntimeModes(c.access, p).map((m) => ({ value: m, label: model.RUNTIME_LABELS[m] })),
        models: p.models.map((m) => ({ id: m.id, label: m.label ?? m.id, ...model.modelOptions(m, { access: c.access }) })),
      }));
      return { ...base, ready: true, projects: model.sortProjects(projects?.projects, this.#memory().recentProjects), providers };
    } catch (err) {
      return { ...base, ready: false, error: describe(err) };
    }
  }

  /** Threads in a project, for the thread picker. */
  async threads(projectId, { refresh = false } = {}) {
    if (typeof projectId !== "string" || !projectId) throw new model.QuickChatError("Pick a project.");
    if (projectId === model.SCRATCH_ID) return [];
    const list = await this.connection.threads({ projectId, refresh });
    return model.threadChoices(list, this.connection.view().access);
  }

  #memory() {
    const m = this.memory.get() ?? {};
    return {
      projectId: typeof m.projectId === "string" ? m.projectId : null,
      providerInstanceId: typeof m.providerInstanceId === "string" ? m.providerInstanceId : null,
      model: typeof m.model === "string" ? m.model : null,
      options: m.options && typeof m.options === "object" ? m.options : {},
      runtimeMode: model.RUNTIME_MODES.includes(m.runtimeMode) ? m.runtimeMode : null,
      recentProjects: Array.isArray(m.recentProjects) ? m.recentProjects.filter((x) => typeof x === "string").slice(0, RECENT_PROJECTS) : [],
    };
  }

  /** The request id for this message and target: the earlier one if it's still uncertain. */
  #requestIdFor(fp) {
    const now = this.now();
    for (const [k, v] of this.uncertain) if (now - v.at > KEEP_REQUEST_IDS_MS) this.uncertain.delete(k);
    while (this.uncertain.size >= MAX_UNCERTAIN) this.uncertain.delete(this.uncertain.keys().next().value);
    return this.uncertain.get(fp)?.clientRequestId ?? this.newRequestId();
  }

  /** Remembers picks as they're made, so the next Quick Chat starts with them. */
  remember(choice) {
    const m = this.#memory();
    const next = { ...m };
    if (typeof choice?.projectId === "string") next.projectId = choice.projectId;
    if (typeof choice?.providerInstanceId === "string") next.providerInstanceId = choice.providerInstanceId;
    if (typeof choice?.model === "string") next.model = choice.model;
    if (choice?.options && typeof choice.options === "object") next.options = { ...m.options, [`${choice.providerInstanceId}/${choice.model}`]: sanitizeOptions(choice.options) };
    if (model.RUNTIME_MODES.includes(choice?.runtimeMode)) next.runtimeMode = choice.runtimeMode;
    this.memory.set(next);
  }

  /**
   * Sends once. Resolves { ok: true, result, summary } or { ok: false, error, retrySafe }.
   * `retrySafe` means pressing Send again can't run it twice.
   */
  /**
   * Sends once. Resolves { ok: true, result, summary }, { ok: false, error }, or
   * { ok: false, confirm } when images to an existing thread need an explicit yes first:
   * call again with `choice.confirmed` set to the `confirm.token` it returned.
   */
  async submit(choice) {
    if (this.sending) return { ok: false, error: "Already sending.", retrySafe: false };
    let images;
    try {
      images = validateImages(choice?.images);
    } catch (err) {
      return { ok: false, error: err.message, retrySafe: false };
    }
    const digests = images.map((i) => i.sha256);
    const fp = fingerprint(choice ?? {}, digests);
    if (this.lastSent && this.lastSent.fingerprint === fp && this.now() - this.lastSent.at < RESEND_GUARD_MS) {
      return { ok: false, error: "That was just sent.", retrySafe: false };
    }
    this.sending = true;
    try {
      const access = this.connection.view().access;
      const toThread = Boolean(choice?.threadId) && choice.projectId !== model.SCRATCH_ID;
      const [projects, caps, threads] = await Promise.all([
        this.connection.projects(),
        this.connection.capabilities(),
        // Fresh for images to a thread, so the "it's running" warning is current.
        toThread ? this.connection.threads({ projectId: choice.projectId, refresh: images.length > 0 }) : null,
      ]);
      const clientRequestId = this.#requestIdFor(fp);
      const placeholders = images.map((i) => ({ type: "image", id: "pending", name: i.name, mimeType: i.mimeType, sizeBytes: i.sizeBytes }));
      // Check everything before uploading anything.
      const plan = model.buildSubmission({ choice, access, caps, projects: projects?.projects, threads, clientRequestId, attachments: placeholders });
      if (plan.tool === "t3_thread_send_attachments") {
        // Tied to this exact message, images, thread state and history: a yes for one isn't a yes for another.
        const token = crypto.createHash("sha256").update(`${fp}|${plan.summary.steers ? "steer" : "idle"}|${this.maybeSent.has(fp) ? "again" : "once"}`).digest("hex").slice(0, 32);
        if (choice.confirmed !== token) {
          return { ok: false, retrySafe: false, confirm: { token, thread: plan.summary.thread, steers: plan.summary.steers, maybeSent: this.maybeSent.has(fp), images: images.length } };
        }
      }

      const refs = [];
      for (const img of images) {
        const kept = this.uploaded.get(img.sha256);
        // T3 removes unclaimed uploads after a day; reuse only well within that.
        refs.push(kept && this.now() - kept.at < 12 * 3600e3 ? kept.ref : await this.#upload(img));
      }
      const { tool, args, summary, retryable } = model.buildSubmission({ choice, access, caps, projects: projects?.projects, threads, clientRequestId, attachments: refs });
      // Recorded before the call, so any outcome short of success keeps it.
      if (retryable) this.uncertain.set(fp, { clientRequestId, at: this.now() });
      let result;
      try {
        // Resent only if T3 confirms it didn't run, and only with a request id.
        result = await this.connection.call(tool, args, { resendIfNotExecuted: retryable });
      } catch (err) {
        // No request id for T3's attachment send: a retry might send it twice, so it's flagged.
        if (!retryable && !(err instanceof McpNotExecutedError)) this.maybeSent.add(fp);
        return { ok: false, error: describe(err), retrySafe: retryable };
      }
      this.uncertain.delete(fp);
      this.maybeSent.delete(fp);
      for (const d of digests) this.uploaded.delete(d); // T3 has claimed them now
      this.lastSent = { fingerprint: fp, at: this.now() };
      this.draft = "";
      this.remember({ ...choice, options: choice.threadId ? undefined : choice.options });
      const m = this.#memory();
      if (summary.projectId !== model.SCRATCH_ID) this.memory.set({ ...m, recentProjects: [summary.projectId, ...m.recentProjects.filter((id) => id !== summary.projectId)].slice(0, RECENT_PROJECTS) });
      this.connection.cache.delete(`threads:${summary.projectId}`);
      this.onSent({ summary, result });
      return { ok: true, summary, result: { threadId: result?.threadId ?? summary.threadId, delivery: result?.delivery ?? null } };
    } catch (err) {
      return { ok: false, error: describe(err), retrySafe: !(err instanceof model.QuickChatError) };
    } finally {
      this.sending = false;
    }
  }

  /** Uploads one image and remembers it until a message that uses it goes through. */
  async #upload(img) {
    const ref = await this.connection.uploadImage(img);
    while (this.uploaded.size >= MAX_UPLOADED) this.uploaded.delete(this.uploaded.keys().next().value);
    this.uploaded.set(img.sha256, { ref, at: this.now() });
    return ref;
  }

}

function sanitizeOptions(o) {
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => typeof k === "string" && k.length < 64 && (typeof v === "string" || typeof v === "boolean")));
}

/** A message for the composer. */
function describe(err) {
  if (err instanceof model.QuickChatError || err instanceof AttachmentError) return err.message;
  if (err instanceof McpNotExecutedError) return "T3 Code restarted its connection, so nothing was sent. Press Send to try again.";
  if (err instanceof McpAuthError) return "T3 Code ended this sign-in. Connect again in Settings.";
  if (err instanceof McpToolError) return `T3 Code: ${err.message}`;
  if (err instanceof McpProtocolError || err instanceof T3Unavailable) return `${err.message} T3 Code may still have received it; pressing Send again won't send it twice.`;
  if (err instanceof T3Untrusted) return err.message;
  return err?.message ?? "Something went wrong.";
}

module.exports = { QuickChat, fingerprint, describe };
