"use strict";
// Quick Chat composer. It only holds choices; the main process checks them against T3's own
// lists and the sign-in's access level before sending anything.
//
// Compact by default: the text box, an access picker (the runtime mode), a model picker and Send.
// Project, thread, thinking effort and other options sit behind the options button. A fresh Quick
// Chat goes to a new thread in No project with the lowest runtime mode. Another project or an
// existing thread shows as an amber pill above the text box, so a message can't quietly go
// somewhere unexpected; the access picker always shows the mode, so it needs no pill.

const qc = window.quickChat;
const $ = (id) => document.getElementById(id);
const prompt = $("prompt");
const sendBtn = $("send");

let data = null; // from qc.load()
const threads = new Map(); // projectId → thread choices
let sending = false;
let menu = null; // { kind, items, active, query }
let flash = null; // a short confirmation after sending
let advanced = false;
// Images in this Quick Chat. Kept only in this page until you send; dropped when it closes.
let images = []; // { key, name, type, size, bytes: Uint8Array, url }, or an Appshot being taken: { key, appshotKey, name, busy: true }
let generation = 0; // bumped when Quick Chat closes or opens; older sends' results are ignored
let confirmState = null; // { token, text } while images to a thread wait for your yes
let imageKey = 0;
const sel = { projectId: null, threadId: null, providerInstanceId: null, model: null, options: {}, runtimeMode: null };

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  return n;
}

// ---------- selection ----------

const project = () => data?.projects?.find((p) => p.id === sel.projectId) ?? null;
const provider = () => data?.providers?.find((p) => p.id === sel.providerInstanceId) ?? null;
const model = () => provider()?.models.find((m) => m.id === sel.model) ?? null;
const thread = () => (sel.threadId ? (threads.get(sel.projectId) ?? []).find((t) => t.id === sel.threadId) ?? null : null);
const option = (o) => (o ? (sel.options[o.id] ?? o.default) : null);
const label = (o, v) => o?.values.find((x) => x.value === v)?.label ?? String(v);
const scratchProject = () => data?.projects?.find((p) => p.scratch) ?? data?.projects?.[0] ?? null;
const lowestMode = () => provider()?.runtimeModes[0]?.value ?? null;
const modeLabel = () => provider()?.runtimeModes.find((x) => x.value === sel.runtimeMode)?.label ?? null;
// What differs from a fresh Quick Chat.
const changed = () => ({ project: Boolean(project() && !project().scratch), thread: Boolean(sel.threadId) });
// Short names for the access picker in the bar; the menu shows T3's full labels.
const ACCESS_SHORT = { "approval-required": "Ask", "auto-accept-edits": "Auto-edit", auto: "Auto", "full-access": "Full access" };

function chooseModel(providerId, modelId) {
  const p = data.providers.find((x) => x.id === providerId);
  const m = p?.models.find((x) => x.id === modelId);
  if (!m) return false;
  sel.providerInstanceId = p.id;
  sel.model = m.id;
  // The thinking effort and options last used with this model, if still offered.
  const saved = data.memory.options?.[`${p.id}/${m.id}`] ?? {};
  sel.options = {};
  for (const o of [m.effort, ...m.others].filter(Boolean)) if (o.values.some((v) => v.value === saved[o.id])) sel.options[o.id] = saved[o.id];
  if (!p.runtimeModes.some((x) => x.value === sel.runtimeMode)) sel.runtimeMode = p.runtimeModes[0]?.value ?? null;
  return true;
}

/** A fresh Quick Chat: new thread in No project, lowest mode, preferred model and effort. */
function resetDestination() {
  sel.projectId = scratchProject()?.id ?? null;
  sel.threadId = null;
  sel.runtimeMode = lowestMode();
}

function initSelection({ fresh }) {
  const m = data.memory;
  if (!data.providers.some((p) => p.id === sel.providerInstanceId && p.models.some((x) => x.id === sel.model))) {
    chooseModel(m.providerInstanceId, m.model) || chooseModel(data.providers[0]?.id, data.providers[0]?.models[0]?.id);
  }
  if (fresh || !data.projects.some((p) => p.id === sel.projectId)) resetDestination();
}

const remember = () => qc.remember({ providerInstanceId: sel.providerInstanceId, model: sel.model, options: sel.options }).catch(() => {});

// ---------- loading ----------

