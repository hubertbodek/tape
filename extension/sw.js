// Service worker: keeps one WebSocket to the Tasma daemon on this Mac. The daemon says when a
// recording starts and stops; while it runs, page events and browser-level events go to it.
const DAEMON = "ws://127.0.0.1:47823/ext";
const MAX_BUFFER = 5000;

let ws = null;
let connecting = false;
let recording = null; // { id, startedAtMs }
let buffer = [];
let sent = 0;
const requestStarts = new Map();

async function sourceInfo() {
  let { sourceId } = await chrome.storage.local.get("sourceId");
  if (!sourceId) {
    sourceId = crypto.randomUUID();
    await chrome.storage.local.set({ sourceId });
  }
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const brand = brands.find((b) => !/not.?a.?brand/i.test(b.brand) && b.brand !== "Chromium") || brands.find((b) => b.brand === "Chromium");
  const ua = navigator.userAgent.match(/Chrome\/(\d+)/);
  return { id: sourceId, name: brand ? `${brand.brand} ${brand.version}` : `Chromium ${ua ? ua[1] : ""}`.trim(), kind: "chromium" };
}

async function setRecording(r) {
  recording = r;
  if (r) {
    sent = 0;
    await chrome.storage.local.set({ recording: r });
    chrome.action.setBadgeText({ text: "REC" });
    chrome.action.setBadgeBackgroundColor({ color: "#d92d20" });
  } else {
    flush();
    buffer = [];
    await chrome.storage.local.remove("recording");
    chrome.action.setBadgeText({ text: "" });
  }
}

function connect() {
  if (ws || connecting) return;
  connecting = true;
  let socket;
  try {
    socket = new WebSocket(DAEMON);
  } catch {
    connecting = false;
    return;
  }
  socket.onopen = async () => {
    connecting = false;
    ws = socket;
    socket.send(JSON.stringify({ type: "hello", source: await sourceInfo() }));
    chrome.storage.local.set({ connected: true });
  };
  socket.onmessage = async (msg) => {
    let data;
    try {
      data = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (data.type === "hello" || data.type === "ping") {
      const id = data.recordingId || null;
      if (id && (!recording || recording.id !== id)) await setRecording({ id, startedAtMs: data.startedAtMs || Date.now() });
      if (!id && recording) await setRecording(null);
    } else if (data.type === "start") {
      await setRecording({ id: data.recordingId, startedAtMs: data.startedAtMs });
    } else if (data.type === "stop") {
      if (recording && recording.id === data.recordingId) await setRecording(null);
    }
  };
  socket.onclose = () => {
    connecting = false;
    if (ws === socket) ws = null;
    chrome.storage.local.set({ connected: false });
    // Without the daemon nobody would receive the events; stop capturing in pages.
    if (recording) setRecording(null);
  };
  socket.onerror = () => socket.close();
}

function flush() {
  if (!recording || !buffer.length || !ws || ws.readyState !== WebSocket.OPEN) return;
  const events = buffer;
  buffer = [];
  sent += events.length;
  ws.send(JSON.stringify({ type: "events", recordingId: recording.id, events }));
  chrome.storage.local.set({ sent });
}

function push(event) {
  if (!recording) return;
  buffer.push(event);
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
  if (buffer.length >= 100) flush();
}
setInterval(flush, 300);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "tasma-events" || !recording || !Array.isArray(msg.events)) return;
  const tabId = sender.tab ? sender.tab.id : undefined;
  for (const e of msg.events) {
    e.tabId = tabId;
    e.pageUrl = e.pageUrl || sender.url || (sender.tab && sender.tab.url);
    push(e);
  }
});

// ---------- browser-level events the page cannot see ----------
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || !recording || !/^https?:|^file:/.test(d.url)) return;
  push({ kind: "navigation", t: Math.round(d.timeStamp), url: d.url, transition: d.transitionType, tabId: d.tabId });
});
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId !== 0 || !recording) return;
  push({ kind: "navigation", t: Math.round(d.timeStamp), url: d.url, transition: "history", tabId: d.tabId });
});

// Documents, and any asset that failed. fetch/XHR come from the page hook with their bodies.
const FILTER = { urls: ["<all_urls>"] };
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (recording && d.tabId >= 0) requestStarts.set(d.requestId, d.timeStamp);
}, FILTER);

function fromWebRequest(d, extra) {
  const start = requestStarts.get(d.requestId) ?? d.timeStamp;
  requestStarts.delete(d.requestId);
  if (!recording || d.tabId < 0 || d.type === "xmlhttprequest" || d.url.startsWith("ws://127.0.0.1:47823")) return;
  const failed = extra.error || (d.statusCode !== undefined && d.statusCode >= 400);
  const isDocument = d.type === "main_frame" || d.type === "sub_frame";
  if (!isDocument && !failed) return;
  const headers = {};
  for (const h of d.responseHeaders || []) headers[h.name.toLowerCase()] = h.value || "";
  push({
    kind: "network", t: Math.round(start), requestId: `w${d.requestId}`, method: d.method, url: d.url,
    resourceType: isDocument ? "document" : d.type === "other" ? "other" : d.type,
    status: d.statusCode ?? 0, statusText: d.statusLine, durationMs: Math.round(d.timeStamp - start),
    error: extra.error, responseHeaders: headers, mimeType: headers["content-type"], tabId: d.tabId,
    pageUrl: d.initiator,
  });
}
chrome.webRequest.onCompleted.addListener((d) => fromWebRequest(d, {}), FILTER, ["responseHeaders"]);
chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (d.error === "net::ERR_ABORTED" && d.type !== "main_frame") return requestStarts.delete(d.requestId);
  fromWebRequest(d, { error: d.error });
}, FILTER);

// ---------- staying connected ----------
chrome.alarms.create("tasma-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.remove("recording");
  connect();
});
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === "tasma-status") {
    connect();
    reply({ connected: !!ws, recording, sent });
  }
});
connect();
