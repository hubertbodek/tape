const section = document.querySelector<HTMLElement>("#how")!;
const video = section.querySelector<HTMLVideoElement>("#demo")!;
const cover = section.querySelector<HTMLButtonElement>(".cover")!;
const chapters = Array.from(section.querySelectorAll<HTMLAnchorElement>("[data-start]"));
const track = document.querySelector<HTMLElement>(".track")!;
const seek = track.querySelector("input")!;
const preview = track.querySelector<HTMLElement>(".preview")!;
const previewTime = preview.querySelector("span")!;
const elapsed = document.getElementById("elapsed")!;
const duration = Number(seek.max);
const clock = (seconds: number) => `00:${Math.floor(seconds).toString().padStart(2, "0")}`;

// Keep native controls and fragment navigation available until the player is ready.
seek.hidden = false;
cover.hidden = false;
video.controls = false;
video.tabIndex = -1;

function reveal(behavior: ScrollBehavior = "auto") {
  const fits = video.getBoundingClientRect().bottom - section.getBoundingClientRect().top <= window.innerHeight;
  if (fits) section.scrollIntoView({ block: "start", behavior });
  else video.scrollIntoView({ block: "center", behavior });
}

function play(start = seek.valueAsNumber, full = false) {
  cover.hidden = true;
  video.controls = true;
  video.tabIndex = 0;
  video.currentTime = start < duration ? start : 0;
  video.focus({ preventScroll: true });
  if (full && document.fullscreenEnabled) video.requestFullscreen().catch(() => reveal());
  else reveal();
  video.play().catch(() => {
    // The browser may block playback. Leave the native play button in view.
  });
}

video.addEventListener("fullscreenchange", () => {
  // Return directly to the player before the off-screen observer can pause it.
  if (!document.fullscreenElement) reveal("instant");
});
cover.addEventListener("click", () => play(0));
document.querySelectorAll<HTMLAnchorElement>("[data-demo], [data-start]").forEach((link) => {
  link.addEventListener("click", (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    play(link.dataset.start === undefined ? undefined : Number(link.dataset.start), link.hasAttribute("data-full"));
  });
});

function progress(time: number) {
  track.style.setProperty("--played", `${(100 * time) / duration}%`);
  elapsed.textContent = clock(time);
  seek.setAttribute("aria-valuetext", `${clock(time)} of ${clock(duration)}`);
}

let dragStart: number | undefined;
function updatePlayback() {
  if (dragStart !== undefined) return;
  const time = video.ended ? duration : video.currentTime;
  seek.valueAsNumber = time;
  progress(time);
  chapters.forEach((chapter, index) => {
    const start = Number(chapter.dataset.start);
    const end = Number(chapters[index + 1]?.dataset.start ?? duration);
    if (time >= start && time < end) {
      chapter.setAttribute("aria-current", "step");
      chapter.style.setProperty("--progress", String((time - start) / (end - start)));
    } else {
      chapter.removeAttribute("aria-current");
    }
  });
}
video.addEventListener("timeupdate", updatePlayback);
// The final timeupdate can arrive a fraction of a second before the last frame in WebKit.
video.addEventListener("ended", updatePlayback);

function showPreview(time: number) {
  // demo-seek.webp contains one frame per second in six columns and four rows.
  const frame = Math.min(duration - 1, Math.floor(time));
  track.style.setProperty("--position", `${(100 * time) / duration}%`);
  preview.style.backgroundPosition = `${(frame % 6) * 20}% ${(Math.floor(frame / 6) * 100) / 3}%`;
  previewTime.textContent = clock(time);
  track.dataset.preview = "";
}

function hidePreview() {
  delete track.dataset.preview;
}

seek.addEventListener("pointermove", (event) => {
  if (dragStart === undefined && event.pointerType === "mouse") showPreview((duration * event.offsetX) / seek.clientWidth);
});
seek.addEventListener("pointerleave", hidePreview);
seek.addEventListener("blur", hidePreview);
seek.addEventListener("pointerdown", (event) => {
  if (event.isPrimary && event.button === 0) dragStart = seek.valueAsNumber;
});
seek.addEventListener("pointercancel", () => {
  if (dragStart === undefined) return;
  seek.valueAsNumber = dragStart;
  progress(dragStart);
  dragStart = undefined;
  hidePreview();
});
seek.addEventListener("input", () => {
  progress(seek.valueAsNumber);
  showPreview(seek.valueAsNumber);
});
function playFromSlider() {
  dragStart = undefined;
  hidePreview();
  play(seek.valueAsNumber === duration ? duration - 1 : seek.valueAsNumber);
}
seek.addEventListener("pointerup", (event) => {
  if (event.isPrimary && dragStart !== undefined) playFromSlider();
});
seek.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    playFromSlider();
  }
});

// Pause when the viewer scrolls past the movie, without interrupting the scroll into it.
new IntersectionObserver(([entry]) => {
  if (!entry.isIntersecting && !document.fullscreenElement) video.pause();
}).observe(video);

export {};
