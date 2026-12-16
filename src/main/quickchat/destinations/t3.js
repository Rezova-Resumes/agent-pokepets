"use strict";
// T3 Code as a Quick Chat destination (an orchestrator): everything Quick Chat needs from T3,
// behind the interface the controller uses for every destination.
//
// The controller keeps what's the same everywhere: the draft, one send at a time, request ids
// for retries, the resend guard, and which images were already uploaded for a submission. A
// destination says what it offers, checks a choice against that, and sends it.
//
// Interface (later destinations implement the same methods):
//   id, kind, label
//   view()                          → { status, access, error, label, readIssue }
//   load({ refresh, recentProjects }) → { view, ready, projects?, providers?, error? }
//   unlock()                        → asks the keyring again (T3 only)
//   threads(projectId, { refresh }) → threads Quick Chat may send to
//   snapshot(choice, { images })    → what plan() checks a choice against
//   recheck(choice, snapshot)       → the same, fresh, right before a send that needs a yes
//   plan(choice, snapshot, { clientRequestId, attachments }) → { args, summary, retryable, confirm }
//   pendingAttachments(images)      → stand-ins, so plan() can check a choice before uploading
//   sessionKey(), uploadImage(img)  → per sign-in uploads
//   send(plan, { sessionKey })      → the one call that sends it
//   sent(summary)                   → after a success (cache clean-up)
//   describe(err, opts), notExecuted(err), sessionChanged(err), sessionChangedResult()

const model = require("../model");
const { AttachmentError } = require("../attachments");
const { McpNotExecutedError, McpAuthError, McpToolError, McpProtocolError } = require("../../t3/mcp");
const { T3Unavailable, T3Untrusted } = require("../../t3/server");
const { SessionChanged } = require("../../t3/connection");

const SEND_ATTACHMENTS = "t3_thread_send_attachments";

class T3Destination {
  /** @param {import("../../t3/connection").T3Connection} connection */
  constructor(connection) {
    this.connection = connection;
    this.id = "t3";
    this.kind = "orchestrator";
    this.label = "T3 Code";
  }

  /** The sign-in's state, for the composer. Never includes a token. */
  view() {
    const c = this.connection.view();
    return { status: c.status, access: c.access, error: c.error, label: c.label, readIssue: c.readIssue ?? null };
  }

  /** Projects and providers, or why there are none. */
  async load({ refresh = false, recentProjects = [] } = {}) {
    // Opening Quick Chat is when a stored sign-in is first needed. You asked for it and the
    // app's other windows are long up by then, so a Keychain prompt here can't keep the pet or
    // the menu bar icon from appearing. Tried once per launch; Try again (unlock) asks again.
    if (this.connection.view().status === "locked") this.connection.unlock();
    const c = this.connection.view();
    const view = this.view(); // as it was when loading started
    if (c.status !== "connected" || c.access === "read-only") return { view, ready: false };
    try {
      const [projects, caps] = await Promise.all([this.connection.projects({ refresh }), this.connection.capabilities({ refresh })]);
      const providers = model.usableProviders(caps).map((p) => ({
        id: p.providerInstanceId,
        name: p.displayName ?? p.providerInstanceId,
        driver: p.driverKind,
        runtimeModes: model.allowedRuntimeModes(c.access, p).map((m) => ({ value: m, label: model.RUNTIME_LABELS[m] })),
        models: p.models.map((m) => ({ id: m.id, label: m.label ?? m.id, ...model.modelOptions(m, { access: c.access }) })),
      }));
      return { view, ready: true, projects: model.sortProjects(projects?.projects, recentProjects), providers };
    } catch (err) {
      return { view, ready: false, error: describe(err) };
    }
  }

  /** Try again after the Keychain said no. */
  unlock() {
    this.connection.unlock({ retry: true });
  }

  async threads(projectId, { refresh = false } = {}) {
    if (projectId === model.SCRATCH_ID) return [];
    const list = await this.connection.threads({ projectId, refresh });
    return model.threadChoices(list, this.connection.view().access);
  }

  /** T3's projects, capabilities and (for a send to a thread) that project's threads. */
  async snapshot(choice, { images = 0 } = {}) {
    const access = this.connection.view().access;
    const toThread = Boolean(choice?.threadId) && choice.projectId !== model.SCRATCH_ID;
    const [projects, caps, threads] = await Promise.all([
      this.connection.projects(),
      this.connection.capabilities(),
      // Fresh for images to a thread, so the "it's running" warning is current.
      toThread ? this.connection.threads({ projectId: choice.projectId, refresh: images > 0 }) : null,
    ]);
    return { access, projects, caps, threads };
  }

  /** Looks at the thread again right before a send that needed a yes. */
  async recheck(choice, snap) {
    const threads = await this.connection.threads({ projectId: choice.projectId, refresh: true });
    return { ...snap, threads };
  }

  pendingAttachments(images) {
    return images.map((i) => ({ type: "image", id: "pending", name: i.name, mimeType: i.mimeType, sizeBytes: i.sizeBytes }));
  }

  /**
   * One T3 call for this choice, checked against T3's own data. `confirm`: images to an existing
   * thread, which T3 sends right away (steering a running agent) with no request id, so Quick
   * Chat asks first.
   */
  plan(choice, snap, { clientRequestId, attachments }) {
    const p = model.buildSubmission({ choice, access: snap.access, caps: snap.caps, projects: snap.projects?.projects, threads: snap.threads, clientRequestId, attachments });
    return { ...p, confirm: p.tool === SEND_ATTACHMENTS };
  }

  sessionKey() {
    return this.connection.sessionKey();
  }

  uploadImage(img) {
    return this.connection.uploadImage(img);
  }

  /** Resent only if T3 confirms it didn't run, and only with a request id. */
  send(plan, { sessionKey } = {}) {
    return this.connection.call(plan.tool, plan.args, { resendIfNotExecuted: plan.retryable, ...(sessionKey ? { sessionKey } : {}) });
  }

  sent(summary) {
    this.connection.cache.delete(`threads:${summary.projectId}`);
  }

  /** T3 confirmed the call never ran. */
  notExecuted(err) {
    return err instanceof McpNotExecutedError;
  }

  sessionChanged(err) {
    return err instanceof SessionChanged;
  }

  /** The sign-in changed or ended mid-send. Nothing was sent: its uploads belong to the old one. */
  sessionChangedResult() {
    return this.connection.sessionKey()
      ? { ok: false, error: "The T3 Code sign-in changed while sending, so nothing was sent. Press Send to try again.", retrySafe: true }
      : { ok: false, error: "Signed out of T3 Code, so nothing was sent. Connect again in Settings.", retrySafe: false };
  }

  describe(err, opts) {
    return describe(err, opts);
  }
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

module.exports = { T3Destination, describe };
