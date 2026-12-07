"use strict";
// Quick Chat composer. It only holds choices; the main process checks them against T3's own
// lists and the sign-in's access level before sending anything.

const qc = window.quickChat;
const $ = (id) => document.getElementById(id);
const prompt = $("prompt");
const sendBtn = $("send");

let data = null; // from qc.load()
let threads = new Map(); // projectId → thread choices
let loadingThreads = null;
let sending = false;
let menu = null; // { kind, items, active, chip }
let flash = null; // a short confirmation after sending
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

// ---------- selection helpers ----------

const project = () => data?.projects?.find((p) => p.id === sel.projectId) ?? null;
const provider = () => data?.providers?.find((p) => p.id === sel.providerInstanceId) ?? null;
const model = () => provider()?.models.find((m) => m.id === sel.model) ?? null;
const thread = () => (sel.threadId ? (threads.get(sel.projectId) ?? []).find((t) => t.id === sel.threadId) ?? null : null);
const option = (o) => (o ? (sel.options[o.id] ?? o.default) : null);
const label = (o, v) => o?.values.find((x) => x.value === v)?.label ?? String(v);
const duplicateLabel = (m) => (data?.providers ?? []).filter((p) => p.models.some((x) => x.label === m.label)).length > 1;

function chooseModel(providerId, modelId) {
  const p = data.providers.find((x) => x.id === providerId);
  const m = p?.models.find((x) => x.id === modelId);
  if (!m) return false;
  sel.providerInstanceId = p.id;
  sel.model = m.id;
  // Remembered options for this model, if they're still valid.
  const saved = data.memory.options?.[`${p.id}/${m.id}`] ?? {};
  sel.options = {};
  for (const o of [m.effort, ...m.others].filter(Boolean)) if (o.values.some((v) => v.value === saved[o.id])) sel.options[o.id] = saved[o.id];
  const modes = p.runtimeModes.map((x) => x.value);
  if (!modes.includes(sel.runtimeMode)) sel.runtimeMode = modes.includes(data.memory.runtimeMode) ? data.memory.runtimeMode : modes[0] ?? null;
  return true;
}

function initSelection() {
  const m = data.memory;
  sel.projectId = data.projects.some((p) => p.id === sel.projectId) ? sel.projectId : data.projects.some((p) => p.id === m.projectId) ? m.projectId : data.projects[0]?.id ?? null;
  if (!data.providers.some((p) => p.id === sel.providerInstanceId && p.models.some((x) => x.id === sel.model))) {
    const def = project()?.defaultModel;
    chooseModel(m.providerInstanceId, m.model) || (def && chooseModel(def.instanceId, def.model)) || chooseModel(data.providers[0]?.id, data.providers[0]?.models[0]?.id);
  }
  if (m.runtimeMode && provider()?.runtimeModes.some((x) => x.value === m.runtimeMode)) sel.runtimeMode = m.runtimeMode;
}

const remember = () => qc.remember({ projectId: sel.projectId, providerInstanceId: sel.providerInstanceId, model: sel.model, options: sel.options, runtimeMode: sel.runtimeMode }).catch(() => {});

// ---------- loading ----------

async function load({ refresh = false } = {}) {
  try {
    data = await qc.load({ refresh });
  } catch (err) {
    data = { ready: false, error: err.message, connection: {} };
  }
  if (data.ready) {
    initSelection();
    if (sel.threadId && !threads.has(sel.projectId)) sel.threadId = null;
  }
  if (!prompt.value && data.draft) prompt.value = data.draft;
  render();
}

async function loadThreads(projectId, { refresh = false } = {}) {
  if (!projectId) return [];
  if (threads.has(projectId) && !refresh) return threads.get(projectId);
  const p = qc.threads(projectId, { refresh }).then(
    (list) => (threads.set(projectId, list), list),
    (err) => {
      showError(err.message);
      return [];
    },
  );
  loadingThreads = p;
  const list = await p;
  if (loadingThreads === p) loadingThreads = null;
  return list;
}

// ---------- rendering ----------

function chip(kind, key, value, { title, warn, disabled } = {}) {
  const b = el("button", { class: `chip-btn${warn ? " warn" : ""}`, type: "button", "data-kind": kind, "aria-haspopup": "listbox", "aria-expanded": menu?.kind === kind ? "true" : "false", title, disabled }, key ? el("span", { class: "k" }, key) : null, el("span", { class: "v" }, value), el("span", { class: "caret" }, "▾"));
  b.addEventListener("click", () => (menu?.kind === kind ? closeMenu() : openMenu(kind)));
  b.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openMenu(kind);
    }
  });
  return b;
}

