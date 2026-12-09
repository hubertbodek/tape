// Service worker: keeps one WebSocket to the Tape daemon on this Mac. The daemon says when a
// recording starts and stops; while it runs, page events and browser-level events go to it.
// When the user takes a screenshot in Tape, the daemon asks once for a snapshot: the tab in front
// and the recent console errors and failed requests of the pages in scope.
const DAEMON = "ws://127.0.0.1:47823/ext";
importScripts("sourcemap.js");
const MAX_BUFFER = 5000;

let ws = null;
let connecting = false;
let recording = null; // { id, startedAtMs, scope: "activeTab" | "allTabs" }
let activeTabId = null; // the tab in front of the most recently focused browser window
let reportedTabId = null; // the tab the last "tab" event named, so each switch is reported once
let buffer = [];
let sent = 0;
let counts = { network: 0, console: 0, click: 0 }; // per kind, for the popup's counters
const requestStarts = new Map();

// Chrome Web Store builds receive an update_url from the store and auto-update through the browser.
// They must never reload themselves against the daemon's bundled unpacked copy.
const IS_STORE_INSTALL = Boolean(chrome.runtime.getManifest().update_url);

// `npm run tape:use` (and the release daemon) copy this folder to one place the browser loads it
// from and stamp the copy with version.json. When the daemon runs a checkout whose extension
// differs from what this worker started with, reload once to pick up the copied files. Without a
// stamp (loaded straight from a checkout, in tests, or installed from the Chrome Web Store) nothing
// reloads.
const OWN_VERSION = IS_STORE_INSTALL
  ? Promise.resolve(null)
  : fetch(chrome.runtime.getURL("version.json"))
      .then((r) => (r.ok ? r.json() : null))
      .then((v) => (v && v.hash) || null)
      .catch(() => null);

async function reloadIfStale(daemonVersion, recordingId) {
  if (IS_STORE_INSTALL) return false;
  const own = await OWN_VERSION;
  if (!daemonVersion || !own || own === daemonVersion || recordingId) return false;
  const pair = `${own}>${daemonVersion}`;
  const { reloadedFor } = await chrome.storage.local.get("reloadedFor");
  if (reloadedFor === pair) return false; // already tried; the copy on disk did not change
  await chrome.storage.local.set({ reloadedFor: pair });
  chrome.runtime.reload();
  return true;
}

async function sourceInfo() {
  let { sourceId } = await chrome.storage.local.get("sourceId");
  if (!sourceId) {
    sourceId = crypto.randomUUID();
    await chrome.storage.local.set({ sourceId });
  }
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const brand = brands.find((b) => !/not.?a.?brand/i.test(b.brand) && b.brand !== "Chromium") || brands.find((b) => b.brand === "Chromium");
  const ua = navigator.userAgent.match(/Chrome\/(\d+)/);
  return {
    id: sourceId,
    name: brand ? `${brand.brand} ${brand.version}` : `Chromium ${ua ? ua[1] : ""}`.trim(),
    kind: "chromium",
    // For Copy Diagnostics: which extension this browser runs.
    version: chrome.runtime.getManifest().version,
    build: (await OWN_VERSION) || undefined,
  };
}

// Chrome injects manifest content scripts only into pages loaded after the extension.
// Tabs that were already open get them here; the scripts' own guards make this idempotent.
async function injectOpenTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*", "file:///*"] });
  } catch {
    return;
  }
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined || tab.discarded) return;
      const target = { tabId: tab.id, allFrames: true };
      try {
        await chrome.scripting.executeScript({ target, files: ["page-hook.js"], world: "MAIN", injectImmediately: true });
        await chrome.scripting.executeScript({ target, files: ["relay.js"], injectImmediately: true });
      } catch {
        // chrome:// pages, the Web Store, PDFs: not scriptable.
      }
    }),
  );
}

// While recording, a "tab" event marks each tab the user brings to the front, so the timeline shows
// where they went; `initial` names the tab in front when the recording started.
function noteActiveTab(tab, initial = false) {
  activeTabId = tab.id;
  if (!recording || tab.id === reportedTabId) return;
  reportedTabId = tab.id;
  push({
    kind: "tab",
    t: Date.now(),
    tabId: tab.id,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title || undefined,
    initial: initial || undefined,
  });
}

