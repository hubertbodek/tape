// The inline example follows the same sequence of events as the desktop film.
// Never ask for screen access or open a tape:// link on the visitor's Mac.
const preview = document.querySelector<HTMLElement>("#how")!;
const recording = preview.querySelector<HTMLElement>(".recording")!;
const clip = recording.querySelector("video")!;
const controls = recording.querySelector<HTMLElement>(".controls")!;
const play = controls.querySelector("button")!;
const clock = controls.querySelector<HTMLElement>(".clock")!;
const track = controls.querySelector<HTMLElement>(".track")!;
const seek = track.querySelector("input")!;
const tooltip = track.querySelector<HTMLElement>(".tip")!;
const tipTime = tooltip.querySelector("time")!;
const tipText = tooltip.querySelector("span")!;
const list = recording.querySelector<HTMLElement>(".events")!;
const events = [...list.querySelectorAll<HTMLButtonElement>(".moment")];
const marks = [...track.querySelectorAll<HTMLElement>("[data-index]")];
const switcher = preview.querySelector<HTMLButtonElement>(".switch")!;
const agent = preview.querySelector<HTMLElement>("#agent")!;
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const duration = Number(seek.max);
const teaserEnd = Number(clip.dataset.teaserEnd);

let active: HTMLButtonElement | undefined;
let animation = 0;
let teaser = false;
let replay = true;
let untouched = true;

// On phones the list fits only a few rows. Scroll the list, never the page.
function followSelection() {
  if (!active) {
    list.scrollTop = 0;
    return;
  }
  const top = active.offsetTop;
  const bottom = top + active.offsetHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

function show(time: number, event = events.findLast((el) => Number(el.dataset.at) <= time)) {
  track.style.setProperty("--position", `${(100 * time) / duration}%`);
  if (active !== event) {
    active?.removeAttribute("aria-current");
    active = event;
    active?.setAttribute("aria-current", "time");
    followSelection();
  }
  if (seek.valueAsNumber !== time) seek.valueAsNumber = time;
  const seconds = "0:0" + Math.floor(time);
  if (seconds !== clock.textContent) clock.textContent = seconds;
  seek.setAttribute("aria-valuetext", `${time.toFixed(1)} of ${duration} seconds`);
}

// Stop the first pass on the failure, leaving the full recording to explore.
function tick() {
  if (clip.paused) return;
  if (teaser && clip.currentTime >= teaserEnd) {
    // Keep the stale render selected even if a slow frame skipped past it.
    clip.pause();
    clip.currentTime = teaserEnd;
    show(teaserEnd);
    replay = true;
    return;
  }
  show(clip.currentTime);
  animation = requestAnimationFrame(tick);
}

function paused() {
  cancelAnimationFrame(animation);
  play.removeAttribute("data-playing");
  play.setAttribute("aria-label", "Play recording");
  teaser = false;
}

function start() {
  recording.removeAttribute("data-focus");
  if (replay || clip.ended || seek.valueAsNumber >= duration) clip.currentTime = 0;
  replay = false;
  void clip.play().catch(() => {
    if (clip.paused) paused();
  });
}

function toggle() {
  untouched = false;
  if (clip.paused) start();
  else clip.pause();
}

function goTo(time: number, event?: HTMLButtonElement) {
  untouched = false;
  clip.pause();
  replay = false;
  if (event) recording.dataset.focus = event.dataset.kind;
  else recording.removeAttribute("data-focus");
  // WebKit does not load a paused video on seek with preload="none".
  // Seek inside the frame, as an exact frame boundary can show its predecessor.
  clip.preload = "auto";
  clip.currentTime = event ? (Math.ceil(time * 60) + 0.5) / 60 : time;
  show(time, event);
}

clip.addEventListener("playing", () => {
  play.dataset.playing = "";
  play.setAttribute("aria-label", "Pause recording");
  cancelAnimationFrame(animation);
  tick();
});
clip.addEventListener("pause", paused);
clip.addEventListener("ended", () => {
  show(duration);
  paused();
});
play.addEventListener("click", toggle);
clip.addEventListener("click", toggle);
for (const el of events) {
  el.disabled = false;
  el.addEventListener("click", () => goTo(Number(el.dataset.at), el));
}

seek.addEventListener("input", () => goTo(seek.valueAsNumber));
seek.addEventListener("keydown", (event) => {
  if (event.key === " " || event.key === "Enter") {
    event.preventDefault();
    toggle();
  }
});
// The two network bars overlap in time. Use their vertical positions to
// select the right request even in the middle of the longer response.
function nearbyEvent({ clientX, clientY }: MouseEvent) {
  let nearest: HTMLButtonElement | undefined;
  let distance = 10;
  for (const mark of marks) {
    const lane = mark.parentElement!.getBoundingClientRect();
    if (clientY < lane.top || clientY >= lane.bottom) continue;
    const { left, right, top, bottom } = mark.getBoundingClientRect();
    const dx = Math.max(0, left - clientX, clientX - right);
    const dy = mark.classList.contains("fetch") ? Math.abs((top + bottom) / 2 - clientY) : 0;
    const gap = Math.hypot(dx, dy);
    if (gap < distance) {
      nearest = events[Number(mark.dataset.index)];
      distance = gap;
    }
  }
  return nearest;
}

// A touch on a native range sends pointerup without a subsequent click.
// Snap a tap to a marker, but leave a drag at the exact time chosen.
let pointerStart = 0;
seek.addEventListener("pointerdown", (event) => {
  pointerStart = event.clientX;
});
seek.addEventListener("pointerup", (event) => {
  if (event.button !== 0 || Math.abs(event.clientX - pointerStart) > 5) return;
  const row = nearbyEvent(event);
  if (row) goTo(Number(row.dataset.at), row);
});
seek.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  const fraction = Math.max(0, Math.min(1, event.offsetX / seek.clientWidth));
  const row = nearbyEvent(event);
  const at = row ? Number(row.dataset.at) : fraction * duration;
  tipTime.textContent = "0:0" + at.toFixed(row ? 2 : 1);
  tipText.textContent = row
    ? [row.querySelector(".status")?.textContent, row.querySelector(".event")!.textContent].filter(Boolean).join(" ")
    : "";
  tooltip.style.left = `${100 * fraction}%`;
  tooltip.style.transform = `translateX(-${100 * fraction}%)`;
});

