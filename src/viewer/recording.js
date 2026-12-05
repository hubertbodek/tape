const id = location.pathname.split("/").filter(Boolean)[1];
const video = document.getElementById("video");
const list = document.getElementById("list");
const q = document.getElementById("q");
let meta = null;
let events = [];
let transcript = [];
let tab = "timeline";
let open = new Set();

const isApi = (e) => ["fetch", "xhr", "document", "websocket"].includes(e.resourceType);
const failed = (e) => !!e.error || e.status === 0 || e.status >= 400;

function rowsFor(which) {
  const say = transcript.map((s) => ({ ms: s.startMs, kind: "say", text: s.text, end: s.endMs }));
  if (which === "transcript") return say;
  if (which === "network") return events.filter((e) => e.kind === "network");
  if (which === "console") return events.filter((e) => e.kind === "console");
  const tl = events.filter((e) => (e.kind === "network" ? isApi(e) || failed(e) : e.kind === "console" ? e.level === "error" || e.level === "warn" : true));
  return [...tl, ...say].sort((a, b) => a.ms - b.ms || (a.kind === "say" ? -1 : 1));
}

function host(url) {
  try {
    const u = new URL(url);
    return u.host + u.pathname + u.search;
  } catch {
    return url;
  }
}

function summary(e) {
  switch (e.kind) {
    case "say":
      return `“${T.esc(e.text)}”`;
    case "network": {
      const st = e.error ? `<span class="status">${T.esc(e.error)}</span>` : `<span class="status ${failed(e) ? "" : "ok"}">${e.status ?? "…"}</span>`;
      return `${st}${T.esc(e.method)} <span class="url">${T.esc(host(e.url))}</span>`;
    }
    case "console":
      return T.esc(e.message.slice(0, 400));
    case "navigation":
      return `<span class="url">${T.esc(e.url)}</span>`;
    case "click":
      return `${e.text ? `“${T.esc(e.text)}” ` : ""}<span class="muted mono">${T.esc(e.selector)}</span>`;
    case "input":
      return `${T.esc(e.value)} <span class="muted mono">→ ${T.esc(e.selector)}</span>`;
  }
  return "";
}

function kindLabel(e) {
  if (e.kind === "say") return "voice";
  if (e.kind === "network") return e.resourceType === "document" ? "page" : e.resourceType;
  if (e.kind === "console") return e.level;
  if (e.kind === "navigation") return "nav";
  return e.kind;
}