async function load({ refresh = false, fresh = false } = {}) {
  try {
    data = await qc.load({ refresh });
  } catch (err) {
    data = { ready: false, error: err.message, connection: {} };
  }
  await afterLoad({ fresh });
}

// Asks the Keychain for the stored sign-in once more (after macOS said no), then reloads. One
// at a time: a second click while macOS is asking would only queue a second prompt.
let unlocking = false;
async function unlock() {
  if (unlocking) return;
  unlocking = true;
  renderNotice();
  try {
    data = await qc.unlock();
  } catch (err) {
    data = { ready: false, error: err.message, connection: {} };
  } finally {
    unlocking = false;
  }
  await afterLoad({ fresh: false });
}

async function afterLoad({ fresh }) {
  if (!prompt.value && data.draft) prompt.value = data.draft;
  if (data.ready) {
    initSelection({ fresh: fresh && !prompt.value.trim() });
    // A kept thread choice needs its list; if the thread is gone, say so rather than switch.
    if (sel.threadId) {
      const list = await loadThreads(sel.projectId, { refresh: true });
      if (!list.some((t) => t.id === sel.threadId)) {
        sel.threadId = null;
        showError("The thread you picked isn't in this project anymore, so this goes to a new thread.");
      }
    }
  }
  render();
}

async function loadThreads(projectId, { refresh = false } = {}) {
  if (!projectId) return [];
  if (threads.has(projectId) && !refresh) return threads.get(projectId);
  try {
    const list = await qc.threads(projectId, { refresh });
    threads.set(projectId, list);
    return list;
  } catch (err) {
    showError(err.message);
    return [];
  }
}

// ---------- rendering ----------

function renderNotice() {
  const n = $("notice");
  const c = data?.connection ?? {};
  const set = (text, ...buttons) => {
    n.className = "notice";
    n.replaceChildren(el("span", { class: "grow" }, text), ...buttons);
  };
  // Longer messages with two actions: text on top, buttons on a row of their own below it.
  const stack = (text, ...buttons) => {
    n.className = "notice stack";
    n.replaceChildren(el("span", {}, text), el("span", { class: "actions" }, ...buttons));
  };
  if (flash) {
    n.className = "notice ok";
    n.replaceChildren(el("span", { class: "grow" }, flash));
    return;
  }
  if (!data) return set("Loading…");
  if (data.ready) {
    n.className = "notice hidden";
    return;
  }
  const settingsBtn = el("button", { type: "button", onclick: () => qc.openSettings() }, "Settings");
  if (c.status === "connecting") return set("Finish connecting T3 Code in your browser.", settingsBtn);
  if (c.status === "locked" || c.status === "unavailable") {
    // The rest of the app works without it; only Quick Chat needs the stored sign-in.
    // A sign-in that can't be decrypted won't unlock by asking again: only Connect again
    // (in Settings) helps.
    if (c.readIssue === "unreadable") return stack(c.error ?? "Your T3 Code sign-in couldn't be read on this Mac. Connect again in Settings.", el("button", { type: "button", onclick: () => qc.openSettings() }, "Settings"));
    const again = el("button", { type: "button", disabled: unlocking ? "" : null, onclick: () => unlock() }, c.status === "locked" ? "Unlock" : "Try again");
    return stack(c.error ?? "Your T3 Code sign-in is locked in the macOS Keychain.", again, el("button", { type: "button", class: "secondary", onclick: () => qc.openSettings() }, "Settings"));
  }
  // Signed out shows the generic prompt (a sign-out notice belongs in Settings), except when a
  // saved sign-in turned out to be for another T3 Code install, which you'd otherwise not know.
  const why = c.error && (c.status !== "signed-out" || c.readIssue === "foreign") ? c.error : null;
  if (c.status !== "connected") return set(why ?? "Connect T3 Code to use Quick Chat.", settingsBtn);
  if (c.access === "read-only") return set("This T3 sign-in is read only. Connect again with Approval required.", settingsBtn);
  const retry = el("button", { type: "button", class: "secondary", onclick: () => load({ refresh: true }) }, "Retry");
  if (/isn't running/.test(data.error ?? "")) return set("T3 Code isn't running.", retry, el("button", { type: "button", onclick: () => qc.openT3() }, "Open T3"));
  set(data.error ?? "Couldn't reach T3 Code.", retry);
}

function pill(kind, text, title) {
  return el(
    "span",
    { class: "pill", title },
    el("span", { class: "t" }, text),
    el("button", { type: "button", "aria-label": `Back to the default ${kind}`, title: "Back to the default", onclick: () => resetPill(kind) }, "×"),
  );
}

function resetPill(kind) {
  if (kind === "project") {
    sel.projectId = scratchProject()?.id ?? null;
    sel.threadId = null;
  }
  if (kind === "thread") sel.threadId = null;
  render();
  prompt.focus();
}

function renderDest() {
  const d = $("dest");
  if (!data?.ready) return d.classList.add("hidden");
  const c = changed();
  const p = project();
  const t = thread();
  const pills = [];
  if (c.project) pills.push(pill("project", p.title, p.path ?? p.title));
  if (c.thread) pills.push(pill("thread", t ? `${t.busy ? "Queue in" : "To"} “${t.title}”` : "Existing thread", t?.title));
  d.replaceChildren(...pills);
  d.classList.toggle("hidden", !pills.length);
  $("more-dot").classList.toggle("hidden", !pills.length);
}

function row(kind, key, value, { changed: isChanged, shortcut, disabled, title } = {}) {
  const b = el(
    "button",
    { class: "row", type: "button", "data-kind": kind, "aria-haspopup": "listbox", "aria-expanded": menu?.kind === kind ? "true" : "false", disabled, title },
    el("span", { class: "k" }, key),
    el("span", { class: `v${isChanged ? " changed" : ""}` }, value),
    shortcut ? el("span", { class: "shortcut" }, shortcut) : null,
  );
  b.addEventListener("click", () => (menu?.kind === kind ? closeMenu() : openMenu(kind)));
  b.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      openMenu(kind);
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const rows = [...document.querySelectorAll(".row:not([disabled])")];
      rows[(rows.indexOf(b) + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
    }
  });
  return b;
}

