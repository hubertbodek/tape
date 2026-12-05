const $ = (id) => document.getElementById(id);

const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

let shownHint = null;
function hint(connected) {
  if (shownHint === connected) return; // rebuilding every second would reset focus on the link
  shownHint = connected;
  const el = $("hint");
  el.replaceChildren();
  if (!connected) {
    el.textContent = "Open the Tape app; this extension reconnects within 30 seconds.";
    return;
  }
  const keys = document.createElement("span");
  keys.className = "keys";
  for (const k of ["⌃", "⌥", "⌘", "R"]) {
    const kbd = document.createElement("kbd");
    kbd.textContent = k;
    keys.append(kbd);
  }
  const text = document.createElement("span");
  text.append("Record with ", keys);
  const a = document.createElement("a");
  a.href = "http://localhost:47823/";
  a.target = "_blank";
  a.textContent = "Library";
  el.append(text, a);
}

function render(s) {
  const rec = s.connected && s.recording;
  $("status").className = "status" + (rec ? " rec" : s.connected ? " ok" : "");
  $("status-text").textContent = rec
    ? `Recording ${s.recording.scope === "allTabs" ? "all tabs" : "the active tab"}`
    : s.connected
      ? "Connected to Tape on this Mac"
      : "Tape is not running";
  $("elapsed").hidden = !rec;
  if (rec) $("elapsed").textContent = `REC ${clock(Date.now() - s.recording.startedAtMs)}`;
  $("counters").hidden = !rec;
  const counts = s.counts || {};
  for (const k of ["network", "console", "click"]) $(`n-${k}`).textContent = String(counts[k] || 0);
  hint(!!s.connected);
}

function refresh() {
  chrome.runtime.sendMessage({ type: "tape-status" }, (s) => render(s || {}));
}
refresh();
setInterval(refresh, 1000);
