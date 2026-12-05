window.T = {
  clock(ms) {
    const total = Math.max(0, Math.floor(ms || 0));
    const m = Math.floor(total / 60000);
    const s = Math.floor((total % 60000) / 1000);
    return `${m}:${String(s).padStart(2, "0")}`;
  },
  esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  },
  when(iso) {
    const d = new Date(iso);
    return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  },
  toast(text) {
    const el = document.getElementById("toast");
    el.textContent = text;
    el.classList.add("on");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("on"), 1400);
  },
  async copy(text, label = "Link copied") {
    await navigator.clipboard.writeText(text);
    T.toast(label);
  },
  stream(onRecording) {
    const es = new EventSource("/api/stream");
    es.addEventListener("recording", (e) => onRecording(JSON.parse(e.data)));
    return es;
  },
  async extStatus() {
    const el = document.getElementById("ext");
    if (!el) return;
    try {
      const h = await (await fetch("/api/health")).json();
      el.textContent = h.extensions.length ? `Browser: ${h.extensions.map((e) => e.name).join(", ")}` : "No browser extension connected";
    } catch {
      el.textContent = "";
    }
  },
};
