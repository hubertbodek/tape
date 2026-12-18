// The React component behind a click: a real React 19 app in a development and a production build, and React 18's
// fiber shape, clicked through the real extension. Checks what reaches the daemon and what an agent reads over MCP.
import { copyFile, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ClickEvent, IndexedEvent } from "../../src/core/types.ts";
import { createServer as createMcp } from "../../src/mcp/server.ts";
import { silentVideo } from "../helpers.ts";
import { armed, startSession, stored, type Session } from "./setup.ts";

const APP_DIR = join(import.meta.dirname, "react-app");
const APP_SRC = join(APP_DIR, "app.jsx");

async function bundle(mode: "development" | "production", map: "inline" | "linked" = "inline"): Promise<string[]> {
  const out = await build({
    entryPoints: [APP_SRC],
    // Written next to the source so the map names it "../app.jsx", as a dev server's map names a project file.
    outfile: join(APP_DIR, mode === "development" ? "dev" : "prod", "app.js"),
    write: false,
    bundle: true,
    format: "iife",
    jsx: "automatic",
    jsxDev: mode === "development",
    minify: mode === "production",
    sourcemap: mode === "development" ? map : false,
    define: { "process.env.NODE_ENV": JSON.stringify(mode) },
    logLevel: "silent",
  });
  // [script, map] for a linked map.
  const byExt = (ext: string) => out.outputFiles.find((f) => f.path.endsWith(ext))?.text ?? "";
  return [byExt(".js"), byExt(".js.map")];
}

const html = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

const clickOn = (path: string) => (e: { kind: string; pageUrl?: string }) =>
  e.kind === "click" && !!e.pageUrl && new URL(e.pageUrl).pathname === path;

// React 18 keeps where each element's JSX was written on its fiber (_debugSource). A fiber here is what React 18 puts
// on a DOM node: a library's forwardRef rendered the <button> (no source), inside the app's own components. Props and
// state sit on the fibers too; the extension must never read them.
const LEGACY = html(`<div id="root"><button id="legacy">Pay now</button></div>
<script>
  const src = (lineNumber) => ({ fileName: "/Users/dev/shop/src/Checkout.jsx", lineNumber, columnNumber: 7 });
  const app = { tag: 0, type: function CheckoutPage() {}, _debugSource: src(4), return: null, memoizedProps: { token: "legacy-s3cret" } };
  const named = Object.assign(function () {}, { displayName: "PaymentForm" });
  const form = { tag: 0, type: named, _debugSource: src(12), return: app, memoizedState: { card: "4242424242424242" } };
  const button = { tag: 14, type: { type: function PayButton() {} }, _debugSource: src(30), return: form };
  const slot = { tag: 11, type: { render: function Slot() {} }, _debugSource: null, return: button };
  const host = { tag: 5, type: "button", _debugSource: null, return: slot, memoizedProps: { "data-secret": "legacy-s3cret" } };
  document.getElementById("legacy").__reactFiber$x1y2z3 = host;
</script>`);

// The Next.js App Router in development, as React 19 leaves it on the fibers above a client component (shapes taken
// from Next.js 16 with Turbopack): server components have no fiber and are listed in _debugInfo on what they returned;
// Next.js's own components were written in chunks named after node_modules, or in eval'd code (<anonymous>).
const NEXT_RSC = html(`<html-root id="root"><button id="rsc">Save card</button></html-root>
<script>
  const at = (...frames) => ({ stack: ["Error: react-stack-top-frame", ...frames.map((f) => "    at " + f)].join("\\n") });
  const chunk = (name, line) => "(" + location.origin + "/_next/static/chunks/" + name + ":" + line + ":7)";
  const server = (file, line) => "(about://React/Server/file:///Users/dev/shop/" + file + ":" + line + ":5)";
  const info = (name, file) => ({ name, env: "Server", key: null, stack: [["", "about://React/Server/file:///Users/dev/shop/" + file, 3, 5]], props: { token: "rsc-s3cret" } });
  const fiber = (tag, type, debug, parent, extra) => Object.assign({ tag, type, _debugStack: debug, _debugInfo: null, return: parent }, extra);
  const html = fiber(5, "html", null, null, {
    _debugInfo: [{ time: 1 }, info("ViewportBoundary", "node_modules/next/dist/lib/metadata/metadata.js"), info("RootLayout", "app/layout.tsx")],
  });
  const redirect = fiber(0, function RedirectBoundary() {}, at("exports.jsxDEV " + chunk("1daa_next_dist_compiled_react_0mp0._.js", 1), "OuterLayoutRouter " + chunk("1q96_next_dist_client_components_11z0._.js", 774)), html);
  const inner = fiber(0, function InnerLayoutRouter() {}, at("exports.jsxDEV " + chunk("x._.js", 1), "OuterLayoutRouter " + chunk("node_modules_next_dist_11z0esw1whiw4._.js", 561)), redirect);
  const segment = fiber(0, function SegmentViewNode() {}, at("exports.jsxDEV " + chunk("x._.js", 1), "Function.all (<anonymous>:1:21)"), inner);
  const main = fiber(5, "main", at("exports.jsxDEV " + chunk("x._.js", 1), "Home " + server("app/page.tsx", 5)), segment, { _debugInfo: [{ time: 2 }, info("Home", "app/page.tsx")] });
  const section = fiber(5, "section", at("exports.jsxDEV " + chunk("x._.js", 1), "Panel " + server("app/components/Panel.tsx", 5)), main, { _debugInfo: [info("Panel", "app/page.tsx")] });
  const saveButton = fiber(0, function SaveButton() {}, at("fakeJSXCallSite " + chunk("node_modules_next_dist_compiled_react-server-dom-turbopack_164k._.js", 2110), "Panel " + server("app/components/Panel.tsx", 7)), section, { memoizedProps: { token: "rsc-s3cret" } });
  const button = fiber(5, "button", at("exports.jsxDEV " + chunk("x._.js", 1), "SaveButton " + chunk("_1ufo4wo2l6g_w._.js", 19)), saveButton);
  document.getElementById("rsc").__reactFiber$n3xt = button;
</script>`);

