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
// uploaded but whose message didn't go through is reused on the next try of the same message,
// to the same target, on the same T3 sign-in, instead of uploaded again; a different message,
// target or sign-in never sees them. They're dropped when Quick Chat closes, after an unclear
// send to a thread, and after 12 hours. Closing Quick Chat mid-send stops a send with images
// before it reaches T3. A new thread with images is as safe to retry as one without (same
// request id).
// Images to an existing thread use T3's attachment send, which steers a running agent and can't
// be deduplicated, so it needs an explicit confirmation each time, and again after an unclear
// outcome. The thread is looked up again right before that send, after the uploads, and if its
// state changed since the yes, it asks again instead of sending.

const crypto = require("node:crypto");
const model = require("./model");
const { validateImages, AttachmentError } = require("./attachments");
const { McpNotExecutedError, McpAuthError, McpToolError, McpProtocolError } = require("../t3/mcp");
const { T3Unavailable, T3Untrusted } = require("../t3/server");
const { SessionChanged } = require("../t3/connection");

/** The sign-in changed or ended mid-send. Nothing was sent: its uploads belong to the old one. */
function sessionChanged(connection) {
  return connection.sessionKey() ? { ok: false, error: "The T3 Code sign-in changed while sending, so nothing was sent. Press Send to try again.", retrySafe: true } : { ok: false, error: "Signed out of T3 Code, so nothing was sent. Connect again in Settings.", retrySafe: false };
}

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
    this.uploaded = new Map(); // session|fingerprint|sha256 → { ref, at }: uploads whose message hasn't gone through
    this.maybeSent = new Set(); // fingerprints of image sends to a thread whose outcome is unknown
    this.lastSent = null; // { fingerprint, at }
    this.closedCount = 0; // bumped when Quick Chat closes, so a send with images in flight stops
  }

  setDraft(text) {
    this.draft = typeof text === "string" ? text.slice(0, model.MAX_PROMPT_CHARS + 1000) : "";
  }

  /** What the composer shows. Never includes a token. */
  async load({ refresh = false } = {}) {
    // Opening Quick Chat is when a stored sign-in is first needed. You asked for it and the
    // app's other windows are long up by then, so a Keychain prompt here can't keep the pet or
    // the menu bar icon from appearing. Tried once per launch; Try again (unlock) asks again.
    if (this.connection.view().status === "locked") this.connection.unlock();
    const c = this.connection.view();
    const base = { connection: { status: c.status, access: c.access, error: c.error, label: c.label, readIssue: c.readIssue ?? null }, draft: this.draft, sending: this.sending, memory: this.#memory() };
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

  /** Try again after the Keychain said no: asks it once more, then reloads. */
  async unlock() {
    this.connection.unlock({ retry: true });
    return this.load();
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

  /** Quick Chat closed: its images are gone, so are their upload references. */
  discardImages() {
    this.closedCount++;
    this.uploaded.clear();
  }

  /**
   * Sends once. Resolves { ok: true, result, summary }, { ok: false, error }, or
   * { ok: false, confirm } when images to an existing thread need an explicit yes first:
   * call again with `choice.confirmed` set to the `confirm.token` it returned.
   * `retrySafe` means pressing Send again can't run it twice.
   */
  async submit(choice) {
    if (this.sending) return { ok: false, error: "Already sending.", retrySafe: false };
    // A yes is only ever given for images; without them it isn't the message that was confirmed.
    if (choice?.confirmed && !(Array.isArray(choice.images) && choice.images.length)) return { ok: false, error: "The images were removed. Check the message and press Send again.", retrySafe: true };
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
    const closedAt = this.closedCount;
    // Closing Quick Chat discards its images, so a send that carries them stops before reaching T3.
    const closed = () => images.length > 0 && this.closedCount !== closedAt;
    const closedResult = { ok: false, error: "Quick Chat closed, so nothing was sent.", retrySafe: true };
    try {
      const access = this.connection.view().access;
      const toThread = Boolean(choice?.threadId) && choice.projectId !== model.SCRATCH_ID;
      let projects, caps, threads;
      try {
        [projects, caps, threads] = await Promise.all([
          this.connection.projects(),
          this.connection.capabilities(),
          // Fresh for images to a thread, so the "it's running" warning is current.
          toThread ? this.connection.threads({ projectId: choice.projectId, refresh: images.length > 0 }) : null,
        ]);
      } catch (err) {
        return { ok: false, error: `Nothing was sent. ${describe(err, { phase: "check" })}`, retrySafe: true };
      }
      const clientRequestId = this.#requestIdFor(fp);
      const placeholders = images.map((i) => ({ type: "image", id: "pending", name: i.name, mimeType: i.mimeType, sizeBytes: i.sizeBytes }));
      // Check everything before uploading anything.
      const plan = model.buildSubmission({ choice, access, caps, projects: projects?.projects, threads, clientRequestId, attachments: placeholders });
      const askFor = (p, extra = {}) => ({ ok: false, retrySafe: false, confirm: { token: this.#confirmToken(fp, p), thread: p.summary.thread, steers: p.summary.steers, maybeSent: this.maybeSent.has(fp), images: images.length, ...extra } });
      // A stale yes (the thread changed between the question and the click) asks again, saying so.
      if (plan.tool === "t3_thread_send_attachments" && choice.confirmed !== this.#confirmToken(fp, plan)) return askFor(plan, choice.confirmed ? { changed: true } : {});

      const session = this.connection.sessionKey();
      let refs;
      try {
        refs = await this.#uploadAll(images, session, fp);
      } catch (err) {
        if (closed()) return closedResult;
        if (err instanceof SessionChanged) return sessionChanged(this.connection);
        return { ok: false, error: describe(err, { phase: "upload" }), retrySafe: true };
      }
      if (closed()) return closedResult;
      // The sign-in changed during the uploads: those ids belong to the old one.
      if (this.connection.sessionKey() !== session) return sessionChanged(this.connection);
      // Uploads can take a while. Look at the thread again right before the send, and if it
      // started or stopped running, or anything else the yes covered changed, ask again.
      let fresh = threads;
      if (plan.tool === "t3_thread_send_attachments") {
        try {
          fresh = await this.connection.threads({ projectId: choice.projectId, refresh: true });
        } catch (err) {
          return { ok: false, error: `Couldn't check “${plan.summary.thread}” again before sending, so nothing was sent. ${describe(err, { phase: "check" })}`, retrySafe: true };
        }
      }
      const { tool, args, summary, retryable } = model.buildSubmission({ choice, access, caps, projects: projects?.projects, threads: fresh, clientRequestId, attachments: refs });
      if (tool === "t3_thread_send_attachments") {
        const now = { tool, summary };
        if (choice.confirmed !== this.#confirmToken(fp, now)) return askFor(now, { changed: true });
      }
      // Checked again with no await before the call: the window may have closed, or the sign-in
      // changed, during the recheck. connection.call checks the sign-in once more after it has a client.
      if (closed()) return closedResult;
      if (this.connection.sessionKey() !== session) return sessionChanged(this.connection);
      // Recorded before the call, so any outcome short of success keeps it.
      if (retryable) this.uncertain.set(fp, { clientRequestId, at: this.now() });
      let result;
      try {
        // Resent only if T3 confirms it didn't run, and only with a request id.
        result = await this.connection.call(tool, args, { resendIfNotExecuted: retryable, ...(refs.length ? { sessionKey: session } : {}) });
      } catch (err) {
        if (err instanceof SessionChanged) return sessionChanged(this.connection);
        if (!retryable && !(err instanceof McpNotExecutedError)) {
          // No request id for T3's attachment send: a retry might send it twice, so it's flagged.
          this.maybeSent.add(fp);
          // If it did arrive, T3 has claimed these uploads; a retry uploads afresh.
          for (const d of digests) this.uploaded.delete(`${session}|${fp}|${d}`);
        }
        return { ok: false, error: describe(err, { retryable }), retrySafe: retryable };
      }
      this.uncertain.delete(fp);
      this.maybeSent.delete(fp);
      for (const d of digests) this.uploaded.delete(`${session}|${fp}|${d}`); // T3 has claimed them now
      this.lastSent = { fingerprint: fp, at: this.now() };
      this.draft = "";
      // It was sent: nothing after this may turn it into an error that invites sending it again.
      try {
        this.remember({ ...choice, options: choice.threadId ? undefined : choice.options });
        const m = this.#memory();
        if (summary.projectId !== model.SCRATCH_ID) this.memory.set({ ...m, recentProjects: [summary.projectId, ...m.recentProjects.filter((id) => id !== summary.projectId)].slice(0, RECENT_PROJECTS) });
        this.connection.cache.delete(`threads:${summary.projectId}`);
        this.onSent({ summary, result });
      } catch (err) {
        console.error("[quick chat] after sending:", err?.message);
      }
      return { ok: true, summary, result: { threadId: result?.threadId ?? summary.threadId, delivery: result?.delivery ?? null } };
    } catch (err) {
      return { ok: false, error: describe(err), retrySafe: !(err instanceof model.QuickChatError) };
    } finally {
      this.sending = false;
      if (this.closedCount !== closedAt) this.uploaded.clear(); // closed mid-send: drop what it uploaded
    }
  }

  /** A yes covers this exact message, images, target, whether it steers, and whether it may already have arrived. */
  #confirmToken(fp, plan) {
    return crypto.createHash("sha256").update(`${fp}|${plan.summary.steers ? "steer" : "idle"}|${this.maybeSent.has(fp) ? "again" : "once"}`).digest("hex").slice(0, 32);
  }

  /**
   * Uploads each image once per submission and sign-in, reusing what an earlier try of the same
   * submission already uploaded.
   */
  async #uploadAll(images, session, fp) {
    const now = this.now();
    for (const [k, v] of this.uploaded) {
      // Another sign-in's, or past T3's clean-up of unclaimed uploads (a day; kept well within).
      if (v.session !== session || now - v.at >= 12 * 3600e3) this.uploaded.delete(k);
    }
    const refs = [];
    for (const img of images) {
      const key = `${session}|${fp}|${img.sha256}`;
      let kept = this.uploaded.get(key);
      if (!kept) {
        let ref;
        try {
          ref = await this.connection.uploadImage(img);
        } catch (err) {
          err.imageName = img.name;
          throw err;
        }
        while (this.uploaded.size >= MAX_UPLOADED) this.uploaded.delete(this.uploaded.keys().next().value);
        kept = { ref, session, at: this.now() };
        this.uploaded.set(key, kept);
      }
      refs.push(kept.ref);
    }
    return refs;
  }
}

function sanitizeOptions(o) {
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => typeof k === "string" && k.length < 64 && (typeof v === "string" || typeof v === "boolean")));
}

/**
 * A message for the composer.
 * `phase: "upload"`: nothing was sent yet. `retryable: false`: T3's attachment send, which has no
 * request id, so an unclear outcome can't be made safe to retry and must never claim it is.
 */
function describe(err, { phase = "send", retryable = true } = {}) {
  // Raised before anything is sent, so it's the same message in every phase.
  if (err?.code === "keychain_locked") return err.message;
  if (phase === "check") return err instanceof McpAuthError ? "T3 Code ended this sign-in. Connect again in Settings." : `${(err?.message ?? "Something went wrong.").replace(/\.?$/, ".")} Press Send to try again.`;
  if (phase === "upload") {
    if (err instanceof McpAuthError) return "T3 Code ended this sign-in. Connect again in Settings.";
    const what = err?.imageName ? `upload ${err.imageName}` : "upload an image";
    const why = err instanceof McpToolError ? `T3 Code: ${err.message}` : err?.message ?? "Something went wrong.";
    return `Couldn't ${what}, so nothing was sent. ${why.replace(/\.?$/, ".")} Press Send to try again.`;
  }
  if (err instanceof model.QuickChatError || err instanceof AttachmentError) return err.message;
  if (err instanceof McpNotExecutedError) return "T3 Code restarted its connection, so nothing was sent. Press Send to try again.";
  if (err instanceof McpAuthError) return "T3 Code ended this sign-in. Connect again in Settings.";
  if (err instanceof McpToolError) return `T3 Code: ${err.message}`;
  if (err instanceof T3Untrusted) return err.message;
  const base = (err?.message ?? "Something went wrong.").replace(/\.?$/, ".");
  if (!retryable) return `${base} T3 Code may still have received it, and this kind of send can't be checked or protected against duplicates. Look in the thread before sending again; sending again may deliver it twice.`;
  if (err instanceof McpProtocolError || err instanceof T3Unavailable) return `${base} T3 Code may still have received it; pressing Send again won't send it twice.`;
  return err?.message ?? "Something went wrong.";
}

module.exports = { QuickChat, fingerprint, describe };
