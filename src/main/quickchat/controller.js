"use strict";
// Quick Chat's state in the main process: the draft (memory only), the remembered choices,
// and submission, with protection against duplicates.
//
// Where a message goes is a destination (./destinations): T3 Code today, with Claude Code, Codex
// and other orchestrators later. This file holds what's the same for all of them; the
// destination says what it offers, checks a choice against it, and sends it.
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
const { validateImages } = require("./attachments");
const { T3Destination, describe } = require("./destinations/t3");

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
   * @param {object} [o.destination]  Where messages go (see destinations/t3.js for the interface).
   * @param {import("../t3/connection").T3Connection} [o.connection]  Shorthand for a T3 destination.
   * @param {{ get(): object, set(patch: object): void }} o.memory  Remembered choices (settings).
   * @param {(info: object) => void} [o.onSent]
   * @param {() => number} [o.now]
   */
  constructor({ destination, connection, memory, onSent = () => {}, now = Date.now, newRequestId = model.newRequestId }) {
    Object.assign(this, { destination: destination ?? new T3Destination(connection), memory, onSent, now, newRequestId });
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
    const draft = this.draft;
    const sending = this.sending;
    const memory = this.#memory();
    const d = await this.destination.load({ refresh, recentProjects: memory.recentProjects });
    const base = { connection: d.view, draft, sending, memory };
    if (d.ready) return { ...base, ready: true, projects: d.projects, providers: d.providers };
    return { ...base, ready: false, ...(d.error ? { error: d.error } : {}) };
  }

  /** Try again after the Keychain said no: asks it once more, then reloads. */
  async unlock() {
    this.destination.unlock();
    return this.load();
  }

  /** Threads in a project, for the thread picker. */
  async threads(projectId, { refresh = false } = {}) {
    if (typeof projectId !== "string" || !projectId) throw new model.QuickChatError("Pick a project.");
    return this.destination.threads(projectId, { refresh });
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
    // Closing Quick Chat discards its images, so a send that carries them stops before it's sent.
    const closed = () => images.length > 0 && this.closedCount !== closedAt;
    const closedResult = { ok: false, error: "Quick Chat closed, so nothing was sent.", retrySafe: true };
    const dest = this.destination;
    try {
      let snap;
      try {
        snap = await dest.snapshot(choice, { images: images.length });
      } catch (err) {
        return { ok: false, error: `Nothing was sent. ${dest.describe(err, { phase: "check" })}`, retrySafe: true };
      }
      const clientRequestId = this.#requestIdFor(fp);
      // Check everything before uploading anything.
      const plan = dest.plan(choice, snap, { clientRequestId, attachments: dest.pendingAttachments(images) });
      const askFor = (p, extra = {}) => ({ ok: false, retrySafe: false, confirm: { token: this.#confirmToken(fp, p), thread: p.summary.thread, steers: p.summary.steers, maybeSent: this.maybeSent.has(fp), images: images.length, ...extra } });
      // A stale yes (the thread changed between the question and the click) asks again, saying so.
      if (plan.confirm && choice.confirmed !== this.#confirmToken(fp, plan)) return askFor(plan, choice.confirmed ? { changed: true } : {});

      const session = dest.sessionKey();
      let refs;
      try {
        refs = await this.#uploadAll(images, session, fp);
      } catch (err) {
        if (closed()) return closedResult;
        if (dest.sessionChanged(err)) return dest.sessionChangedResult();
        return { ok: false, error: dest.describe(err, { phase: "upload" }), retrySafe: true };
      }
      if (closed()) return closedResult;
      // The sign-in changed during the uploads: those ids belong to the old one.
      if (dest.sessionKey() !== session) return dest.sessionChangedResult();
      // Uploads can take a while. Look at the thread again right before the send, and if it
      // started or stopped running, or anything else the yes covered changed, ask again.
      let fresh = snap;
      if (plan.confirm) {
        try {
          fresh = await dest.recheck(choice, snap);
        } catch (err) {
          return { ok: false, error: `Couldn't check “${plan.summary.thread}” again before sending, so nothing was sent. ${dest.describe(err, { phase: "check" })}`, retrySafe: true };
        }
      }
      const final = dest.plan(choice, fresh, { clientRequestId, attachments: refs });
      const { summary, retryable } = final;
      if (final.confirm && choice.confirmed !== this.#confirmToken(fp, final)) return askFor(final, { changed: true });
      // Checked again with no await before the call: the window may have closed, or the sign-in
      // changed, during the recheck. The destination checks the sign-in once more as it sends.
      if (closed()) return closedResult;
      if (dest.sessionKey() !== session) return dest.sessionChangedResult();
      // Recorded before the call, so any outcome short of success keeps it.
      if (retryable) this.uncertain.set(fp, { clientRequestId, at: this.now() });
      let result;
      try {
        result = await dest.send(final, { sessionKey: refs.length ? session : undefined });
      } catch (err) {
        if (dest.sessionChanged(err)) return dest.sessionChangedResult();
        if (!retryable && !dest.notExecuted(err)) {
          // No request id for this send: a retry might send it twice, so it's flagged.
          this.maybeSent.add(fp);
          // If it did arrive, the destination has claimed these uploads; a retry uploads afresh.
          for (const d of digests) this.uploaded.delete(`${session}|${fp}|${d}`);
        }
        return { ok: false, error: dest.describe(err, { retryable }), retrySafe: retryable };
      }
      this.uncertain.delete(fp);
      this.maybeSent.delete(fp);
      for (const d of digests) this.uploaded.delete(`${session}|${fp}|${d}`); // claimed by the send now
      this.lastSent = { fingerprint: fp, at: this.now() };
      this.draft = "";
      // It was sent: nothing after this may turn it into an error that invites sending it again.
      try {
        this.remember({ ...choice, options: choice.threadId ? undefined : choice.options });
        const m = this.#memory();
        if (summary.projectId !== model.SCRATCH_ID) this.memory.set({ ...m, recentProjects: [summary.projectId, ...m.recentProjects.filter((id) => id !== summary.projectId)].slice(0, RECENT_PROJECTS) });
        dest.sent(summary);
        this.onSent({ summary, result });
      } catch (err) {
        console.error("[quick chat] after sending:", err?.message);
      }
      return { ok: true, summary, result: { threadId: result?.threadId ?? summary.threadId, delivery: result?.delivery ?? null } };
    } catch (err) {
      return { ok: false, error: dest.describe(err), retrySafe: !(err instanceof model.QuickChatError) };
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
      // Another sign-in's, or past the destination's clean-up of unclaimed uploads (T3: a day; kept well within).
      if (v.session !== session || now - v.at >= 12 * 3600e3) this.uploaded.delete(k);
    }
    const refs = [];
    for (const img of images) {
      const key = `${session}|${fp}|${img.sha256}`;
      let kept = this.uploaded.get(key);
      if (!kept) {
        let ref;
        try {
          ref = await this.destination.uploadImage(img);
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

module.exports = { QuickChat, fingerprint, describe };
