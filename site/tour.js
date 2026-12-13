"use strict";

const byId = (id) => document.getElementById(id);
const themes = document.querySelectorAll("#themes button");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const starter = { Day: 1, Dusk: 4, Dawn: 7 };
const steps = [
  {
    title: "Working", status: "working", detail: "Running checkout tests…", effect: "rustle",
    text: "Your agent is testing a checkout fix. The blue spinner means you can keep working.",
  },
  {
    title: "Needs you", status: "waiting", detail: "Needs you · Approval", effect: "alert",
    text: "The agent needs permission to run a command. In PokePets, the amber card takes you back to answer.",
  },
  {
    title: "Ready for review", status: "ready", detail: "Ready for review", effect: "sparkle",
    text: "The tests passed. On your desktop, click the green card to review the fix in the thread or app.",
  },
  {
    title: "Your turn", status: "ready", detail: "Ready for review", effect: "sparkle",
    text: "Pick your starter in PokePets. It earns XP as your agents use tokens, even while you work on something else.",
  },
];

const download = byId("download");
const platform = navigator.userAgent;
if (/Windows NT/.test(platform)) {
  download.href = byId("windows").href;
  download.textContent = "Set up on Windows";
} else if (/Linux|X11/.test(platform) && !/Android/.test(platform)) {
  download.href = byId("linux").href;
  download.textContent = "Set up on Linux";
}
byId("get-app").href = download.href;
byId("get-app").textContent = download.textContent;

let currentStep = null;
let sample = motion.matches ? 1 : 0;
let lastDraw = 0;
let frameId;

function showCard(step) {
  byId("hero-card").dataset.status = step.status;
  byId("detail").textContent = step.detail;
  byId("when").textContent = step.status === "working" ? "2m" : "just now";
  patch = step.effect;
  draw(tick);
}

function showStep(index) {
  currentStep = index;
  const running = index !== null;
  document.body.classList.toggle("demo", running);
  byId("title-ui").hidden = running;
  for (const id of ["dialogue", "demo-top", "demo-headline"]) byId(id).hidden = !running;
  patchY = running ? 128 : 146;
  if (!running) {
    showCard(steps[sample]);
    byId("start").focus();
    return;
  }
  const step = steps[index];
  const last = index === steps.length - 1;
  showCard(step);
  byId("count").textContent = `${index + 1} / ${steps.length}`;
  byId("demo-headline").textContent = step.title;
  byId("caption").textContent = step.text;
  byId("next").hidden = last;
  byId("choices").hidden = !last;
  byId(last ? "get-app" : "next").focus();
}

byId("start").hidden = false;
byId("start").onclick = byId("replay").onclick = () => showStep(0);
byId("demo-close").onclick = byId("back").onclick = () => showStep(null);
byId("next").onclick = () => showStep(currentStep + 1);
document.addEventListener("keydown", (event) => {
  if (currentStep === null || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === "Escape") showStep(null);
  if (event.key === "ArrowRight" && !byId("next").hidden && !event.repeat) byId("next").click();
  if (byId("choices").contains(event.target) && ["ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    const items = [...byId("choices").children];
    const change = event.key === "ArrowDown" ? 1 : -1;
    items[(items.indexOf(event.target) + change + items.length) % items.length].focus();
  }
});

for (const theme of themes) {
  theme.onclick = () => {
    document.body.dataset.theme = theme.title;
    for (const option of themes) option.setAttribute("aria-pressed", option === theme);
    setPeeker(starter[theme.title]);
    draw(tick);
  };
}

function fit() {
  const available = byId("world").clientWidth;
  canvas.width = available <= 620 ? Math.max(182, Math.floor(available / 2.3))
    : Math.min(440, Math.max(270, Math.floor(available * 180 / Math.max(620, innerHeight - 10))));
  draw(tick);
  moveClouds(tick);
}

function frame(timestamp) {
  moveClouds(timestamp / 1000);
  if (timestamp - lastDraw >= 120) {
    draw(timestamp / 1000);
    lastDraw = timestamp;
  }
  frameId = requestAnimationFrame(frame);
}

function syncMotion() {
  cancelAnimationFrame(frameId);
  if (!motion.matches && !document.hidden) frameId = requestAnimationFrame(frame);
}

setInterval(() => {
  if (currentStep !== null || motion.matches || document.hidden) return;
  sample = (sample + 1) % 3;
  showCard(steps[sample]);
}, 3600);
motion.addEventListener("change", syncMotion);
document.addEventListener("visibilitychange", syncMotion);
window.addEventListener("resize", fit);
setPeeker(starter.Day);
showCard(steps[sample]);
fit();
syncMotion();