function renderAdvanced() {
  const a = $("advanced");
  $("more").setAttribute("aria-expanded", String(advanced));
  a.classList.toggle("hidden", !advanced || !data?.ready);
  if (!advanced || !data?.ready) return;
  const c = changed();
  const t = thread();
  const m = model();
  const rows = [row("project", "Project", project()?.title ?? "Pick a project", { changed: c.project, shortcut: "⌘1", title: project()?.path ?? undefined }), row("thread", "Thread", t ? t.title : "New thread", { changed: c.thread, shortcut: "⌘2" })];
  if (!t) {
    if (m?.effort) rows.push(row("effort", "Thinking", label(m.effort, option(m.effort)), { shortcut: "⌘4" }));
    if (m?.others.length) rows.push(row("options", "Options", m.others.map((o) => `${o.label}: ${label(o, option(o))}`).join(", ")));
  }
  // Keep focus on the same row across re-renders.
  const focused = document.activeElement?.closest?.(".row")?.dataset.kind;
  a.replaceChildren(...rows);
  if (focused) a.querySelector(`.row[data-kind="${focused}"]`)?.focus();
}

function render() {
  renderNotice();
  renderDest();
  renderAdvanced();
  const ready = Boolean(data?.ready);
  const p = project();
  const t = thread();
  const m = model();
  const mb = $("model");
  mb.classList.toggle("hidden", !ready);
  mb.disabled = Boolean(t);
  mb.querySelector(".v").textContent = t ? (t.model ?? "Thread's model") : (m?.label ?? "Pick a model");
  mb.title = t ? "Messages use the thread's own model" : m ? `${provider().name} · ${m.label}${m.effort ? ` · ${label(m.effort, option(m.effort))} thinking` : ""} (⌘3)` : "Model (⌘3)";
  mb.setAttribute("aria-expanded", String(menu?.kind === "model"));
  const ab = $("access");
  const modes = provider()?.runtimeModes ?? [];
  ab.classList.toggle("hidden", !ready || Boolean(t));
  ab.disabled = !modes.length;
  ab.querySelector(".v").textContent = modes.length ? (ACCESS_SHORT[sel.runtimeMode] ?? modeLabel() ?? "Access") : "No access";
  ab.title = modes.length ? `Access: ${modeLabel() ?? "pick a level"}. What the agent may do without asking (⌘5)` : "Your T3 sign-in allows no runtime mode";
  ab.setAttribute("aria-expanded", String(menu?.kind === "mode"));
  $("more").classList.toggle("hidden", !ready);
  const text = prompt.value.trim();
  renderThumbs();
  renderConfirm();
  sendBtn.disabled = !ready || sending || (!text && !images.length) || !p || (!t && (!m || !sel.runtimeMode)) || Boolean(t?.blocked) || Boolean(confirmState) || images.some((i) => i.busy);
  sendBtn.classList.toggle("busy", sending);
  sendBtn.title = t?.blocked ? `${t.blocked}.` : t ? `${t.busy ? "Queue in" : "Send to"} “${t.title}” (↩)` : p ? `New thread in ${p.title} (↩)` : "Send (↩)";
  prompt.readOnly = sending;
  if (menu) renderMenu();
  fit();
}