function block(title, body) {
  if (body == null || body === "") return "";
  return `<b>${title}</b>${T.esc(body)}`;
}
function headers(h) {
  return h && Object.keys(h).length ? Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\n") : null;
}
function pretty(body) {
  if (!body) return body;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function detail(e) {
  if (e.kind === "network") {
    return [
      block("URL", `${e.method} ${e.url}`),
      block("Status", e.error ? `failed: ${e.error}` : `${e.status} ${e.statusText || ""} · ${Math.round(e.durationMs ?? 0)} ms · ${e.resourceType}`),
      block("Request body", pretty(e.requestBody)),
      block("Response body", pretty(e.responseBody)),
      block("Request headers", headers(e.requestHeaders)),
      block("Response headers", headers(e.responseHeaders)),
    ].join("");
  }
  if (e.kind === "console") return [block("Message", e.message), block("Stack", e.stack), block("Page", e.pageUrl)].join("");
  return [block("Page", e.pageUrl), block("Selector", e.selector)].join("");
}

function render() {
  const needle = q.value.trim().toLowerCase();
  const rows = rowsFor(tab).filter((e) => !needle || JSON.stringify(e).toLowerCase().includes(needle));
  list.innerHTML =
    rows
      .map((e) => {
        const key = e.kind === "say" ? `s${e.ms}` : `e${e.index}`;
        const cls = [
          "ev",
          e.kind === "say" ? "say" : "",
          (e.kind === "network" && failed(e)) || (e.kind === "console" && e.level === "error") ? "err" : "",
          e.kind === "console" && e.level === "warn" ? "warn" : "",
        ].join(" ");
        const idx = e.index != null ? ` #${e.index}` : "";
        const canOpen = e.kind === "network" || e.kind === "console" || e.kind === "click" || e.kind === "input";
        return `<div class="${cls}" data-ms="${e.ms}" data-end="${e.end ?? e.ms + 1500}" data-key="${key}" data-open="${canOpen ? 1 : ""}">
          <span class="t" title="${idx.trim()}">${T.clock(e.ms)}</span><span class="k">${kindLabel(e)}</span><span class="x">${summary(e)}</span>
          ${open.has(key) ? `<div class="detail">${detail(e)}</div>` : ""}
        </div>`;
      })
      .join("") || `<div class="empty">Nothing here.</div>`;
  highlight();
}

function counts() {
  const n = { timeline: rowsFor("timeline").length, network: rowsFor("network").length, console: rowsFor("console").length, transcript: transcript.length };
  for (const b of document.querySelectorAll("#tabs button")) b.querySelector(".n").textContent = n[b.dataset.tab] || "";
}

function highlight() {
  const now = video.currentTime * 1000;
  // One "current" event: the last one at or before the playhead. Voiceover rows light up while spoken.
  let last = null;
  for (const row of list.children) {
    if (!row.dataset.ms) continue;
    const ms = Number(row.dataset.ms);
    if (row.classList.contains("say")) row.classList.toggle("now", now >= ms && now < Number(row.dataset.end));
    else {
      row.classList.remove("now");
      if (ms <= now) last = row;
    }
  }
  if (last && video.currentTime > 0) last.classList.add("now");
  const seg = transcript.find((s) => now >= s.startMs && now <= s.endMs);
  const say = document.getElementById("say");
  say.textContent = seg ? seg.text : "—";
  say.className = seg ? "" : "muted";
}

list.addEventListener("click", (e) => {
  if (e.target.closest(".detail")) return;
  const row = e.target.closest(".ev");
  if (!row) return;
  video.currentTime = Math.max(0, Number(row.dataset.ms) / 1000 - 0.3);
  if (row.dataset.open) {
    const key = row.dataset.key;
    open.has(key) ? open.delete(key) : open.add(key);
    render();
  }
});

document.getElementById("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  tab = b.dataset.tab;
  for (const x of document.querySelectorAll("#tabs button")) x.classList.toggle("on", x === b);
  render();
});
q.addEventListener("input", render);
video.addEventListener("timeupdate", highlight);

document.getElementById("copy").addEventListener("click", () => T.copy(meta.link));
const title = document.getElementById("title");
title.addEventListener("change", async () => {
  await fetch(`/api/recordings/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: title.value }) });
  T.toast("Title saved");
});

function showMeta() {
  document.getElementById("rid").textContent = id;
  document.title = `${meta.title || "Recording"} · Tasma`;
  if (document.activeElement !== title) title.value = meta.title || "";
  const st = document.getElementById("status");
  st.innerHTML = meta.status === "ready" ? "" : `<span class="pill ${meta.status}">${meta.status}</span>`;
  const f = [];
  f.push(new Date(meta.createdAt).toLocaleString());
  if (meta.durationMs != null) f.push(T.clock(meta.durationMs));
  if (meta.video?.width) f.push(`${meta.video.width}×${meta.video.height}`);
  f.push(meta.video?.hasAudio ? "microphone" : "no audio");
  if (meta.transcript?.status) f.push(`transcript: ${meta.transcript.status}${meta.transcript.language ? ` (${meta.transcript.language})` : ""}`);
  if (meta.sources?.length) f.push(`browser: ${meta.sources.map((s) => s.name).join(", ")}`);
  document.getElementById("facts").innerHTML = f.map((x) => `<span>${T.esc(x)}</span>`).join("");
}

async function load() {
  meta = await (await fetch(`/api/recordings/${id}`)).json();
  if (meta.error && !meta.id) {
    document.querySelector(".stage").innerHTML = `<div class="empty">${T.esc(meta.error)}</div>`;
    return;
  }
  showMeta();
  if (meta.status === "ready" || meta.status === "processing") {
    if (!video.src) {
      video.src = `/api/recordings/${id}/video`;
      video.poster = `/api/recordings/${id}/poster.jpg`;
    }
  }
  [events, transcript] = await Promise.all([
    fetch(`/api/recordings/${id}/events`).then((r) => r.json()),
    fetch(`/api/recordings/${id}/transcript`).then((r) => r.json()),
  ]);
  counts();
  render();
}

load();
T.stream((m) => {
  if (m.id === id) load();
});