async function refreshActiveTab(windowId, initial = false) {
  try {
    const query = windowId !== undefined ? { active: true, windowId } : { active: true, lastFocusedWindow: true };
    const [tab] = await chrome.tabs.query(query);
    if (tab && tab.id !== undefined) noteActiveTab(tab, initial);
  } catch {}
}
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  activeTabId = tabId;
  try {
    noteActiveTab(await chrome.tabs.get(tabId));
  } catch {}
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  // WINDOW_ID_NONE means another app took focus; keep the last browser tab.
  if (windowId !== chrome.windows.WINDOW_ID_NONE) refreshActiveTab(windowId);
});

/** With scope "activeTab", only events from the tab in front are kept; the rest never leave the browser. */
function inScope(event) {
  // A tab event is about the tab that just came to the front, even if the user has moved on since.
  if (!recording || recording.scope === "allTabs" || event.kind === "tab") return true;
  return event.tabId === undefined || event.tabId === activeTabId;
}

const ICONS = { 16: "icons/16.png", 32: "icons/32.png", 48: "icons/48.png", 128: "icons/128.png" };
const ICONS_REC = { 16: "icons/rec-16.png", 32: "icons/rec-32.png", 48: "icons/rec-48.png", 128: "icons/rec-128.png" };

async function setRecording(r) {
  // The recording ends here (stopped, or replaced by another): send what is still waiting before `recording` changes,
  // or flush() would send nothing and push() would drop the clicks whose source lookup has not finished.
  if (recording && (!r || r.id !== recording.id)) {
    settlePendingClicks();
    flush();
  }
  const starting = r && (!recording || recording.id !== r.id);
  recording = r;
  if (r) {
    if (starting) {
      sent = 0;
      counts = { network: 0, console: 0, click: 0 };
      reportedTabId = null;
      await refreshActiveTab(undefined, true);
    }
    await chrome.storage.local.set({ recording: r });
    if (starting) await injectOpenTabs();
    chrome.action.setIcon({ path: ICONS_REC });
    chrome.action.setBadgeText({ text: "REC" });
    chrome.action.setBadgeBackgroundColor({ color: "#e5342b" });
    chrome.action.setBadgeTextColor?.({ color: "#ffffff" });
  } else {
    buffer = [];
    await chrome.storage.local.remove("recording");
    chrome.action.setIcon({ path: ICONS });
    chrome.action.setBadgeText({ text: "" });
  }
}

// After the daemon goes away (Tape quit or restarted), retry quickly with backoff while this worker
// is awake, so a recording started right after Tape reopens has the browser. The alarm below covers
// a worker that slept in between.
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 10_000;
let retryDelay = RETRY_MIN_MS;
let retryTimer = null;
function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

function connect() {
  if (ws || connecting) return;
  connecting = true;
  let socket;
  try {
    socket = new WebSocket(DAEMON);
  } catch {
    connecting = false;
    scheduleReconnect();
    return;
  }
  socket.onopen = async () => {
    connecting = false;
    ws = socket;
    retryDelay = RETRY_MIN_MS;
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
    if (data.type === "hello" && (await reloadIfStale(data.extension, data.recordingId))) return;
    if (data.type === "hello" || data.type === "ping") {
      const id = data.recordingId || null;
      if (id && (!recording || recording.id !== id))
        await setRecording({ id, startedAtMs: data.startedAtMs || Date.now(), scope: data.scope || "activeTab" });
      if (!id && recording) await setRecording(null);
    } else if (data.type === "start") {
      await setRecording({ id: data.recordingId, startedAtMs: data.startedAtMs, scope: data.scope || "activeTab" });
    } else if (data.type === "stop") {
      if (recording && recording.id === data.recordingId) await setRecording(null);
    } else if (data.type === "snapshot" && data.snapshotId) {
      const answer = await snapshot(data.scope === "allTabs" ? "allTabs" : "activeTab");
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "snapshot", snapshotId: data.snapshotId, ...answer }));
    }
  };
  socket.onclose = () => {
    connecting = false;
    if (ws === socket) ws = null;
    chrome.storage.local.set({ connected: false });
    // Without the daemon nobody would receive the events; stop capturing in pages.
    if (recording) setRecording(null);
    scheduleReconnect();
  };
  socket.onerror = () => socket.close();
}