function fit() {
  prompt.style.height = "auto";
  prompt.style.height = `${Math.min(prompt.scrollHeight, 168)}px`;
  requestAnimationFrame(() => qc.resize(Math.ceil($("root").getBoundingClientRect().height)));
}

function showError(message) {
  const e = $("error");
  e.textContent = message ?? "";
  e.classList.toggle("hidden", !message);
  fit();
}

// ---------- pickers ----------

const ADVANCED_KINDS = new Set(["project", "thread", "effort", "options"]);
const MODE_HINTS = { "approval-required": "Asks before edits and commands", "auto-accept-edits": "Edits without asking", auto: "Decides what needs asking", "full-access": "Never asks" };
const TITLES = { project: "Project", thread: "Thread", model: "Model", effort: "Thinking effort", mode: "Access", options: "Model options" };
const shortPath = (p) => (p ? p.replace(/^\/Users\/[^/]+/, "~") : null);

async function menuItems(kind) {
  if (kind === "project") {
    const groups = [
      [null, data.projects.filter((p) => p.scratch)],
      ["Pinned", data.projects.filter((p) => !p.scratch && p.pinned)],
      ["Recent", data.projects.filter((p) => !p.scratch && !p.pinned && p.recent)],
      ["Projects", data.projects.filter((p) => !p.scratch && !p.pinned && !p.recent)],
    ];
    return groups.flatMap(([g, ps]) => (ps.length ? [...(g ? [{ group: g }] : []), ...ps.map((p) => ({ value: p.id, label: p.title, detail: p.scratch ? "Default" : shortPath(p.path), checked: p.id === sel.projectId }))] : []));
  }
  if (kind === "thread") {
    const list = await loadThreads(sel.projectId);
    return [
      { value: null, label: "New thread", detail: "Default", checked: !sel.threadId },
      ...(list.length ? [{ group: "Recent threads" }] : []),
      ...list.map((t) => ({ value: t.id, label: t.title, detail: t.blocked ? "Needs more access" : null, badge: t.busy ? "Running" : null, disabled: Boolean(t.blocked), title: t.blocked ?? undefined, checked: t.id === sel.threadId })),
    ];
  }
  if (kind === "model") {
    return data.providers.flatMap((p) => [{ group: p.name }, ...p.models.map((m) => ({ value: [p.id, m.id], label: m.label, detail: m.label === m.id ? null : m.id, checked: p.id === sel.providerInstanceId && m.id === sel.model }))]);
  }
  if (kind === "effort") {
    const o = model()?.effort;
    return o ? o.values.map((v) => ({ value: v.value, label: v.label, detail: v.value === o.default ? "Default" : null, checked: v.value === option(o) })) : [];
  }
  if (kind === "mode") {
    return (provider()?.runtimeModes ?? []).map((x, i) => ({ value: x.value, label: x.label, detail: i === 0 ? "Default" : MODE_HINTS[x.value], checked: x.value === sel.runtimeMode }));
  }
  if (kind === "options") {
    return (model()?.others ?? []).flatMap((o) => [{ group: o.label }, ...o.values.map((v) => ({ value: [o.id, v.value], label: v.label, detail: v.value === o.default ? "Default" : null, checked: option(o) === v.value }))]);
  }
  return [];
}

async function openMenu(kind) {
  if (!data?.ready) return;
  if ((kind === "model" || kind === "mode") && thread()) return;
  if (ADVANCED_KINDS.has(kind) && !advanced) {
    advanced = true;
    render();
  }
  const trigger = document.querySelector(`[data-kind="${kind}"]`);
  if (!trigger || trigger.disabled) return;
  menu = { kind, items: [], active: -1, query: "" };
  $("menu-title").textContent = TITLES[kind];
  $("menu").classList.remove("hidden");
  $("menu-list").replaceChildren(el("div", { class: "menu-empty" }, "Loading…"));
  render();
  const items = await menuItems(kind);
  if (menu?.kind !== kind) return;
  menu.items = items;
  const search = $("menu-search");
  const searchable = items.filter((i) => !i.group).length > 7;
  search.classList.toggle("hidden", !searchable);
  search.value = "";
  const checked = visibleItems().findIndex((i) => i.checked);
  menu.active = checked >= 0 ? checked : firstEnabled(visibleItems());
  renderMenu();
  (searchable ? search : $("menu-list")).focus();
}

