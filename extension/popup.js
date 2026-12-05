const conn = document.getElementById("conn");
const rec = document.getElementById("rec");
const hint = document.getElementById("hint");

function render(s) {
  conn.className = "row" + (s.connected ? " ok" : "");
  conn.lastElementChild.textContent = s.connected ? "Connected to Tasma on this Mac" : "Tasma is not running";
  rec.className = "row" + (s.recording ? " rec" : "");
  rec.lastElementChild.textContent = s.recording
    ? `Recording ${s.recording.id} · ${s.recording.scope === "allTabs" ? "all tabs" : "active tab"} · ${s.sent || 0} events`
    : "Not recording";
  hint.innerHTML = s.connected
    ? 'Start and stop recordings from the Tasma menu bar app. <a href="http://localhost:47823/" target="_blank">Library</a>'
    : "Open the Tasma app; this extension reconnects within 30 seconds.";
}

function refresh() {
  chrome.runtime.sendMessage({ type: "tasma-status" }, (s) => render(s || {}));
}
refresh();
setInterval(refresh, 1000);
