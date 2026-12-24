// Dev-only datasets for the viewer, picked with `?data=<name>` on the Vite dev server (see DataToggle.tsx).
// They enter through api.ts, the same boundary as the daemon's responses, so the components under test are untouched.
// "worst" is the realistic worst case: the longest values the daemon accepts, every status at once, missing optional
// fields, non-Latin text, a three-hour recording with 1,400 events. It is the regression test for the next layout change.
import { recordingRef } from "@tape/daemon/refs";
import type {
  AgentList,
  Health,
  IndexedEvent,
  OcrFrame,
  Recording,
  ServerConnection,
  ServerToken,
  SetupReport,
  TapeSettings,
  TranscriptSegment,
} from "../api.ts";

export const DATASETS = ["demo", "worst", "empty", "one", "huge", "server"] as const;
export type Dataset = (typeof DATASETS)[number];

export interface Fixture {
  health: Health;
  recordings: Recording[];
  events: Record<string, IndexedEvent[]>;
  transcript: Record<string, TranscriptSegment[]>;
  /** The text on screen per recording (ocr.json); none when absent. */
  ocr?: Record<string, OcrFrame[]>;
  agents: AgentList;
  /** /api/setup and /api/settings; the demo's when absent. */
  setup?: SetupReport;
  settings?: TapeSettings;
  /** /api/server; not connected when absent. */
  server?: ServerConnection;
  /** The server's tokens (GET /api/server/tokens). */
  tokens?: ServerToken[];
}