function closeMenu({ refocus = true } = {}) {
  if (!menu) return;
  const kind = menu.kind;
  menu = null;
  $("menu").classList.add("hidden");
  render();
  if (refocus) document.querySelector(`[data-kind="${kind}"]`)?.focus();
}

function visibleItems() {
  const q = menu.query.trim().toLowerCase();
  return menu.items.filter((i) => !i.group && (!q || `${i.label} ${i.detail ?? ""}`.toLowerCase().includes(q)));
}
const firstEnabled = (items) => items.findIndex((i) => !i.disabled);

function renderMenu() {
  const listEl = $("menu-list");
  const q = menu.query.trim().toLowerCase();
  const visible = visibleItems();
  if (!menu.items.length) return;
  const nodes = [];
  let pendingGroup = null;
  for (const i of menu.items) {
    if (i.group) {
      pendingGroup = i.group;
      continue;
    }
    const idx = visible.indexOf(i);
    if (idx === -1) continue;
    if (pendingGroup && !q) nodes.push(el("div", { class: "menu-group", role: "presentation" }, pendingGroup));
    pendingGroup = null;
    const r = el(
      "div",
      { class: `menu-item${idx === menu.active ? " active" : ""}`, role: "option", id: `opt-${idx}`, "aria-selected": i.checked ? "true" : "false", "aria-disabled": i.disabled ? "true" : null, title: i.title },
      el("span", { class: "check" }, i.checked ? "✓" : ""),
      el("span", { class: "label" }, i.label),
      i.badge ? el("span", { class: "badge" }, i.badge) : null,
      i.detail ? el("span", { class: "detail" }, i.detail) : null,
    );
    r.addEventListener("mousemove", () => {
      if (menu.active !== idx) {
        menu.active = idx;
        renderMenu();
      }
    });
    r.addEventListener("mousedown", (e) => e.preventDefault());
    r.addEventListener("click", () => pick(i));
    nodes.push(r);
  }
  if (!nodes.length) nodes.push(el("div", { class: "menu-empty" }, "No matches"));
  listEl.replaceChildren(...nodes);
  listEl.setAttribute("aria-activedescendant", menu.active >= 0 ? `opt-${menu.active}` : "");
  document.getElementById(`opt-${menu.active}`)?.scrollIntoView({ block: "nearest" });
  fit();
}

function moveActive(delta) {
  const items = visibleItems();
  if (!items.length) return;
  let i = menu.active;
  for (let n = 0; n < items.length; n++) {
    i = (i + delta + items.length) % items.length;
    if (!items[i].disabled) break;
  }
  menu.active = i;
  renderMenu();
}

function pick(item) {
  if (!menu || item.disabled) return;
  const kind = menu.kind;
  if (kind === "project" && item.value !== sel.projectId) {
    sel.projectId = item.value;
    sel.threadId = null;
    loadThreads(sel.projectId);
  }
  if (kind === "thread") sel.threadId = item.value;
  if (kind === "model") chooseModel(item.value[0], item.value[1]);
  if (kind === "effort") sel.options[model().effort.id] = item.value;
  if (kind === "mode") sel.runtimeMode = item.value;
  if (kind === "options") sel.options[item.value[0]] = item.value[1];
  if (kind === "model" || kind === "effort" || kind === "options") remember();
  showError(null);
  if (kind === "options") return render(); // stays open to set more than one
  closeMenu({ refocus: false });
  prompt.focus();
}

function onMenuKey(e) {
  if (!menu) return false;
  const items = visibleItems();
  switch (e.key) {
    case "ArrowDown":
      moveActive(1);
      break;
    case "ArrowUp":
      moveActive(-1);
      break;
    case "Home":
      menu.active = firstEnabled(items);
      renderMenu();
      break;
    case "End":
      menu.active = items.length - 1;
      renderMenu();
      break;
    case "Enter":
    case " ":
      if (e.key === " " && document.activeElement === $("menu-search")) return false;
      if (items[menu.active]) pick(items[menu.active]);
      break;
    case "Escape":
    case "ArrowLeft":
      if (e.key === "ArrowLeft" && document.activeElement === $("menu-search")) return false;
      closeMenu();
      break;
    case "Tab":
      closeMenu({ refocus: true });
      return false;
    default:
      return false;
  }
  e.preventDefault();
  e.stopPropagation();
  return true;
}

