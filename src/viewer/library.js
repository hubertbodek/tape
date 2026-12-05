const grid = document.getElementById("grid");

async function load() {
  const list = await (await fetch("/api/recordings")).json();
  if (!list.length) {
    grid.innerHTML = `<div class="empty">No recordings yet. Start one from the Tasma menu bar icon.</div>`;
    return;
  }
  grid.innerHTML = list
    .map((r) => {
      const poster = r.status === "ready" ? `style="background-image:url('/api/recordings/${r.id}/poster.jpg')"` : "";
      const dur = r.durationMs != null ? `<span class="dur">${T.clock(r.durationMs)}</span>` : "";
      const status = r.status === "ready" ? "" : `<span class="pill ${r.status}">${r.status}</span>`;
      const tr = r.transcript?.status === "done" ? `<span title="Transcript">${T.esc(r.transcript.language || "")} transcript</span>` : "";
      return `<a class="card" href="/r/${r.id}">
        <div class="thumb" ${poster}>${dur}</div>
        <div class="body">
          <div class="title">${T.esc(r.title || "Untitled recording")}</div>
          <div class="meta"><span>${T.when(r.createdAt)}</span>${tr ? "<span>·</span>" + tr : ""}<span class="spacer"></span>${status}
            <button data-copy="${T.esc(r.link)}" title="Copy link for an agent">Copy link</button></div>
        </div>
      </a>`;
    })
    .join("");
}

grid.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-copy]");
  if (!btn) return;
  e.preventDefault();
  T.copy(btn.dataset.copy);
});

load();
T.extStatus();
T.stream(() => load());
setInterval(T.extStatus, 10000);