function renderNotice() {
  const n = $("notice");
  const c = data?.connection ?? {};
  const set = (text, ...buttons) => {
    n.className = "notice";
    n.replaceChildren(el("span", { class: "grow" }, text), ...buttons);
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
  const settingsBtn = el("button", { type: "button", onclick: () => qc.openSettings() }, "Open Settings");
  if (c.status === "connecting") return set("Finish connecting T3 Code in your browser.", settingsBtn);
  if (c.status !== "connected") return set(c.error && c.status !== "signed-out" ? c.error : "Connect T3 Code to send from Quick Chat.", settingsBtn);
  if (c.access === "read-only") return set("This T3 sign-in is read only, so it can't send messages. Connect again with Approval required.", settingsBtn);
  const retry = el("button", { type: "button", class: "secondary", onclick: () => load({ refresh: true }) }, "Retry");
  if (/isn't running/.test(data.error ?? "")) return set("T3 Code isn't running.", retry, el("button", { type: "button", onclick: () => qc.openT3() }, "Open T3 Code"));
  set(data.error ?? "Couldn't reach T3 Code.", retry);
}

function render() {
  renderNotice();
  const chips = $("chips");
  const ready = Boolean(data?.ready);
  const p = project();
  const t = thread();
  const m = model();
  const list = [];
  if (ready) {
    list.push(chip("project", null, p ? p.title : "Pick a project", { title: p?.path ?? "Project (⌘1)" }));
    list.push(chip("thread", null, t ? t.title : "New thread", { title: "Thread (⌘2)", warn: t?.busy }));
    if (!t) {
      const pv = provider();
      list.push(chip("model", null, m ? (duplicateLabel(m) ? `${m.label} · ${pv.name}` : m.label) : "Pick a model", { title: pv ? `${pv.name} (⌘3)` : "Model (⌘3)" }));
      if (m?.effort) list.push(chip("effort", "Thinking", label(m.effort, option(m.effort)), { title: "Thinking effort (⌘4)" }));
      const mode = pv?.runtimeModes.find((x) => x.value === sel.runtimeMode);
      list.push(chip("mode", null, mode?.label ?? "No mode allowed", { title: "What the agent may do without asking (⌘5)", warn: sel.runtimeMode && sel.runtimeMode !== "approval-required" }));
      if (m?.others.length) list.push(chip("options", null, "Options", { title: "Other model options" }));
    } else {
      list.push(chip("model", null, t.model ?? "Thread's model", { title: "Messages use the thread's own model and mode", disabled: true }));
    }
  }
  chips.replaceChildren(...list);
  renderSummary();
  const text = prompt.value.trim();
  const blocked = t?.blocked;
  sendBtn.disabled = !ready || sending || !text || !p || (!t && (!m || !sel.runtimeMode)) || Boolean(blocked);
  sendBtn.classList.toggle("busy", sending);
  prompt.readOnly = sending;
  prompt.placeholder = t ? `Message “${t.title}”…` : m ? `Ask ${m.label}${p ? ` in ${p.title}` : ""}…` : "Ask an agent…";
  if (menu) renderMenu();
  fit();
}

function renderSummary() {
  const s = $("summary");
  const p = project();
  const t = thread();
  const m = model();
  if (!data?.ready || !p) return s.replaceChildren();
  if (t) {
    if (t.blocked) return s.replaceChildren(el("span", {}, `${t.blocked}.`));
    return s.replaceChildren(t.busy ? "Queues after its current turn in " : "Sends to ", el("b", {}, t.title));
  }
  const mode = provider()?.runtimeModes.find((x) => x.value === sel.runtimeMode)?.label;
  s.replaceChildren("New thread in ", el("b", {}, p.title), m ? ` · ${m.label}` : "", m?.effort ? ` · ${label(m.effort, option(m.effort))}` : "", mode ? ` · ${mode}` : "");
}

function fit() {
  prompt.style.height = "auto";
  prompt.style.height = `${Math.min(prompt.scrollHeight, 220)}px`;
  requestAnimationFrame(() => qc.resize(Math.ceil($("root").getBoundingClientRect().height)));
}

function showError(message) {
  const e = $("error");
  e.textContent = message ?? "";
  e.classList.toggle("hidden", !message);
  fit();
}

// ---------- menus ----------

async function menuItems(kind) {
  if (kind === "project") {
    const groups = [
      ["Pinned", data.projects.filter((p) => p.pinned)],
      ["Recent", data.projects.filter((p) => !p.pinned && p.recent)],
      ["Projects", data.projects.filter((p) => !p.pinned && !p.recent)],
    ];
    return groups.flatMap(([g, ps]) => (ps.length ? [{ group: g }, ...ps.map((p) => ({ value: p.id, label: p.title, detail: shortPath(p.path), checked: p.id === sel.projectId }))] : []));
  }
  if (kind === "thread") {
    const list = await loadThreads(sel.projectId);
    return [
      { value: null, label: "New thread", checked: !sel.threadId },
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
    return (provider()?.runtimeModes ?? []).map((x) => ({ value: x.value, label: x.label, detail: MODE_HINTS[x.value], checked: x.value === sel.runtimeMode }));
  }
  if (kind === "options") {
    return (model()?.others ?? []).flatMap((o) => [{ group: o.label }, ...o.values.map((v) => ({ value: [o.id, v.value], label: v.label, detail: v.value === o.default ? "Default" : null, checked: option(o) === v.value }))]);
  }
  return [];
}

const MODE_HINTS = { "approval-required": "Asks before edits and commands", "auto-accept-edits": "Edits without asking", auto: "Decides what needs asking", "full-access": "Never asks" };
const TITLES = { project: "Project", thread: "Thread", model: "Model", effort: "Thinking effort", mode: "Runtime mode", options: "Model options" };
const shortPath = (p) => (p ? p.replace(/^\/Users\/[^/]+/, "~") : null);

async function openMenu(kind) {
  if (!data?.ready) return;
  const chipEl = document.querySelector(`.chip-btn[data-kind="${kind}"]`);
  if (!chipEl || chipEl.disabled) return;
  menu = { kind, items: [], active: -1, query: "", chip: chipEl };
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
  if (refocus) document.querySelector(`.chip-btn[data-kind="${kind}"]`)?.focus();
}

function visibleItems() {
  const q = menu.query.trim().toLowerCase();
  const items = menu.items.filter((i) => !i.group && (!q || `${i.label} ${i.detail ?? ""}`.toLowerCase().includes(q)));
  return items;
}
const firstEnabled = (items) => items.findIndex((i) => !i.disabled);

function renderMenu() {
  const listEl = $("menu-list");
  const q = menu.query.trim().toLowerCase();
  const visible = visibleItems();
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
    const row = el(
      "div",
      { class: `menu-item${idx === menu.active ? " active" : ""}`, role: "option", id: `opt-${idx}`, "aria-selected": i.checked ? "true" : "false", "aria-disabled": i.disabled ? "true" : null, title: i.title },
      el("span", { class: "check" }, i.checked ? "✓" : ""),
      el("span", { class: "label" }, i.label),
      i.badge ? el("span", { class: "badge" }, i.badge) : null,
      i.detail ? el("span", { class: "detail" }, i.detail) : null,
    );
    row.addEventListener("mousemove", () => {
      if (menu.active !== idx) {
        menu.active = idx;
        renderMenu();
      }
    });
    row.addEventListener("mousedown", (e) => e.preventDefault());
    row.addEventListener("click", () => pick(i));
    nodes.push(row);
  }
  if (!nodes.length) nodes.push(el("div", { class: "menu-empty" }, menu.items.length ? "No matches" : "Nothing here yet"));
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

async function pick(item) {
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
  if (kind !== "thread") remember();
  showError(null);
  // Options has several groups; stay open to set more than one.
  if (kind === "options") return render();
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

// ---------- sending ----------

async function submit() {
  if (sendBtn.disabled || sending) return;
  sending = true;
  showError(null);
  render();
  const t = thread();
  const m = model();
  const choice = t
    ? { prompt: prompt.value, projectId: sel.projectId, threadId: t.id }
    : { prompt: prompt.value, projectId: sel.projectId, providerInstanceId: sel.providerInstanceId, model: sel.model, options: Object.fromEntries(Object.entries(sel.options).filter(([id]) => [m?.effort, ...(m?.others ?? [])].some((o) => o?.id === id))), runtimeMode: sel.runtimeMode };
  let res;
  try {
    res = await qc.submit(choice);
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  sending = false;
  if (!res.ok) {
    showError(res.error);
    render();
    prompt.focus();
    return;
  }
  prompt.value = "";
  threads.delete(sel.projectId);
  const sum = res.summary;
  flash = sum.kind === "launch" ? `Started in ${sum.project}` : sum.queued ? `Queued in “${sum.thread}”` : `Sent to “${sum.thread}”`;
  render();
  setTimeout(() => {
    flash = null;
    qc.dismiss().catch(() => {});
    render();
  }, 700);
}

sendBtn.addEventListener("click", submit);

// ---------- keyboard ----------

// The main process keeps the draft in memory; it's sent on every change, so it's never behind.
prompt.addEventListener("input", () => {
  qc.setDraft(prompt.value);
  showError(null);
  render();
});
prompt.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});

const PICKERS = { 1: "project", 2: "thread", 3: "model", 4: "effort", 5: "mode" };
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented) return;
  if (e.key === "Escape") {
    e.preventDefault();
    if (menu) return closeMenu();
    qc.setDraft(prompt.value);
    qc.dismiss().catch(() => {});
    return;
  }
  if (e.metaKey && !e.altKey && !e.ctrlKey && PICKERS[e.key]) {
    e.preventDefault();
    openMenu(PICKERS[e.key]);
    return;
  }
  if (e.metaKey && e.key === "Enter") {
    e.preventDefault();
    submit();
  }
});
document.addEventListener("mousedown", (e) => {
  if (menu && !$("menu").contains(e.target) && !e.target.closest?.(".chip-btn")) closeMenu({ refocus: false });
});

// ---------- lifecycle ----------

qc.onOpen(() => {
  showError(null);
  if (menu) closeMenu({ refocus: false });
  load().then(() => {
    prompt.focus();
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    if (data?.ready && sel.projectId) loadThreads(sel.projectId, { refresh: true }).then(() => render());
  });
});
qc.onFocus(() => {
  if (menu) closeMenu({ refocus: false });
  prompt.focus();
});
qc.onConnection(() => load());
new ResizeObserver(() => fit()).observe($("root"));
load();