$("menu-search").addEventListener("input", (e) => {
  menu.query = e.target.value;
  menu.active = firstEnabled(visibleItems());
  renderMenu();
});
$("menu-search").addEventListener("keydown", onMenuKey);
$("menu-list").addEventListener("keydown", onMenuKey);

for (const [id, kind] of [["model", "model"], ["access", "mode"]]) {
  $(id).addEventListener("click", () => (menu?.kind === kind ? closeMenu() : openMenu(kind)));
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openMenu(kind);
    }
  });
}

function toggleAdvanced(on = !advanced) {
  advanced = on;
  if (!advanced && menu && ADVANCED_KINDS.has(menu.kind)) closeMenu({ refocus: false });
  render();
  if (advanced) document.querySelector(".row")?.focus();
  else prompt.focus();
}
$("more").addEventListener("click", () => toggleAdvanced());

// ---------- images ----------

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGES = 8;
const MAX_BYTES = 10 * 1024 * 1024;

function sniff(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

/** Re-encodes a large still image as JPEG, at most 4096 points on its longest side, under 10 MB. */
async function shrink(bytes, type) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type }));
  for (const [side, quality] of [[4096, 0.9], [3072, 0.85], [2048, 0.8]]) {
    const k = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * k), Math.round(bitmap.height * k));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    if (blob.size <= MAX_BYTES) {
      bitmap.close();
      return new Uint8Array(await blob.arrayBuffer());
    }
  }
  bitmap.close();
  return null;
}

/** Adds images from paste, drop or the file picker. `files` are [{ name, bytes, error? }]. */
async function addImages(files) {
  const problems = [];
  for (const f of files) {
    if (images.length >= MAX_IMAGES) {
      problems.push(`Up to ${MAX_IMAGES} images per message.`);
      break;
    }
    if (f.error || !f.bytes) {
      problems.push(`${f.name} is too large to attach.`);
      continue;
    }
    let bytes = f.bytes;
    let type = sniff(bytes);
    let name = f.name || "Pasted image.png";
    if (!IMAGE_TYPES.includes(type)) {
      problems.push(`${name} isn't a PNG, JPEG, GIF or WebP image.`);
      continue;
    }
    if (bytes.length > MAX_BYTES) {
      const small = type === "image/gif" ? null : await shrink(bytes, type).catch(() => null);
      if (!small) {
        problems.push(`${name} is over 10 MB.`);
        continue;
      }
      bytes = small;
      type = "image/jpeg";
      name = name.replace(/\.[A-Za-z0-9]+$/, "") + ".jpg";
    }
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    images.push({ key: ++imageKey, name, type, size: bytes.length, bytes, url });
  }
  showError(problems.length ? problems.join(" ") : null);
  render();
}

function removeImage(key) {
  if (sending) return;
  const i = images.findIndex((x) => x.key === key);
  if (i === -1) return;
  // Removing an Appshot that is still being taken cancels it: its picture is dropped on arrival.
  if (images[i].url) URL.revokeObjectURL(images[i].url);
  images.splice(i, 1);
  confirmState = null;
  render();
  const next = document.querySelectorAll(".thumb")[Math.min(i, images.length - 1)];
  (next ?? prompt).focus();
}

function clearImages() {
  for (const i of images) if (i.url) URL.revokeObjectURL(i.url);
  images = [];
}

// Appshots: the main process captures one window and hands its picture over here. It shows as a
// placeholder while capturing, then as an image like any other: removable, and only sent when
// you press Send.
qc.onAppshot(async (msg) => {
  if (msg.phase === "pending") {
    if (images.length >= MAX_IMAGES) return showError(`Up to ${MAX_IMAGES} images per message.`);
    images.push({ key: ++imageKey, appshotKey: msg.key, name: `Capturing ${msg.app}…`, busy: true, size: 0, url: null });
    confirmState = null;
    showError(null);
    render();
    return;
  }
  const i = images.findIndex((x) => x.appshotKey === msg.key);
  if (msg.phase === "error") {
    if (i !== -1) images.splice(i, 1);
    showError(msg.error);
    render();
    return;
  }
  // Removed (or Quick Chat closed) while capturing: the picture is dropped.
  if (msg.phase !== "done" || i === -1) return;
  images.splice(i, 1);
  await addImages([{ name: msg.name, bytes: msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes ?? []) }]);
  if (!menu && !confirmState) prompt.focus();
});