let session: Session;
let site: { server: Server; url: string };
// /held/app.js.map: the request is answered only when the test calls releaseMap, so a click's source lookup stays open.
let mapRequested: Promise<void>;
let releaseMap: () => void = () => {};

beforeAll(async () => {
  const [[dev], [prod], [held, heldMap]] = await Promise.all([
    bundle("development"),
    bundle("production"),
    bundle("development", "linked"),
  ]);
  let mapArrived: () => void;
  mapRequested = new Promise((r) => (mapArrived = r));
  const server = createServer((req, res) => {
    if (req.url === "/held/app.js.map") {
      mapArrived();
      releaseMap = () => res.writeHead(200, { "content-type": "application/json" }).end(heldMap);
      return;
    }
    const js = req.url === "/dev/app.js" ? dev : req.url === "/prod/app.js" ? prod : req.url === "/held/app.js" ? held : null;
    if (js) {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(js);
    }
    const page =
      req.url === "/dev/" || req.url === "/prod/" || req.url === "/held/"
        ? html(`<div id="root"></div><script src="${req.url}app.js"></script>`)
        : req.url === "/legacy/"
          ? LEGACY
          : req.url === "/next-rsc/"
            ? NEXT_RSC
            : html(`<button id="plain">Plain</button>`);
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  site = {
    server,
    url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`,
  };
  session = await startSession();
}, 60_000);

afterAll(async () => {
  releaseMap();
  await session?.close();
  site?.server.close();
});

it("records the React component stack and source file of a click, once, and never props or state", async () => {
  const { daemon, context, worker } = session;
  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, {
      method: "POST",
      body: JSON.stringify({ captureScope: "allTabs" }),
    })
  ).json()) as { id: string; videoPath: string; startedAtMs: number };

  const page = await context.newPage();
  await page.goto(`${site.url}/dev/`);
  await armed(worker, page, created.id);
  await page.getByRole("button", { name: "Save card" }).click();
  await page.getByRole("button", { name: "Saved" }).waitFor();
  await page.goto(`${site.url}/prod/`);
  await armed(worker, page, created.id);
  await page.getByRole("button", { name: "Save card" }).click();
  await page.getByRole("button", { name: "Saved" }).waitFor();
  await page.goto(`${site.url}/legacy/`);
  await armed(worker, page, created.id);
  await page.click("#legacy");
  await page.goto(`${site.url}/plain/`);
  await armed(worker, page, created.id);
  await page.click("#plain");
  // The dev click is stored once its source lookup has finished.
  await stored(daemon, created.id, clickOn("/dev/"), clickOn("/prod/"), clickOn("/legacy/"), clickOn("/plain/"));

  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  const events = await daemon.store.readEvents(created.id);
  const clicks = events.filter((e): e is IndexedEvent & ClickEvent => e.kind === "click");
  // One event per click: the component rides on the relay's click, it is not a second event.
  expect(clicks.map((c) => new URL(c.pageUrl!).pathname)).toEqual(["/dev/", "/prod/", "/legacy/", "/plain/"]);
  const [dev, prod, legacy, plain] = clicks;

  // React 19 development build: _debugStack positions are in the bundle; the source map gives the line in app.jsx.
  const lines = (await readFile(APP_SRC, "utf8")).split("\n");
  const buttonLine = lines.findIndex((l) => l.includes('<button data-testid="save"')) + 1;
  expect(dev).toMatchObject({
    selector: 'button[data-testid="save"]',
    text: "Save card",
    component: {
      name: "SaveButton",
      stack: ["App", "BillingCard", "SaveButton"],
      source: {
        file: "app.jsx",
        line: buttonLine,
        column: lines[buttonLine - 1]!.indexOf("<button") + 1,
      },
    },
  });

  // Production build: names are mangled to a letter or two and there is no source; the click keeps its selector only.
  expect(prod).toMatchObject({
    selector: 'button[data-testid="save"]',
    text: "Save card",
  });
  expect(prod!.component).toBeUndefined();

  // React 18: the library's Slot and the host <button> carry no source; the nearest JSX in the app is <PayButton>.
  expect(legacy).toMatchObject({
    selector: "button#legacy",
    component: {
      name: "PayButton",
      stack: ["CheckoutPage", "PaymentForm", "PayButton"],
      source: { file: "/Users/dev/shop/src/Checkout.jsx", line: 30, column: 7 },
    },
  });

  // No React on the page: a plain click, as before.
  expect(plain).toMatchObject({ selector: "button#plain", text: "Plain" });
  expect(plain!.component).toBeUndefined();

  const raw = await readFile(join(daemon.store.root, created.id, "events.jsonl"), "utf8");
  expect(raw).not.toMatch(/s3cret|4242424242424242|memoizedProps|memoizedState/);

  // What an agent reads: the timeline and the event details name the components and the file.
  const mcp = createMcp(daemon.store);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "e2e", version: "1" });
  await Promise.all([mcp.connect(a), client.connect(b)]);
  const text = async (name: string, args: Record<string, unknown>) =>
    (
      (await client.callTool({
        name,
        arguments: { recording: created.id, ...args },
      })) as { content: Array<{ text: string }> }
    ).content
      .map((c) => c.text)
      .join("\n");
  const overview = await text("get_recording", {});
  expect(overview).toContain(`<App > BillingCard > SaveButton> app.jsx:${buttonLine}:`);
  expect(overview).toContain("<CheckoutPage > PaymentForm > PayButton> /Users/dev/shop/src/Checkout.jsx:30:7");
  const user = await text("get_events", { types: ["user"] });
  expect(user).toContain(`<App > BillingCard > SaveButton> app.jsx:${buttonLine}:`);
  expect(user).toContain("<CheckoutPage > PaymentForm > PayButton> /Users/dev/shop/src/Checkout.jsx:30:7");
  expect(user).not.toMatch(/^\s*(component|source):/m);
  await client.close();
  await page.close();
}, 60_000);

it("stores a click whose source lookup is still running when the recording stops", async () => {
  const { daemon, context, worker } = session;
  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, {
      method: "POST",
      body: JSON.stringify({ captureScope: "allTabs" }),
    })
  ).json()) as { id: string; videoPath: string; startedAtMs: number };

  const page = await context.newPage();
  await page.goto(`${site.url}/held/`);
  await armed(worker, page, created.id);
  await page.getByRole("button", { name: "Save card" }).click();
  // The worker asked for the map, so the click is in the worker and waiting for a lookup that will not finish.
  await mapRequested;

  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  const raw = await readFile(join(daemon.store.root, created.id, "events.jsonl"), "utf8");
  const clicks = raw
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ClickEvent & { kind: string })
    .filter((e) => e.kind === "click");
  // Stored at stop with its components and the browser's position in the served script (the map never arrived).
  expect(clicks).toHaveLength(1);
  expect(clicks[0]).toMatchObject({
    selector: 'button[data-testid="save"]',
    component: {
      name: "SaveButton",
      stack: ["App", "BillingCard", "SaveButton"],
      source: { file: "held/app.js" },
    },
  });
  await page.close();
}, 60_000);

it("names the server components above a client component and skips Next.js's own", async () => {
  const { daemon, context, worker } = session;
  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, {
      method: "POST",
      body: JSON.stringify({ captureScope: "allTabs" }),
    })
  ).json()) as { id: string; videoPath: string; startedAtMs: number };
  const page = await context.newPage();
  await page.goto(`${site.url}/next-rsc/`);
  await armed(worker, page, created.id);
  await page.click("#rsc");
  // Stored when the worker's lookup of the unserved chunk fails, or at the latest after its 1.5 s cap.
  await stored(daemon, created.id, clickOn("/next-rsc/"));
  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  const clicks = (await daemon.store.readEvents(created.id)).filter((e): e is IndexedEvent & ClickEvent => e.kind === "click");
  expect(clicks).toHaveLength(1);
  // The script is not served here, so the source stays at the browser's position in the app's chunk.
  expect(clicks[0]).toMatchObject({
    selector: "button#rsc",
    component: {
      name: "SaveButton",
      stack: ["RootLayout", "Home", "Panel", "SaveButton"],
      source: { file: "_next/static/chunks/_1ufo4wo2l6g_w._.js", line: 19 },
    },
  });
  const raw = await readFile(join(daemon.store.root, created.id, "events.jsonl"), "utf8");
  expect(raw).not.toMatch(/rsc-s3cret/);
  await page.close();
}, 60_000);