function flush() {
  if (!recording || !buffer.length || !ws || ws.readyState !== WebSocket.OPEN) return;
  const events = buffer;
  buffer = [];
  sent += events.length;
  for (const e of events) if (e.kind in counts) counts[e.kind]++;
  ws.send(JSON.stringify({ type: "events", recordingId: recording.id, events }));
  chrome.storage.local.set({ sent });
}

function push(event) {
  if (!recording || !inScope(event)) return;
  buffer.push(event);
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
  if (buffer.length >= 100) flush();
}
setInterval(flush, 300);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "tape-events" || !recording || !Array.isArray(msg.events)) return;
  const tabId = sender.tab ? sender.tab.id : undefined;
  for (const e of msg.events) {
    e.tabId = tabId;
    e.pageUrl = e.pageUrl || sender.url || (sender.tab && sender.tab.url);
    if (e.kind === "click" && e.component && Array.isArray(e.component.frames)) pushWithSource(e, sender.origin);
    else push(e);
  }
});

// A React 19 click names its JSX by positions in the code the browser ran, nearest element first. Map them to the
// files they were written in and keep the first outside node_modules; a page without source maps keeps the browser's
// position. Fetched from here, not the page, so these requests never show up as the page's own network traffic.
// A click waits for its lookup at most 1.5 s; if the recording ends first, settlePendingClicks() stores it at once
// with the browser's position, because the last click before stop is often the one that shows the bug.
const pendingClicks = new Set(); // settle functions of clicks whose source lookup is still running

function settlePendingClicks() {
  for (const settle of [...pendingClicks]) settle();
}

function pushWithSource(e, origin) {
  const { frames, scripts, ...component } = e.component;
  e.component = component;
  const list = frames.filter((f) => f && typeof f.url === "string").slice(0, 6);
  if (!list.length) return push(e);
  const first = { file: tapeSourceMap.displayPath(list[0].url), line: list[0].line, column: list[0].column };
  let timer;
  const settle = (source) => {
    if (!pendingClicks.delete(settle)) return; // already stored
    clearTimeout(timer);
    component.source = source || first;
    push(e);
  };
  pendingClicks.add(settle);
  timer = setTimeout(settle, 1500);
  (async () => {
    let fallback = null;
    for (const frame of list) {
      const at = await tapeSourceMap.resolveFrame(
        frame,
        origin,
        Array.isArray(scripts) ? scripts.filter((u) => typeof u === "string") : [],
      );
      if (!/(^|\/)node_modules\//.test(at.file)) return at;
      fallback = fallback || at;
    }
    return fallback;
  })().then(settle, () => settle());
}

// ---------- browser-level events the page cannot see ----------
chrome.webNavigation.onCommitted.addListener((d) => {
  // The tab shows another document now, also when Back brought it from the cache with no request at all.
  // What failed after the navigation began belonged to the page being left; the document's own load stays.
  if (d.frameId === 0) forget(d.tabId, d.url);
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
  // The tab is leaving its page: what failed to load there says nothing about the next one.
  if (d.type === "main_frame") forget(d.tabId);
}, FILTER);

// fetch/XHR are recorded here too, without bodies, as a fallback for pages whose hook did not run
// (for example a request fired before the page script loaded). The reader drops these duplicates
// when the page hook reported the same request with its bodies.
function fromWebRequest(d, extra) {
  const started = requestStarts.get(d.requestId);
  const start = started ?? d.timeStamp;
  requestStarts.delete(d.requestId);
  if (d.tabId < 0 || d.url.startsWith("ws://127.0.0.1:47823") || d.url.startsWith("http://127.0.0.1:47823")) return;
  const isApi = d.type === "xmlhttprequest";
  const failed = extra.error || (d.statusCode !== undefined && d.statusCode >= 400);
  const isDocument = d.type === "main_frame" || d.type === "sub_frame";
  // Failed documents and assets are also kept for a screenshot (the page keeps its failed fetch/XHR itself).
  const keep = failed && !isApi;
  if (!keep && (!recording || (!isDocument && !isApi))) return;
  const headers = {};
  for (const h of d.responseHeaders || []) headers[h.name.toLowerCase()] = h.value || "";
  const event = {
    kind: "network",
    t: Math.round(start),
    requestId: `w${d.requestId}`,
    method: d.method,
    url: d.url,
    resourceType: isDocument ? "document" : isApi ? "xhr" : d.type,
    status: d.statusCode ?? 0,
    statusText: d.statusLine,
    // Request starts are tracked only while recording.
    durationMs: started === undefined ? undefined : Math.round(d.timeStamp - start),
    error: extra.error,
    responseHeaders: headers,
    mimeType: headers["content-type"],
    tabId: d.tabId,
    pageUrl: d.initiator,
  };
  if (keep) rememberFailed(event);
  push(event);
}
chrome.webRequest.onCompleted.addListener((d) => fromWebRequest(d, {}), FILTER, ["responseHeaders"]);
chrome.webRequest.onErrorOccurred.addListener((d) => {
  // Aborted subresources and requests an ad blocker stopped are noise, not page failures.
  if ((d.error === "net::ERR_ABORTED" || d.error === "net::ERR_BLOCKED_BY_CLIENT") && d.type !== "main_frame") {
    return requestStarts.delete(d.requestId);
  }
  fromWebRequest(d, { error: d.error });
}, FILTER);

// ---------- a screenshot's snapshot ----------
// Nothing here leaves the browser until the daemon asks, which it does when the user takes a
// screenshot in Tape with this browser in front.
const RECENT_FAILED = 30;
const SNAPSHOT_TABS = 50;
const SNAPSHOT_FRAMES = 30;
const SNAPSHOT_EVENTS = 200;
const recentFailed = new Map(); // tabId -> the tab's last failed documents and assets

function rememberFailed(event) {
  const list = recentFailed.get(event.tabId) || [];
  list.push(event);
  if (list.length > RECENT_FAILED) list.shift();
  recentFailed.set(event.tabId, list);
}
chrome.tabs.onRemoved.addListener((tabId) => recentFailed.delete(tabId));

/** Drops a tab's failed loads, except those of `keepUrl`. */
function forget(tabId, keepUrl) {
  const kept = keepUrl === undefined ? [] : (recentFailed.get(tabId) || []).filter((e) => e.url === keepUrl);
  if (kept.length) recentFailed.set(tabId, kept);
  else recentFailed.delete(tabId);
}

const within = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);