function renderThumbs() {
  const box = $("thumbs");
  box.classList.toggle("hidden", !images.length);
  const have = new Map([...box.children].map((n) => [Number(n.dataset.key), n]));
  const nodes = images.map((img) => {
    const kept = have.get(img.key);
    if (kept) return kept;
    const x = el("span", { class: "x", "aria-hidden": "true" }, "×");
    const b = img.busy
      ? el("button", { class: "thumb busy", type: "button", "data-key": img.key, title: `${img.name} Click to cancel.`, "aria-label": `Cancel: ${img.name}` }, el("span", { class: "spin", "aria-hidden": "true" }), x)
      : el("button", { class: "thumb", type: "button", "data-key": img.key, title: `${img.name} · ${(img.size / 1048576).toFixed(1)} MB. Click or press Delete to remove.`, "aria-label": `Remove ${img.name}` }, el("img", { src: img.url, alt: "" }), x);
    b.addEventListener("click", () => removeImage(img.key));
    b.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        removeImage(img.key);
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const all = [...document.querySelectorAll(".thumb")];
        all[(all.indexOf(b) + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length]?.focus();
      }
    });
    return b;
  });
  box.replaceChildren(...nodes);
  for (const b of nodes) b.disabled = sending;
  $("attach").disabled = images.length >= MAX_IMAGES || !data?.ready;
}

async function filesFrom(list) {
  const out = [];
  for (const f of list) out.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  return out;
}

async function pickImages() {
  if ($("attach").disabled) return;
  try {
    const files = await qc.pickImages();
    if (files.length) await addImages(files);
  } catch (err) {
    showError(err.message);
  }
  prompt.focus();
}
$("attach").addEventListener("click", pickImages);

document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!files.length || !data?.ready) return; // text pastes as usual
  e.preventDefault();
  filesFrom(files).then(addImages);
});

// Drag and drop. Every drop is handled here, so a file can never replace the page.
let dragDepth = 0;
const dropzone = (on) => $("dropzone").classList.toggle("hidden", !on);
window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  if (data?.ready && [...(e.dataTransfer?.types ?? [])].includes("Files")) dropzone(++dragDepth > 0);
});
window.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = data?.ready ? "copy" : "none";
});
window.addEventListener("dragleave", () => dropzone(--dragDepth > 0));
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropzone(false);
  if (!data?.ready) return;
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length) filesFrom(files).then(addImages);
});

// ---------- sending ----------