// The recording shrinks into the actual inline ref, even when the prompt
// wraps onto another line. Both panels share a grid cell so the page stays put.
switcher.addEventListener("click", () => {
  untouched = false;
  const opening = agent.inert;
  clip.pause();
  if (opening && !motion.matches) {
    const rect = agent.getBoundingClientRect();
    const ref = agent.querySelector("[data-ref]")!.getBoundingClientRect();
    recording.style.setProperty("--dx", `${ref.x - rect.x + (ref.width - rect.width) / 2}px`);
    recording.style.setProperty("--dy", `${ref.y - rect.y + (ref.height - rect.height) / 2}px`);
    recording.style.setProperty("--ratio", String(Math.min(ref.width / rect.width, ref.height / rect.height)));
  }
  switcher.setAttribute("aria-expanded", String(opening));
  recording.inert = opening;
  agent.inert = !opening;
});

clip.controls = false;
clip.tabIndex = -1;
switcher.hidden = controls.hidden = false;
show(0);
new ResizeObserver(followSelection).observe(list);

const visibility = new IntersectionObserver(
  ([entry]) => {
    if (!entry.isIntersecting) {
      clip.pause();
      return;
    }
    if (!untouched || entry.intersectionRatio < 0.6 || document.hidden) return;
    untouched = false;
    if (motion.matches) return;
    if (document.querySelector("dialog[open]")) return;
    teaser = true;
    start();
  },
  { threshold: [0, 0.6] },
);
visibility.observe(clip);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clip.pause();
});
motion.addEventListener("change", () => {
  if (teaser) clip.pause();
});
document.querySelector("#demo")!.addEventListener("play", () => clip.pause());

export {};