/**
 * The tab in front, and the recent errors of that tab (scope "activeTab") or of every open tab ("allTabs").
 * `focused` says whether that tab's window has the keyboard: two profiles of one browser both answer, and
 * the daemon then knows which of them is the one in front.
 */
async function snapshot(scope) {
  let front;
  let focused = false;
  try {
    [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    focused = !!front && (await chrome.windows.get(front.windowId)).focused === true;
  } catch {}
  let tabs = front ? [front] : [];
  if (scope === "allTabs") {
    try {
      const open = await chrome.tabs.query({ url: ["http://*/*", "https://*/*", "file:///*"] });
      tabs = [...tabs, ...open.filter((t) => !front || t.id !== front.id)].slice(0, SNAPSHOT_TABS);
    } catch {}
  }
  let events = [];
  // Only the newest SNAPSHOT_EVENTS leave, so no more than twice that is held while the answers come in.
  const add = (more) => {
    events.push(...more);
    if (events.length > 2 * SNAPSHOT_EVENTS) events = events.sort((a, b) => a.t - b.t).slice(-SNAPSHOT_EVENTS);
  };
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined || tab.discarded) return;
      add(recentFailed.get(tab.id) || []);
      let frames = [];
      try {
        frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })) || [];
      } catch {}
      await Promise.all(
        frames.slice(0, SNAPSHOT_FRAMES).map(async (frame) => {
          try {
            const answer = await within(chrome.tabs.sendMessage(tab.id, { type: "tape-snapshot" }, { frameId: frame.frameId }), 400);
            add(((answer && answer.events) || []).map((e) => ({ ...e, tabId: tab.id, pageUrl: e.pageUrl || answer.url || frame.url })));
          } catch {
            // chrome:// pages, the Web Store, PDFs, a frame still loading: no content script to answer.
          }
        }),
      );
    }),
  );
  events.sort((a, b) => a.t - b.t);
  return {
    tab: front && front.url ? { tabId: front.id, url: front.url, title: front.title || undefined } : undefined,
    focused,
    events: events.slice(-SNAPSHOT_EVENTS),
  };
}

// ---------- staying connected ----------
chrome.alarms.create("tape-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.remove("recording");
  await injectOpenTabs();
  connect();
});
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === "tape-status") {
    connect();
    reply({ connected: !!ws, recording, sent, counts });
  }
});
connect();