async function submit(confirmed) {
  if (sending) return;
  if (!confirmed && sendBtn.disabled) return;
  // Never send a thread's message as a new thread because its list hasn't loaded.
  if (sel.threadId && !thread()) return showError("Still loading that thread. Try again in a moment.");
  sending = true;
  confirmState = null;
  showError(null);
  render();
  const t = thread();
  const m = model();
  const pics = images.filter((i) => !i.busy).map((i) => ({ name: i.name, bytes: i.bytes }));
  const gen = generation;
  const sentText = prompt.value;
  const choice = t
    ? { prompt: prompt.value, projectId: sel.projectId, threadId: t.id, images: pics, ...(confirmed ? { confirmed } : {}) }
    : { prompt: prompt.value, projectId: sel.projectId, providerInstanceId: sel.providerInstanceId, model: sel.model, options: Object.fromEntries(Object.entries(sel.options).filter(([id]) => [m?.effort, ...(m?.others ?? [])].some((o) => o?.id === id))), runtimeMode: sel.runtimeMode, images: pics };
  let res;
  try {
    res = await qc.submit(choice);
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  sending = false;
  if (gen !== generation) {
    // Quick Chat closed (and maybe reopened) meanwhile. Its images are gone, so a question or
    // error from then no longer applies; a message that went through clears its text.
    if (res.ok && prompt.value === sentText) {
      prompt.value = "";
      qc.setDraft("");
    }
    render();
    return;
  }
  if (res.confirm) {
    const c = res.confirm;
    const what = c.images === 1 ? "this image" : `these ${c.images} images`;
    const lines = [
      ...(c.changed ? [c.steers ? `“${c.thread}” started running since you confirmed. Nothing has been sent yet.` : `“${c.thread}” changed since you confirmed. Nothing has been sent yet.`] : []),
      c.steers ? `“${c.thread}” is running. T3 sends ${what} to it right away, which steers the agent mid-turn.` : `T3 sends ${what} to “${c.thread}” right away. If it starts running before then, the agent is steered.`,
      c.maybeSent ? "The last try may already have arrived, and this can't be checked first, so it may appear twice." : "This can't be retried safely if the connection drops.",
    ];
    confirmState = { token: c.token, lines, steers: c.steers };
    render();
    $("confirm").querySelector("button.go")?.focus();
    return;
  }
  if (!res.ok) {
    showError(res.error);
    render();
    prompt.focus();
    return;
  }
  prompt.value = "";
  clearImages();
  threads.delete(sel.projectId);
  const sum = res.summary;
  const pic = sum.images ? ` with ${sum.images === 1 ? "an image" : `${sum.images} images`}` : "";
  flash = sum.kind === "launch" ? `Started in ${sum.project}${pic}` : sum.queued ? `Queued in “${sum.thread}”` : `Sent to “${sum.thread}”${pic}`;
  render();
  setTimeout(() => {
    flash = null;
    qc.dismiss().catch(() => {});
    render();
  }, 700);
}

function renderConfirm() {
  const c = $("confirm");
  c.classList.toggle("hidden", !confirmState);
  if (!confirmState) return c.replaceChildren();
  c.replaceChildren(
    ...confirmState.lines.map((l) => el("span", {}, l)),
    el(
      "div",
      { class: "actions" },
      el("button", { type: "button", onclick: () => cancelConfirm() }, "Cancel"),
      el("button", { type: "button", class: "go", onclick: () => submit(confirmState.token) }, confirmState.steers ? "Send and steer" : "Send"),
    ),
  );
}

function cancelConfirm() {
  confirmState = null;
  render();
  prompt.focus();
}

sendBtn.addEventListener("click", () => submit());

// ---------- keyboard ----------

// The main process keeps the draft in memory; it's sent on every change, so it's never behind.
prompt.addEventListener("input", () => {
  qc.setDraft(prompt.value);
  confirmState = null; // a different message needs its own yes
  showError(null);
  render();
});
prompt.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
  if ((e.key === "Backspace" || e.key === "Delete") && !prompt.value && images.length && prompt.selectionStart === 0) {
    e.preventDefault();
    removeImage(images[images.length - 1].key);
  }
});

const PICKERS = { 1: "project", 2: "thread", 3: "model", 4: "effort", 5: "mode" };
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented) return;
  if (e.key === "Escape") {
    e.preventDefault();
    if (menu) return closeMenu();
    if (confirmState) return cancelConfirm();
    qc.setDraft(prompt.value);
    qc.dismiss().catch(() => {});
    return;
  }
  if (e.metaKey && !e.altKey && !e.ctrlKey && PICKERS[e.key]) {
    e.preventDefault();
    openMenu(PICKERS[e.key]);
    return;
  }
  if (e.metaKey && (e.key === "o" || e.key === "O")) {
    e.preventDefault();
    pickImages();
    return;
  }
  if (e.metaKey && e.key === ",") {
    e.preventDefault();
    toggleAdvanced();
    return;
  }
  if (e.metaKey && e.key === "Enter" && !confirmState) {
    e.preventDefault();
    submit();
  }
});

// ---------- lifecycle ----------

qc.onPlace(({ side, pointer }) => {
  $("root").dataset.side = side;
  if (pointer != null) $("card").style.setProperty("--pointer", `${pointer}px`);
});
qc.onHidden(() => {
  generation++;
  // Images never outlive a closed Quick Chat. The draft text stays.
  clearImages();
  confirmState = null;
  render();
});
qc.onOpen(() => {
  generation++;
  showError(null);
  clearImages();
  confirmState = null;
  if (menu) closeMenu({ refocus: false });
  advanced = false;
  load({ fresh: true }).then(() => {
    prompt.focus();
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  });
});
qc.onFocus(() => {
  if (menu) closeMenu({ refocus: false });
  prompt.focus();
});
// unlock() reloads by itself once it's done; the change it causes needn't load twice.
qc.onConnection(() => {
  if (!unlocking) load();
});
new ResizeObserver(() => fit()).observe($("root"));
load({ fresh: true });
