"use strict";
// Full-panel sheets that open over the tabs: the Trainer card (from the header avatar or the
// footer) and the Pokédex (from the Pokédex line in Party). Loaded before panel.js; uses its
// helpers ($, el, state, api) only when called. Back or Escape closes a sheet.

const Sheets = (() => {
  const { el, fmtTokens, agentInfo, setSprite } = PP;
  const DAY_MS = 86_400_000;
  const GENS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX"];
  let open = null; // "trainer" | "pokedex" | null
  let lastKey = null;
  let trainerRange = "week";
  const dex = { filter: "all", gen: 1, selected: null, names: null, observer: null };

  const root = () => document.getElementById("sheet");

  function dayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const dateOf = (key) => {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d, 12);
  };
  /** The last `n` local days, oldest first. */
  function lastDays(n, now = Date.now()) {
    const out = [];
    for (let i = n - 1; i >= 0; i--) out.push(dayKey(now - i * DAY_MS));
    return [...new Set(out)];
  }

  function show(which) {
    open = which;
    lastKey = null;
    const r = root();
    r.classList.remove("hidden");
    r.scrollTop = 0;
    document.body.classList.add("sheet-open");
    render(state);
    r.querySelector(".sheet-back")?.focus({ preventScroll: true });
  }

  function close() {
    if (!open) return false;
    open = null;
    lastKey = null;
    dex.observer?.disconnect();
    root().classList.add("hidden");
    root().replaceChildren();
    document.body.classList.remove("sheet-open");
    return true;
  }

  function render(s) {
    if (!open || !s) return;
    if (open === "trainer") renderTrainer(s);
    else renderPokedex(s);
  }

  /** replaceChildren, skipping the null and false entries of optional rows. */
  const fill = (node, ...children) => node.replaceChildren(...children.flat().filter((c) => c != null && c !== false));

  function topBar(backLabel, title, right) {
    return el(
      "div",
      { class: "sheet-top" },
      el("button", { type: "button", class: "sheet-back", onclick: close }, `‹ ${backLabel}`),
      el("h2", {}, title),
      el("span", { class: "sheet-right" }, right ?? ""),
    );
  }

  function segmented(name, value, options, onchange) {
    return el(
      "div",
      { class: "sheet-seg", role: "group", "aria-label": name },
      options.map(([v, label]) => el("button", { type: "button", class: v === value ? "on" : "", "aria-pressed": String(v === value), onclick: () => onchange(v) }, label)),
    );
  }

  // ---------- Trainer card ----------

  function rangeDays(s, range) {
    if (range === "week") return lastDays(7);
    if (range === "month") return lastDays(30);
    const keys = Object.keys(s.usage.byDay).sort();
    if (!keys.length) return lastDays(7);
    const span = Math.round((dateOf(dayKey(Date.now())) - dateOf(keys[0])) / DAY_MS) + 1;
    return lastDays(Math.max(7, Math.min(45, span)));
  }

  const sumDay = (bucket) => Object.values(bucket ?? {}).reduce((a, b) => a + b, 0);

  function busiestHours(s, days) {
    const hours = new Array(24).fill(0);
    for (const d of days) (s.usage.byHour[d] ?? []).forEach((n, h) => (hours[h] += n));
    let best = -1;
    let bestSum = 0;
    for (let h = 0; h < 24; h++) {
      const sum = hours[h] + hours[(h + 1) % 24];
      if (sum > bestSum) {
        bestSum = sum;
        best = h;
      }
    }
    if (best < 0) return null;
    const fmt = (h) => new Date(2000, 0, 1, h % 24).toLocaleTimeString([], { hour: "numeric" });
    const a = fmt(best);
    const b = fmt(best + 2);
    const suffix = (t) => t.replace(/^[\d\s]+/, "");
    return suffix(a) && suffix(a) === suffix(b) ? `${a.replace(suffix(a), "").trim()}–${b}` : `${a}–${b}`;
  }

  function fmtDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function chart(s, days, providers) {
    const totals = days.map((d) => sumDay(s.usage.byDay[d]));
    const max = Math.max(1, ...totals);
    const dense = days.length > 10;
    const bars = days.map((d, i) => {
      const bucket = s.usage.byDay[d] ?? {};
      const date = dateOf(d);
      const label = date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
      const parts = providers.filter((p) => bucket[p]).map((p) => `${agentInfo(p).label} ${fmtTokens(bucket[p])}`);
      return el(
        "div",
        { class: "bar-col", title: `${label}: ${fmtTokens(totals[i])} tokens${parts.length ? `\n${parts.join(" · ")}` : ""}` },
        el(
          "div",
          { class: "bar-stack", style: `height:${(totals[i] / max) * 100}%` },
          providers.filter((p) => bucket[p]).map((p) => el("i", { style: `height:${(bucket[p] / totals[i]) * 100}%;background:${agentInfo(p).color}` })),
        ),
      );
    });
    const labels = days.map((d, i) => {
      const date = dateOf(d);
      const text = dense ? (i % 5 === (days.length - 1) % 5 ? String(date.getDate()) : "") : date.toLocaleDateString([], { weekday: "short" });
      return el("span", {}, text);
    });
    return [el("div", { class: `trainer-chart${dense ? " dense" : ""}`, role: "img", "aria-label": "Tokens per day by agent" }, bars), el("div", { class: "trainer-days" }, labels)];
  }

  function todaySection(b) {
    const letter = (key) => dateOf(key).toLocaleDateString([], { weekday: "narrow" });
    const streakLine = b.streakToday
      ? `+${b.streakPercent}% today`
      : b.streak > 0
        ? `Finish a run today: +${b.nextStreakPercent}%`
        : `Finish a run to start one: +${b.nextStreakPercent}%`;
    const runPercent = Math.round(b.runsToday * b.runPercent * 10) / 10;
    return el(
      "section",
      { class: "trainer-today", "aria-label": "Today's bonus XP" },
      el("div", { class: "row" }, el("b", {}, b.streak > 0 ? `🔥 ${b.streak}-day streak` : "🔥 No streak yet"), el("span", {}, streakLine)),
      el(
        "div",
        { class: "streak-week" },
        b.streakDays.map((d) => el("span", { class: d.on ? "on" : "", title: dateOf(d.day).toLocaleDateString() }, el("em", { "aria-hidden": "true" }, "🔥"), letter(d.day))),
      ),
      el("div", { class: "row" }, el("b", {}, "Finished runs"), el("span", {}, `${b.runsToday} / ${b.runsPerDay}${runPercent ? ` · +${runPercent}%` : ""}`)),
      el(
        "div",
        { class: "run-meter", role: "meter", "aria-valuemin": "0", "aria-valuemax": String(b.runsPerDay), "aria-valuenow": String(b.runsToday), "aria-label": "Finished runs today" },
        Array.from({ length: b.runsPerDay }, (_, i) => el("i", { class: i < b.runsToday ? "on" : "" })),
      ),
      el("small", {}, `Each finished run is +${b.runPercent}% of a level, up to ${b.runsPerDay} a day. A streak adds 1% per day, up to 7%.`),
    );
  }

  function journeyList(items) {
    if (!items.length) return null;
    const line = (e) => (e.type === "starter" ? `Chose ${e.name}` : e.type === "caught" ? `Caught ${e.name}` : `${e.fromName} evolved into ${e.name}`);
    return [
      el("div", { class: "sheet-section" }, "Journey"),
      el(
        "ul",
        { class: "journey" },
        items.slice(0, 12).map((e) => {
          const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
          setSprite(img, e.speciesId, { animated: false });
          return el("li", {}, img, el("span", {}, line(e)), el("time", {}, new Date(e.at).toLocaleDateString([], { month: "short", day: "numeric" })));
        }),
      ),
    ];
  }

  function renderTrainer(s) {
    const key = JSON.stringify([trainerRange, s.usage.byDay, s.usage.byHour, s.usage.lifetime, s.game.bonus, s.game.journey, s.usage.byProvider]);
    if (key === lastKey) return;
    lastKey = key;
    const r = root();
    const scrollTop = r.scrollTop;
    const days = rangeDays(s, trainerRange);
    const all = trainerRange === "all";
    const byProvider = {};
    if (all) Object.assign(byProvider, s.usage.byProvider);
    else for (const d of days) for (const [p, n] of Object.entries(s.usage.byDay[d] ?? {})) byProvider[p] = (byProvider[p] ?? 0) + n;
    const providers = Object.keys(byProvider).sort((a, b) => byProvider[b] - byProvider[a]);
    const total = all ? s.usage.lifetime : Object.values(byProvider).reduce((a, b) => a + b, 0);

    let compare = null;
    if (trainerRange === "week") {
      const prev = lastDays(14).slice(0, 7).reduce((n, d) => n + sumDay(s.usage.byDay[d]), 0);
      if (prev > 0) {
        const pct = Math.round(((total - prev) / prev) * 100);
        compare = el("span", { class: pct >= 0 ? "up" : "down" }, `${pct >= 0 ? "↑" : "↓"} ${Math.abs(pct)}% vs last week`);
      }
    }
    const rangeLabel = { week: "this week", month: "last 30 days", all: `since ${new Date(s.usage.since).toLocaleDateString([], { month: "short", day: "numeric" })}` }[trainerRange];

    const b = s.game.bonus;
    const runs = days.reduce((n, d) => n + (b.runsByDay[d] ?? 0), 0);
    const replies = days.reduce((acc, d) => {
      const r = b.replies[d];
      return r ? [acc[0] + r[0], acc[1] + r[1]] : acc;
    }, [0, 0]);
    const busiest = busiestHours(s, days);
    const counting = !Object.keys(b.runsByDay).length && !Object.keys(b.replies).length;

    fill(
      r,
      topBar("Back", "Trainer card"),
      todaySection(b),
      segmented("Range", trainerRange, [["week", "Week"], ["month", "Month"], ["all", "All time"]], (v) => {
        trainerRange = v;
        renderTrainer(state);
      }),
      el("div", { class: "trainer-total" }, el("b", {}, fmtTokens(total)), el("span", {}, `tokens ${rangeLabel}`, compare ? " · " : "", compare)),
      ...chart(s, days, providers),
      all ? el("small", { class: "sheet-note" }, "The chart shows the last 45 days.") : null,
      providers.length
        ? el("div", { class: "trainer-keys" }, providers.map((p) => el("span", {}, el("i", { style: `background:${agentInfo(p).color}` }), agentInfo(p).label, " ", el("b", {}, fmtTokens(byProvider[p])))))
        : el("small", { class: "sheet-note" }, "No tokens yet. Start an agent and it shows up here."),
      el(
        "div",
        { class: "trainer-tiles" },
        el("div", {}, el("b", {}, runs ? String(runs) : "—"), el("span", {}, "runs finished")),
        el("div", {}, el("b", {}, replies[0] ? fmtDuration(replies[1] / replies[0]) : "—"), el("span", {}, "avg reply when needed")),
        el("div", {}, el("b", {}, busiest ?? "—"), el("span", {}, "busiest hours")),
      ),
      counting ? el("small", { class: "sheet-note" }, "Runs and reply times count from this version on.") : null,
      ...(journeyList(s.game.journey) ?? []),
    );
    r.scrollTop = scrollTop;
  }

  // ---------- Pokédex ----------

  async function names() {
    dex.names ??= api.pokedex().then((list) => new Map(list.map((p) => [p.id, p.name])));
    return dex.names;
  }

  function genOf(id) {
    const starts = [1, 152, 252, 387, 494, 650, 722, 810, 906, 1026];
    return starts.findIndex((n, i) => id >= n && id < starts[i + 1]) + 1;
  }

  function lazySprite(img, id) {
    dex.observer ??= new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          dex.observer.unobserve(e.target);
          setSprite(e.target, Number(e.target.dataset.id), { animated: false });
        }
      },
      { root: root(), rootMargin: "120px" },
    );
    img.dataset.id = String(id);
    dex.observer.observe(img);
  }

  function renderPokedex(s) {
    const g = s.game;
    const caught = new Set(g.caught);
    const key = JSON.stringify([dex.filter, dex.gen, g.caught, g.pets.map((p) => [p.uid, p.speciesId, p.formId, p.level])]);
    if (key === lastKey) return;
    lastKey = key;
    names().then((nameMap) => {
      if (open !== "pokedex" || lastKey !== key) return;
      const r = root();
      const scrollTop = r.scrollTop;
      dex.observer?.disconnect();
      dex.observer = null;
      const total = nameMap.size;
      const inGen = [...nameMap.keys()].filter((id) => dex.gen === 0 || genOf(id) === dex.gen);
      const genCaught = inGen.filter((id) => caught.has(id)).length;
      const shown = inGen.filter((id) => (dex.filter === "caught" ? caught.has(id) : dex.filter === "missing" ? !caught.has(id) : true));

      const tiles = shown.map((id) => {
        const has = caught.has(id);
        const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
        lazySprite(img, id);
        return el(
          "button",
          {
            type: "button",
            class: `dex-tile${has ? "" : " missing"}`,
            dataset: { id: String(id) },
            "aria-pressed": String(dex.selected === id),
            "aria-label": has ? `#${id} ${nameMap.get(id)}` : `#${id}, not caught yet`,
            title: has ? nameMap.get(id) : "Not caught yet",
            onclick: () => {
              dex.selected = dex.selected === id ? null : id;
              updateSelection(state);
            },
          },
          el("small", {}, String(id).padStart(3, "0")),
          img,
        );
      });

      fill(
        r,
        topBar("Party", "Pokédex", `${caught.size} / ${total}`),
        segmented("Show", dex.filter, [["all", "All"], ["caught", "Caught"], ["missing", "Missing"]], (v) => {
          dex.filter = v;
          renderPokedex(state);
        }),
        el(
          "div",
          { class: "dex-gens", role: "group", "aria-label": "Generation" },
          [[0, "All"], ...GENS.map((label, i) => [i + 1, label])].map(([n, label]) =>
            el("button", { type: "button", class: dex.gen === n ? "on" : "", "aria-pressed": String(dex.gen === n), title: n ? `Generation ${label}` : "Every generation", onclick: () => {
              dex.gen = n;
              dex.selected = null;
              root().scrollTop = 0;
              renderPokedex(state);
            } }, label),
          ),
        ),
        el(
          "div",
          { class: "dex-progress" },
          el("span", {}, dex.gen ? `Gen ${GENS[dex.gen - 1]}` : "All"),
          el("div", { class: "bar" }, el("i", { style: `width:${inGen.length ? (genCaught / inGen.length) * 100 : 0}%` })),
          el("span", {}, `${genCaught} / ${inGen.length}`),
        ),
        tiles.length ? el("div", { class: "dex-grid" }, tiles) : el("div", { class: "empty" }, el("b", {}, dex.filter === "caught" ? "None caught here yet" : "All caught!"), dex.filter === "caught" ? "Wild Pokémon come with tokens." : "Every Pokémon in this generation is yours."),
      );
      dex.view = { nameMap, caught };
      updateSelection(s);
      r.scrollTop = scrollTop;
    });
  }

  /** Marks the selected tile and shows its strip, without rebuilding the grid. */
  function updateSelection(s) {
    const r = root();
    if (!dex.view) return;
    for (const t of r.querySelectorAll(".dex-tile")) t.setAttribute("aria-pressed", String(Number(t.dataset.id) === dex.selected));
    r.querySelector(".dex-selected")?.remove();
    const strip = dexSelection(s, dex.view.nameMap, dex.view.caught);
    if (strip) r.append(strip);
  }

  function dexSelection(s, nameMap, caught) {
    const id = dex.selected;
    if (!id) return null;
    const has = caught.has(id);
    const pet = s.game.pets.filter((p) => p.speciesId === id || p.formId === id).sort((a, b) => b.level - a.level)[0];
    const img = el("img", { alt: "", draggable: "false", class: "sprite-px" });
    setSprite(img, id, { animated: false });
    let line;
    if (!has) line = `Not caught yet · Gen ${GENS[genOf(id) - 1]}`;
    else if (pet) line = `In your party · Lv ${pet.level}${pet.speciesId !== id ? ` (as ${pet.species})` : ""}`;
    else line = "Caught";
    return el(
      "div",
      { class: `dex-selected${has ? "" : " silhouette"}`, role: "status" },
      img,
      el("div", { class: "info" }, el("b", {}, has ? nameMap.get(id) : "???"), el("span", { class: "chip" }, `#${String(id).padStart(3, "0")}`), el("p", {}, line)),
      pet
        ? el("button", { type: "button", class: "btn", onclick: () => {
            close();
            showInParty(pet.uid);
          } }, "Show in party")
        : null,
    );
  }

  return {
    show,
    close,
    render,
    get open() {
      return open;
    },
  };
})();