const NOW = Date.parse("2026-12-05T14:20:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

/** A poster the size and shade of a real screen capture, so cards render like the daemon's posters. */
function poster(w: number, h: number, shade: string, label: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="${shade}"/><rect x="${w * 0.06}" y="${h * 0.1}" width="${w * 0.88}" height="${h * 0.08}" fill="#ffffff22"/><rect x="${w * 0.06}" y="${h * 0.25}" width="${w * 0.5}" height="${h * 0.5}" fill="#ffffff14"/><text x="50%" y="88%" font-family="sans-serif" font-size="${h * 0.06}" fill="#ffffff88" text-anchor="middle">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** Fixture recordings carry their poster in `link`'s sibling field; api.ts reads it from here. */
export const posters: Record<string, string> = {};

let fixtureSeq = 1;

function rec(
  id: string,
  over: Partial<Recording> & { createdAt: string },
  img?: { w: number; h: number; shade: string } | null,
): Recording {
  if (img) posters[id] = poster(img.w, img.h, img.shade, id);
  const number = over.number ?? fixtureSeq++;
  const title = over.title;
  return {
    id,
    number,
    startedAtMs: Date.parse(over.createdAt),
    status: "ready",
    link: `http://localhost:47823/r/${id}`,
    ref: recordingRef({ id, number, title }, { slug: true }),
    video: { file: "video.mp4", width: 2880, height: 1800, hasAudio: true },
    transcript: { status: "done", language: "en" },
    sources: [{ id: "ext1", name: "Helium 141", kind: "chromium" }],
    ...over,
  };
}

const ago = (ms: number) => new Date(NOW - ms).toISOString();

function event(index: number, ms: number, e: Record<string, unknown>): IndexedEvent {
  return { index, ms, t: NOW + ms, pageUrl: "https://shop.example.com/checkout", ...e } as IndexedEvent;
}

// --- demo: what the screens were designed against -------------------------------------------------------------

const demoRecordings = [
  rec("k3x9demo", { title: "Checkout fails on save", createdAt: ago(25 * MIN), durationMs: 42_000 }, { w: 1440, h: 900, shade: "#2b3440" }),
  rec("m2p7demo", { title: "Login redirect loop", createdAt: ago(3 * HOUR), durationMs: 95_000 }, { w: 1440, h: 900, shade: "#3a2f40" }),
  rec(
    "q8r1demo",
    { title: "Search results flicker", createdAt: ago(26 * HOUR), durationMs: 61_000 },
    { w: 1440, h: 900, shade: "#2f4036" },
  ),
];

const demoEvents: IndexedEvent[] = [
  event(0, 800, { kind: "navigation", url: "https://shop.example.com/checkout" }),
  event(1, 1200, {
    kind: "network",
    requestId: "1",
    method: "GET",
    url: "https://shop.example.com/api/cart",
    resourceType: "fetch",
    status: 200,
    statusText: "OK",
    durationMs: 84,
    responseBody: '{"items":2,"total":"49.00"}',
  }),
  event(2, 6400, { kind: "input", selector: "input#email", value: "jane@acme.com" }),
  event(3, 9800, { kind: "click", selector: "button.save", text: "Save changes" }),
  event(4, 10_100, {
    kind: "network",
    requestId: "2",
    method: "POST",
    url: "https://shop.example.com/api/save",
    resourceType: "fetch",
    status: 500,
    statusText: "Internal Server Error",
    durationMs: 212,
    requestBody: '{"email":"jane@acme.com"}',
    responseBody: '{"error":"db timeout"}',
  }),
  event(5, 10_400, { kind: "console", level: "error", message: "Save failed: 500", origin: "console" }),
  event(6, 14_000, { kind: "console", level: "log", message: "retrying", origin: "console" }),
];

/**
 * The third demo recording's events, as Tape.app records them: its start time has a fraction, so every event time
 * does too. Two land in the same millisecond, and a warning comes just after the video ends (61 s). Seven, as the demo's.
 */
const appEvents: IndexedEvent[] = [
  event(0, 1708.25, { kind: "input", selector: "input[name=pw]", value: "••••••••" }),
  event(1, 1708.25, { kind: "click", selector: "button.save", text: "Save changes" }),
  event(2, 9799.25, { kind: "click", selector: "button.pay", text: "Pay now" }),
  event(3, 9899.25, {
    kind: "network",
    requestId: "3",
    method: "POST",
    url: "https://shop.example.com/api/pay",
    resourceType: "fetch",
    status: 500,
    statusText: "Internal Server Error",
    durationMs: 240,
  }),
  event(4, 10_149.25, { kind: "console", level: "error", message: "Payment failed: card declined", origin: "console" }),
  event(5, 14_000.25, { kind: "console", level: "log", message: "retrying", origin: "console" }),
  event(6, 61_799.25, { kind: "console", level: "warn", message: "Still waiting for /api/pay", origin: "console" }),
];

const demoTranscript: TranscriptSegment[] = [
  { startMs: 500, endMs: 4200, text: "Okay, I'm on the checkout page." },
  { startMs: 9000, endMs: 13_500, text: "I click save and nothing happens." },
];

/** A terminal beside the browser: text only OCR finds. */
const demoOcr: OcrFrame[] = [
  { ms: 0, text: "Checkout\nSave", blocks: [] },
  {
    ms: 11_000,
    text: "$ npm run dev\nError: connect ECONNREFUSED 127.0.0.1:5432",
    blocks: [
      { text: "$ npm run dev", box: { x: 0.52, y: 0.62, w: 0.12, h: 0.02 } },
      {
        text: "Error: connect ECONNREFUSED 127.0.0.1:5432",
        box: { x: 0.52, y: 0.65, w: 0.36, h: 0.02 },
      },
    ],
  },
];

const demoHealth: Health = {
  ok: true,
  recording: null,
  extensions: [{ id: "ext1", name: "Helium 141", kind: "chromium" }],
};

const demoSetup: SetupReport = {
  models: [
    {
      id: "whisper",
      label: "Transcription",
      file: "ggml-large-v3-turbo.bin",
      required: true,
      status: "present",
      path: "/Users/jane/.tape/models/ggml-large-v3-turbo.bin",
      bytes: 1_624_555_275,
      total: 1_624_555_275,
    },
    {
      id: "vad",
      label: "Voice detection",
      file: "ggml-silero-v5.1.2.bin",
      required: false,
      status: "present",
      path: "/Users/jane/.tape/models/ggml-silero-v5.1.2.bin",
      bytes: 885_098,
      total: 885_098,
    },
  ],
  downloading: false,
  extension: { connected: [{ id: "ext1", name: "Helium 141", kind: "chromium" }], folder: "/Users/jane/.tape/extension", storeUrl: null },
  tools: [
    { name: "ffmpeg", path: "/opt/homebrew/bin/ffmpeg" },
    { name: "whisper-cli", path: "/opt/homebrew/bin/whisper-cli" },
  ],
  daemon: { url: "http://127.0.0.1:47823", home: "/Users/jane/.tape" },
};

export const demoSettings: TapeSettings = { retentionDays: 30 };

function agents(over: Partial<Record<string, Partial<AgentList["agents"][number]>>> = {}): AgentList {
  const node = "/opt/homebrew/bin/node";
  const entry = "/Users/jane/Developer/tape/apps/daemon/src/mcp/main.ts";
  const base: AgentList["agents"] = [
    {
      id: "claude-code",
      name: "Claude Code",
      installed: true,
      canInstall: true,
      connection: "connected",
      afterInstall: "New Claude Code sessions can use Tape.",
      manual: { kind: "command", text: `claude mcp add -s user tape -- ${node} ${entry}` },
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      installed: true,
      canInstall: true,
      connection: "missing",
      afterInstall: "Quit and reopen Claude to load Tape.",
      manual: {
        kind: "json",
        file: "/Users/jane/Library/Application Support/Claude/claude_desktop_config.json",
        text: JSON.stringify({ mcpServers: { tape: { command: node, args: [entry] } } }, null, 2),
      },
    },
    {
      id: "codex",
      name: "Codex",
      installed: false,
      canInstall: false,
      connection: "missing",
      manual: { kind: "command", text: `codex mcp add tape -- ${node} ${entry}` },
    },
    {
      id: "cursor",
      name: "Cursor",
      installed: true,
      canInstall: true,
      connection: "missing",
      manual: {
        kind: "json",
        file: "/Users/jane/.cursor/mcp.json",
        text: JSON.stringify({ mcpServers: { tape: { command: node, args: [entry] } } }, null, 2),
      },
    },
    {
      id: "antigravity",
      name: "Antigravity",
      installed: true,
      canInstall: true,
      connection: "missing",
      afterInstall: "Refresh Manage MCP Servers in Antigravity, or restart it, to load Tape.",
      manual: {
        kind: "json",
        file: "/Users/jane/.gemini/config/mcp_config.json",
        text: JSON.stringify({ mcpServers: { tape: { command: node, args: [entry] } } }, null, 2),
      },
    },
    {
      id: "vscode",
      name: "VS Code",
      installed: true,
      canInstall: false,
      connection: "missing",
      manual: { kind: "command", text: `code --add-mcp '{"name":"tape","type":"stdio","command":"${node}","args":["${entry}"]}'` },
    },
    {
      id: "other",
      name: "Other agents",
      installed: true,
      canInstall: false,
      connection: "unknown",
      manual: { kind: "json", text: JSON.stringify({ mcpServers: { tape: { command: node, args: [entry] } } }, null, 2) },
    },
  ];
  return { server: { command: node, args: [entry] }, agents: base.map((a) => ({ ...a, ...over[a.id] }) as AgentList["agents"][number]) };
}

const demo: Fixture = {
  health: demoHealth,
  recordings: demoRecordings,
  events: Object.fromEntries(demoRecordings.map((r) => [r.id, r.id === "q8r1demo" ? appEvents : demoEvents])),
  transcript: Object.fromEntries(demoRecordings.map((r) => [r.id, demoTranscript])),
  ocr: Object.fromEntries(demoRecordings.map((r) => [r.id, demoOcr])),
  agents: agents(),
};

// --- worst: the realistic worst case --------------------------------------------------------------------------

// 200 characters: the daemon's limit (server.ts: title.slice(0, 200)) and the title input's maxLength.
const LONG_TITLE =
  "Checkout fails with a 500 after applying discount code SUMMER-2026-VIP on the Polish storefront: repro for Bartholomew, with the network tab, console errors and Safari vs Chrome (second attempt, slow)";
const LONG_HOME = "/Users/aleksandra.wisniewska-kowalczyk";
const LONG_ENTRY = `${LONG_HOME}/Developer/worktrees/tape/t3-276d6abb-8310f926cf9ba9ce/apps/daemon/src/mcp/main.ts`;
const LONG_URL =
  "https://staging.northwind-industries-holdings.example.com/api/v2/storefronts/pl-PL/checkout/sessions/9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f/payment-intents?coupon=SUMMER-2026-VIP&currency=PLN&include=line_items,discounts,shipping_rates,tax_breakdown&utm_source=newsletter&utm_campaign=black-friday-2026-final-reminder";

const worstRecordings = [
  rec(
    "w1long",
    {
      title: LONG_TITLE,
      createdAt: ago(40 * MIN),
      durationMs: 3 * HOUR + 12 * MIN + 7_000,
      transcript: { status: "done", language: "" },
      video: { file: "video.mp4", width: 5120, height: 1440, hasAudio: true },
      sources: [
        { id: "a", name: "Helium 141", kind: "chromium" },
        { id: "b", name: "Google Chrome Canary 145", kind: "chromium" },
        { id: "c", name: "Microsoft Edge Dev 143", kind: "chromium" },
        { id: "d", name: "Arc 1.89", kind: "chromium" },
      ],
    },
    { w: 5120, h: 1440, shade: "#2b3440" },
  ),
  rec(
    "w2url",
    { title: LONG_URL, createdAt: ago(2 * HOUR), durationMs: 18 * MIN, status: "processing", transcript: { status: "pending" } },
    null,
  ),
  rec(
    "w3untitled",
    { createdAt: ago(1 * MIN), status: "recording", durationMs: undefined, transcript: undefined, video: undefined, sources: [] },
    null,
  ),
  rec(
    "w4failed",
    {
      title: "x",
      createdAt: ago(5 * HOUR),
      status: "failed",
      durationMs: undefined,
      error:
        "ffmpeg exited with code 1: moov atom not found (video.mp4 is 0 bytes; Screen Recording permission was revoked while recording)",
      transcript: { status: "failed", error: "whisper-cli: model file not found: ggml-large-v3-turbo.bin" },
      video: { file: "video.mp4" },
    },
    null,
  ),
  rec(
    "w5pl",
    {
      title: "🐛 Zamówienie się nie zapisuje — Đặng Thị Ngọc Hân",
      createdAt: ago(26 * HOUR),
      durationMs: 400,
      transcript: { status: "done", language: "pl" },
      video: { file: "video.mp4", width: 1080, height: 1920, hasAudio: false },
    },
    { w: 1080, h: 1920, shade: "#3a2f40" },
  ),
  rec(
    "w6cjk",
    {
      title: "結帳頁面在套用折扣碼後出現500錯誤並且購物車被清空",
      createdAt: "2025-11-14T09:05:00Z",
      durationMs: 61 * MIN + 5_000,
      transcript: { status: "none" },
    },
    { w: 2880, h: 1800, shade: "#2f4036" },
  ),
  rec(
    "w7rtl",
    {
      title: "خطأ في صفحة الدفع بعد تطبيق رمز الخصم",
      createdAt: ago(3 * 24 * HOUR),
      durationMs: 75_000,
      transcript: { status: "done", language: "ar" },
    },
    { w: 2880, h: 1800, shade: "#40362f" },
  ),
  rec(
    "w8html",
    { title: '<script>alert(1)</script> &amp; **bold** "quotes"', createdAt: ago(6 * 24 * HOUR), durationMs: 9_000 },
    { w: 2880, h: 1800, shade: "#30303a" },
  ),
  // A ready recording whose poster.jpg is missing (ffmpeg failed to grab a frame); the fixture points it at a 404.
  rec("w9noposter", { title: "Line one\nLine two (pasted with a newline)", createdAt: ago(9 * 24 * HOUR), durationMs: 33_000 }, null),
  // Screenshots. An ultrawide area, annotated, with the longest page title and URL the browser can name.
  shot(
    "s1wide",
    { title: LONG_TITLE, createdAt: ago(12 * MIN) },
    {
      width: 5120,
      height: 1440,
      mode: "area",
      annotated: true,
      revision: 7,
      page: { url: LONG_URL, title: "Kasa — Płatność | Northwind Industries Holdings Sklep Internetowy (Staging, nie używać do zamówień)" },
    },
  ),
  // A long scrolling capture of a narrow window with no browser in front: the daemon titles it after the app.
  shot(
    "s2tall",
    { title: "Screenshot of Simulator — iPhone 17 Pro Max", titleGenerated: true, createdAt: ago(30 * MIN) },
    { width: 760, height: 6400, mode: "window", revision: 1, app: "Simulator — iPhone 17 Pro Max" },
  ),
  // A 24×24 area around one icon, renamed to an emoji: the picture is smaller than any box it is drawn in.
  shot(
    "s3tiny",
    { title: "😬", createdAt: ago(50 * MIN) },
    { width: 24, height: 24, mode: "area", revision: 1, page: { url: "a@b.test" } },
  ),
  // Taken seconds ago: the picture is stored, the browser has not answered yet, so no title and no context.
  shot("s4busy", { createdAt: ago(10_000), status: "processing" }, { width: 2880, height: 1800, mode: "screen", revision: 1 }),
];

/** A screenshot as the daemon lists it: kind "screenshot", no video, its picture in `screenshot`. */
function shot(
  id: string,
  over: Partial<Recording> & { createdAt: string },
  info: Omit<NonNullable<Recording["screenshot"]>, "capturedAtMs">,
): Recording {
  const r = rec(id, { kind: "screenshot", durationMs: undefined, video: undefined, transcript: undefined, ...over }, null);
  r.screenshot = { capturedAtMs: Date.parse(over.createdAt) + 9_000, ...info };
  posters[id] = poster(info.width, info.height, "#34404b", id);
  return r;
}

const BIG_BODY = JSON.stringify({
  error: {
    code: "PAYMENT_INTENT_CONFLICT",
    message: "Discount SUMMER-2026-VIP cannot be combined with free shipping",
    traceId: "9f8e7d6c5b4a",
  },
  cart: Array.from({ length: 40 }, (_, i) => ({
    sku: `SKU-${1000 + i}`,
    name: `Organic cotton t-shirt, size ${["S", "M", "L"][i % 3]}`,
    qty: 1 + (i % 3),
    price: "79.00",
  })),
}).slice(0, 2400);

const STACK = `TypeError: Cannot read properties of undefined (reading 'discounts')
    at applyCoupon (https://staging.northwind-industries-holdings.example.com/assets/checkout-9f8e7d6c.js:1:48213)
    at async submitPayment (https://staging.northwind-industries-holdings.example.com/assets/checkout-9f8e7d6c.js:1:51007)
    at async HTMLFormElement.onSubmit (https://staging.northwind-industries-holdings.example.com/assets/index-1a0b9c8d.js:2:991)`;

function worstEvents(): IndexedEvent[] {
  const out: IndexedEvent[] = [];
  const add = (ms: number, e: Record<string, unknown>) => out.push(event(out.length, ms, e));
  add(300, { kind: "navigation", url: LONG_URL });
  add(900, {
    kind: "network",
    requestId: "a1",
    method: "POST",
    url: LONG_URL,
    resourceType: "fetch",
    status: 409,
    statusText: "Conflict",
    durationMs: 1843,
    requestHeaders: {
      "content-type": "application/json",
      cookie: `session=${"a1b2c3d4e5f6".repeat(20)}; cart=9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f; consent=analytics%3Dfalse%26marketing%3Dfalse`,
    },
    requestBody: '{"coupon":"SUMMER-2026-VIP"}',
    responseBody: BIG_BODY,
    responseBodyTruncated: true,
    responseHeaders: { "content-type": "application/json; charset=utf-8", "x-request-id": "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f" },
  });
  // Still open when the recording stopped: no status, no error, no duration. Its messages are named events.
  add(1500, {
    kind: "network",
    requestId: "a2",
    method: "GET",
    url: "https://staging.northwind-industries-holdings.example.com/api/v2/notifications/stream",
    resourceType: "eventsource",
    stream: {
      total: 3,
      bytes: 160,
      messages: [
        { t: NOW + 1520, dir: "info", event: "open", data: "" },
        { t: NOW + 1600, dir: "in", event: "cart-updated", id: "evt_01JF8ZK2Q4", data: '{"items":2,"currency":"PLN"}' },
        { t: NOW + 1900, dir: "in", event: "message", data: "heartbeat" },
        { t: NOW + 4300, dir: "in", event: "coupon-rejected", id: "evt_01JF8ZK9X1", data: '{"code":"SUMMER-2026-VIP","reason":"expired"}' },
      ],
    },
  });
  add(2100, {
    kind: "network",
    requestId: "a3",
    method: "GET",
    url: "https://cdn.analytics-vendor.example.net/tag/v4/collect.js?id=GTM-ABCD123",
    resourceType: "script",
    error: "net::ERR_BLOCKED_BY_CLIENT",
  });
  add(2400, {
    kind: "network",
    requestId: "a4",
    method: "GET",
    url: "https://staging.northwind-industries-holdings.example.com/assets/theme-dark-high-contrast.css",
    resourceType: "stylesheet",
    status: 404,
    statusText: "Not Found",
    durationMs: 31,
  });
  add(2600, {
    kind: "network",
    requestId: "a5",
    method: "POST",
    url: "https://staging.northwind-industries-holdings.example.com/csp-report",
    resourceType: "cspviolationreport",
    status: 204,
    durationMs: 12,
  });
  add(2700, {
    kind: "network",
    requestId: "a6",
    method: "OPTIONS",
    url: LONG_URL,
    resourceType: "preflight",
    status: 0,
    error: "net::ERR_FAILED",
  });
  add(3100, {
    kind: "network",
    requestId: "a7",
    method: "GET",
    url: "wss://staging.northwind-industries-holdings.example.com/realtime",
    resourceType: "websocket",
    status: 101,
    statusText: "Switching Protocols",
    durationMs: 3900,
    error: "WebSocket error",
    // A noisy socket over its caps: an unbroken payload, a binary frame, then an abnormal close.
    stream: {
      total: 1840,
      bytes: 9_400_000,
      dropped: 1834,
      closedAt: NOW + 7000,
      closeCode: 1011,
      closeReason: "internal error",
      messages: [
        { t: NOW + 3150, dir: "info", event: "open", data: "protocol graphql-transport-ws" },
        { t: NOW + 3160, dir: "out", data: '{"type":"connection_init","payload":{"authorization":"[redacted]"}}' },
        { t: NOW + 3300, dir: "in", data: '{"type":"connection_ack"}' },
        {
          t: NOW + 3400,
          dir: "out",
          data: `{"id":"1","type":"subscribe","payload":{"query":"subscription { cart(id: \\"${"9f8e7d6c".repeat(40)}\\") { total } }"}}`,
        },
        { t: NOW + 3500, dir: "in", data: "x".repeat(600), size: 48_213, truncated: true },
        { t: NOW + 3600, dir: "in", data: "[binary, 65536 B]", size: 65_536, binary: true },
        { t: NOW + 6900, dir: "in", data: '{"id":"1","type":"next","payload":{"data":{"cart":{"total":"1299.00"}}}}' },
        { t: NOW + 6950, dir: "info", event: "error", data: "" },
        { t: NOW + 7000, dir: "info", event: "close", data: "1011 internal error" },
      ],
    },
  });
  add(4200, {
    kind: "console",
    level: "error",
    origin: "exception",
    message: `${STACK.split("\n")[0]} while applying coupon SUMMER-2026-VIP to cart 9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f; ${"retrying with exponential backoff (attempt 3 of 5), last response was 409 Conflict from the payment-intents endpoint. ".repeat(3)}`,
    stack: STACK,
  });
  add(4800, {
    kind: "console",
    level: "warn",
    origin: "console",
    message: "Nie udało się zapisać koszyka — spróbuj ponownie. Złoty (zł) wyświetlany jako PLN.",
  });
  add(5100, { kind: "console", level: "info", origin: "console", message: "<b>raw html</b> &amp; **markdown**" });
  add(6000, {
    kind: "click",
    selector:
      'div#root > main.checkout-layout > section.payment-step:nth-child(3) > form#payment-form > div.actions.actions--sticky > button.btn.btn-primary.btn-lg[data-testid="submit-payment"]',
    text: "Zapłać teraz i zaakceptuj regulamin sklepu oraz politykę prywatności",
    component: {
      name: "SubmitPaymentButtonWithTermsAcceptanceConfirmation",
      stack: [
        "CheckoutLayoutWithStickyOrderSummaryAndPromotions",
        "PaymentStepContainerForLoggedInAndGuestCustomers",
        "PaymentForm",
        "PaymentActions",
        "SubmitPaymentButtonWithTermsAcceptanceConfirmation",
      ],
      source: {
        file: "/Users/jane.doe-with-a-long-name/Developer/northwind-industries/storefront/apps/checkout/src/features/payment/components/SubmitPaymentButtonWithTermsAcceptanceConfirmation.tsx",
        line: 1428,
        column: 17,
      },
    },
  });
  add(6500, { kind: "input", selector: "input#password", value: "••••••••" });
  add(7000, {
    kind: "input",
    selector: "textarea#delivery-notes",
    value: "Proszę zostawić paczkę u sąsiada spod 14, jeśli nikogo nie będzie w domu. ".repeat(12).trim(),
  });
  add(8000, { kind: "click", selector: "a", text: "" });
  // A three-hour session: the bulk of the network tab is static assets, the bulk of the console is debug logging.
  for (let i = 0; i < 1210; i++)
    add(9000 + i * 9300, {
      kind: "network",
      requestId: `s${i}`,
      method: "GET",
      url: `https://staging.northwind-industries-holdings.example.com/assets/chunk-${(i * 7919).toString(16)}.js`,
      resourceType: i % 3 ? "script" : "image",
      status: 200,
      statusText: "OK",
      durationMs: 20 + (i % 90),
    });
  for (let i = 0; i < 160; i++)
    add(9500 + i * 71_000, {
      kind: "console",
      level: i % 4 ? "debug" : "log",
      origin: "console",
      message: `[analytics] queued event checkout_step_viewed #${i}`,
    });
  add(HOUR + 12 * MIN, {
    kind: "network",
    requestId: "late",
    method: "PATCH",
    url: "https://staging.northwind-industries-holdings.example.com/api/v2/cart",
    resourceType: "xhr",
    status: 503,
    statusText: "Service Unavailable",
    durationMs: 30_012,
  });
  return out.sort((a, b) => a.ms - b.ms).map((e, i) => ({ ...e, index: i }));
}

const worstTranscript: TranscriptSegment[] = [
  {
    startMs: 2_000,
    endMs: 14_000,
    text: "Okay so I'm on the Polish storefront, I've got two items in the cart, I'm going to apply the summer VIP code, which should give fifteen percent off, and then go to payment, and this is where it falls over every single time, you can see the spinner just sits there and then the whole cart empties out and I'm back at step one with nothing in it, which is what the customer described in the ticket last week.",
  },
  { startMs: 14_500, endMs: 17_000, text: "Teraz klikam „Zapłać teraz” i nic się nie dzieje." },
  { startMs: 17_000, endMs: 17_600, text: "OK." },
  { startMs: HOUR + 11 * MIN, endMs: HOUR + 13 * MIN, text: "And this is the PATCH that times out after thirty seconds." },
];

const worstHealth: Health = {
  ok: true,
  recording: "w3untitled",
  extensions: worstRecordings[0]!.sources!.map((s) => ({ ...s })),
  checkout: {
    path: `${LONG_HOME}/Developer/worktrees/tape/t3-276d6abb-8310f926cf9ba9ce`,
    branch: "t3/app-ui-audit-fixes",
    commit: "949478a",
  },
};

const worstAgents = (() => {
  const a = agents({
    "claude-code": {
      connection: "stale",
      current: {
        command: `${LONG_HOME}/.nvm/versions/node/v22.18.0/bin/node`,
        args: [`${LONG_HOME}/Developer/old-checkouts/tape-before-monorepo/apps/daemon/src/mcp/main.ts`],
      },
    },
    "claude-desktop": {
      manual: {
        kind: "json",
        file: `${LONG_HOME}/Library/Application Support/Claude/claude_desktop_config.json`,
        text: JSON.stringify(
          { mcpServers: { tape: { command: `${LONG_HOME}/.nvm/versions/node/v22.18.0/bin/node`, args: [LONG_ENTRY] } } },
          null,
          2,
        ),
      },
    },
    cursor: { connection: "connected" },
  });
  a.server = { command: `${LONG_HOME}/.nvm/versions/node/v22.18.0/bin/node`, args: [LONG_ENTRY] };
  return a;
})();

// Half a download that stopped, the optional model failed, the extension folder deep in a worktree, a tool missing.
const worstSetup: SetupReport = {
  models: [
    {
      id: "whisper",
      label: "Transcription",
      file: "ggml-large-v3-turbo.bin",
      required: true,
      status: "downloading",
      path: `${LONG_HOME}/.tape/models/ggml-large-v3-turbo.bin`,
      bytes: 812_277_637,
      total: 1_624_555_275,
    },
    {
      id: "vad",
      label: "Voice detection",
      file: "ggml-silero-v5.1.2.bin",
      required: false,
      status: "failed",
      path: `${LONG_HOME}/.tape/models/ggml-silero-v5.1.2.bin`,
      bytes: 0,
      error: "getaddrinfo ENOTFOUND huggingface.co (the Mac is offline or a firewall blocks the download)",
    },
  ],
  downloading: true,
  extension: {
    connected: [],
    folder: `${LONG_HOME}/Developer/worktrees/tape/t3-276d6abb-8310f926cf9ba9ce/apps/extension/dist`,
    storeUrl: null,
  },
  tools: [
    { name: "ffmpeg", path: `${LONG_HOME}/.nix-profile/bin/ffmpeg` },
    { name: "whisper-cli", path: null },
  ],
  daemon: { url: "http://127.0.0.1:47823", home: `${LONG_HOME}/.tape`, checkout: worstHealth.checkout },
};

// An upgraded library: a week's retention that will clear 1,284 recordings.
const worstSettings: TapeSettings = {
  retentionDays: 7,
  retentionStartsAt: new Date(NOW + 7 * 24 * HOUR).toISOString(),
  notice: { at: new Date(NOW + 7 * 24 * HOUR).toISOString(), count: 1284 },
};

const worstEv = worstEvents();
/** What a screenshot keeps of the browser: console messages and failed requests before the picture, renumbered. */
const worstContext = worstEv
  .filter((e) => e.ms < 9_000 && (e.kind === "console" || (e.kind === "network" && (!!e.error || (e.status ?? 0) >= 400))))
  .map((e, index) => ({ ...e, index }));
const worst: Fixture = {
  health: worstHealth,
  recordings: worstRecordings,
  events: Object.fromEntries(
    worstRecordings.map((r) => [
      r.id,
      r.status === "recording" || r.status === "failed" ? [] : r.kind === "screenshot" ? (r.screenshot?.page ? worstContext : []) : worstEv,
    ]),
  ),
  transcript: Object.fromEntries(worstRecordings.map((r) => [r.id, r.transcript?.status === "done" ? worstTranscript : []])),
  agents: worstAgents,
  setup: worstSetup,
  settings: worstSettings,
};

// --- empty, one, huge -----------------------------------------------------------------------------------------

const empty: Fixture = {
  health: { ok: true, recording: null, extensions: [] },
  recordings: [],
  events: {},
  transcript: {},
  agents: agents(),
};

const oneRec = rec(
  "o1single",
  { title: "Checkout fails on save", createdAt: ago(25 * MIN), durationMs: 1_000 },
  { w: 1440, h: 900, shade: "#2b3440" },
);
const one: Fixture = {
  health: demoHealth,
  recordings: [oneRec],
  events: { o1single: [demoEvents[4]!] },
  transcript: { o1single: [demoTranscript[0]!] },
  agents: agents(),
  // Pluralization: "1 recording will be moved".
  settings: { retentionDays: 30, notice: { at: new Date(NOW + 30 * 24 * HOUR).toISOString(), count: 1 } },
};

// The oldest is a screenshot, so a search filtered by kind has to look past the first page of matches.
const hugeRecordings = Array.from({ length: 1000 }, (_, i) =>
  i === 999
    ? shot(
        `h${i.toString(36)}huge`,
        { title: `Recording ${i + 1}`, createdAt: ago(i * 3 * HOUR) },
        { width: 1440, height: 900, mode: "area", revision: 1 },
      )
    : rec(
        `h${i.toString(36)}huge`,
        { title: `Recording ${i + 1}`, createdAt: ago(i * 3 * HOUR), durationMs: 20_000 + ((i * 7919) % 600_000) },
        i < 60 ? { w: 1440, h: 900, shade: "#2b3440" } : null,
      ),
);
const hugeEvents = Array.from({ length: 5000 }, (_, i) =>
  event(
    i,
    i * 700,
    i % 5
      ? {
          kind: "network",
          requestId: `${i}`,
          method: "GET",
          url: `https://shop.example.com/api/items/${i}`,
          resourceType: "fetch",
          status: 200,
          durationMs: 40,
        }
      : { kind: "console", level: "log", message: `tick ${i}` },
  ),
);
const huge: Fixture = {
  health: demoHealth,
  recordings: hugeRecordings,
  events: Object.fromEntries(hugeRecordings.slice(0, 5).map((r) => [r.id, hugeEvents])),
  transcript: {},
  agents: agents(),
};

// --- server: a connected Tape Server, an item in each upload state ---------------------------------------------

const SERVER_URL = "http://nas.local:47830";
const serverRecordings: Recording[] = [
  rec("s1onserver", {
    title: "Checkout fails on save",
    createdAt: ago(10 * MIN),
    durationMs: 42_000,
    upload: { state: "done", readable: true, ref: "tape://r/s1onserver" },
  }),
  rec("s2uploading", {
    title: "Coupon returns 422",
    createdAt: ago(20 * MIN),
    durationMs: 95_000,
    upload: { state: "uploading", readable: true, ref: "tape://r/s2uploading", video: { sent: 38_000_000, total: 100_000_000 } },
  }),
  rec("s3offline", {
    title: "Login redirect loop",
    createdAt: ago(30 * MIN),
    durationMs: 12_000,
    upload: { state: "queued", offline: true, readable: false, ref: "tape://r/s3offline" },
  }),
  rec("s4failed", {
    title: "Search is slow",
    createdAt: ago(40 * MIN),
    durationMs: 61_000,
    upload: { state: "failed", readable: false, ref: "tape://r/s4failed", error: "The server answered 507: the disk is full" },
  }),
  rec("s5local", { title: "Only on this Mac", createdAt: ago(50 * MIN), durationMs: 30_000 }),
  // Made in Auto and still processing: it goes by itself once it is ready, and is named by id already.
  rec("s6waiting", {
    title: "Just stopped",
    createdAt: ago(1 * MIN),
    durationMs: 18_000,
    status: "processing",
    upload: { state: "queued", waiting: true, readable: false, ref: "tape://r/s6waiting" },
  }),
];
const server: Fixture = {
  health: demoHealth,
  recordings: serverRecordings,
  events: Object.fromEntries(serverRecordings.map((r) => [r.id, demoEvents])),
  transcript: Object.fromEntries(serverRecordings.map((r) => [r.id, demoTranscript])),
  agents: agents(),
  server: {
    connected: true,
    url: SERVER_URL,
    mode: "manual",
    info: {
      name: "tape-server",
      version: "0.1.0",
      freeBytes: 812_000_000_000,
      recordings: 2,
      retentionDays: 14,
      token: { name: "Owner", kind: "owner" },
    },
  },
  tokens: [
    { id: "a1b2c3d4e5f6", name: "Owner", kind: "owner", createdAt: ago(48 * HOUR) },
    { id: "0f1e2d3c4b5a", name: "Linux box", kind: "read", createdAt: ago(24 * HOUR), lastUsedAt: ago(5 * MIN) },
  ],
};

export const fixtures: Record<Dataset, Fixture> = { demo, worst, empty, one, huge, server };
export const setupOf = (f: Fixture): SetupReport => f.setup ?? demoSetup;
