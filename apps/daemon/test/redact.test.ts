import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractFrame, overviewGrid, overviewTimes } from "../src/core/media.ts";
import { processRecording } from "../src/core/process.ts";
import { addFound, addFromOcr, applyPatch, iou, masksAt, masksFor } from "../src/core/redact.ts";
import { detectSecrets, findSecrets, lineBox, randomLooking, scrubText } from "../src/core/secrets.ts";
import { RecordingStore } from "../src/core/store.ts";
import type { OcrFrame, Redactions } from "../src/core/types.ts";
import { defaultLauncher } from "../src/daemon/launcher.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { createServer } from "../src/mcp/server.ts";
import { fakeOcrHelper, grayPixels, screenVideo, tempHome } from "./helpers.ts";

const onMac = process.platform === "darwin";
// Built from parts so the repository never holds a string a secret scanner takes for a live key.
const k = (...parts: string[]) => parts.join("");
const STRIPE = k("sk_", "live_", "51HqLyjWDarjtT1zdp7dcXyZ0aB");
const OPENAI = k("sk-", "proj-", "Q2xvdWRlUm9ja3MtdGVzdC1rZXktMDAx");
const GITHUB = k("ghp_", "R8kZp2LmQ7vXw4Ty9Bn3Cd6Fg1Hj5Ks0Ab");
const AWS_ID = k("AKIA", "IOSFODNN7EXAMPLE");
const JWT = k("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U");
const RANDOM = k("Zr8Kq2", "Lw9XpT4vN7bQ1mY6dH3sF0aJ");

const kinds = (line: string) => findSecrets([line]).map((s) => [s.kind, line.slice(s.start, s.end)]);

describe("secret detection", () => {
  it("finds provider keys, JWTs, .env values, URL passwords, bearer tokens, cards and random tokens", () => {
    expect(kinds(`STRIPE_SECRET_KEY=${STRIPE}`)).toEqual([["api-key", STRIPE]]);
    expect(kinds(`$ export OPENAI_API_KEY=${OPENAI}`)).toEqual([["api-key", OPENAI]]);
    expect(kinds(`token: ${GITHUB}`)).toEqual([["api-key", GITHUB]]);
    expect(kinds(`aws_access_key_id = ${AWS_ID}`)).toEqual([["api-key", AWS_ID]]);
    expect(kinds(`Authorization: Bearer ${JWT}`)).toEqual([["jwt", JWT]]);
    expect(kinds("DB_PASSWORD=hunter2hunter")).toEqual([["env-secret", "hunter2hunter"]]);
    expect(kinds('  "client_secret": "abc123def456ghi"')).toEqual([["env-secret", "abc123def456ghi"]]);
    expect(kinds("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLE")).toEqual([
      ["env-secret", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLE"],
    ]);
    expect(kinds("postgres://app:s3cr3tpw@db.internal:5432/app")).toEqual([["password", "s3cr3tpw"]]);
    expect(kinds("curl -H 'Authorization: Bearer abcdefghijklmnop1234'")).toEqual([["token", "abcdefghijklmnop1234"]]);
    expect(kinds("Card 4242 4242 4242 4242 exp 12/30")).toEqual([["card", "4242 4242 4242 4242"]]);
    expect(kinds(`session ${RANDOM} expired`)).toEqual([["token", RANDOM]]);
  });

  it("masks a private key from BEGIN to END, skipping text read beside it", () => {
    const lines = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn",
      "src/index.ts",
      "/9n7Q2kLmZ+8xYw3Rt5vB1cD4",
      "-----END RSA PRIVATE KEY-----",
      "npm run dev",
    ];
    expect(findSecrets(lines).map((s) => s.line)).toEqual([0, 1, 3, 4]);
  });

  it("leaves what agents need to read: SHAs, UUIDs, hashes, ids, identifiers, paths, code and placeholders", () => {
    const clean = [
      "commit 9fceb02d0ae598e95dc970b74767f19372d61af8",
      "HEAD is now at 2220caf chore(#87): regenerate notices",
      "request 3f2504e0-4f89-41d3-9a0c-0305e82c3301 failed",
      "integrity sha512-Wq5LDmFjf+MYm2nN0FD0aWwHk8BU0GMhYQGyR7LjAH9zp1Y3D6lLkFVtzPzQPj6hOsr3/T3D2GxYgE0zM0Y5Yw==",
      "const useDaemonStreamInvalidation = getExportSymbolOfValueSymbolIfExported(node);",
      "MAX_KEYFRAMES_PER_RECORDING_2 = 240",
      "class='bg-blue-500 hover:bg-blue-600 css-1a2b3c4 _app-0a1b2c3d4e5f6a7b'",
      "/Users/hubert/Developer/worktrees/tape/t3-276d6abb-8310f926cf9ba9ce/apps/daemon",
      "https://api.example.com/v2/storefronts/pl-PL/checkout/sessions/9f8e7d6c",
      "const apiKey = process.env.OPENAI_API_KEY;",
      "const token = await getToken(req);",
      "token = res.data.token",
      "API_KEY=<your-key-here>",
      "SECRET_KEY=${SECRET_KEY}",
      "TOKEN_TTL=3600",
      "Customer cus_NffrFeUfNV2Hib paid pi_3MtwBwLkdIwHu7ix28a3tqPa",
      "started at 1765190400000 on port 5432",
      'placeholder: "Enter your API key"',
      "Error: connect ECONNREFUSED 127.0.0.1:5432",
      "LOG_PASSTHROUGH=enabled",
      "SECRETARY_EMAIL_ALIAS=office-desk",
      "GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      "TOKEN: Expired",
      "PASSWORD: Forgot your password?",
      "password: string;",
      "  token: z.string().min(8),",
      "TOKEN: Expired!",
      'LOG_PASSTHROUGH="enabled"',
      '"API_KEYBOARD_LAYOUT": "international"',
    ];
    for (const line of clean) expect(findSecrets([line]), line).toEqual([]);
    expect(randomLooking("9fceb02d0ae598e95dc970b74767f19372d61af8")).toBe(false);
    expect(randomLooking(RANDOM)).toBe(true);
  });

  it("finds passwords of digits, and quoted passwords whatever their characters", () => {
    expect(kinds("DATABASE_PASSWORD=7583952841")).toEqual([["env-secret", "7583952841"]]);
    expect(kinds('DATABASE_PASSWORD="my(passphrase)2026"')).toEqual([["env-secret", '"my(passphrase)2026"']]);
    expect(kinds("DB_PASSWORD=1234")).toEqual([]);
    expect(kinds("  DB_PASSWORD: s3cr3tPw")).toEqual([["env-secret", "s3cr3tPw"]]);
    expect(kinds("- password: hunter2xyz")).toEqual([["env-secret", "hunter2xyz"]]);
    expect(kinds('{"password": "abc1234"}')).toEqual([["env-secret", "abc1234"]]);
    expect(kinds("db_password: hunter22x # prod")).toEqual([["env-secret", "hunter22x"]]);
    expect(kinds("PIN: 482913")).toEqual([["env-secret", "482913"]]);
    // A YAML key before an assignment: the assignment is what holds the secret.
    expect(kinds("env: PASSWORD=hunter22x")).toEqual([["env-secret", "hunter22x"]]);
    expect(kinds("run: export DB_PASSWORD=hunter22x")).toEqual([["env-secret", "hunter22x"]]);
    expect(kinds("note: TOKEN=abc123def")).toEqual([["env-secret", "abc123def"]]);
    expect(kinds("PGHOST=db PGPASSWORD=hunter22")).toEqual([["env-secret", "hunter22"]]);
    expect(scrubText("password: hunter22 # was hunter22")).toBe("password: [redacted: Secret value] # was [redacted: Secret value]");
    expect(kinds("run: DEBUG=1 DB_PASSWORD=sample42")).toEqual([["env-secret", "sample42"]]);
    expect(kinds('{"pin": "482913"}')).toEqual([["env-secret", "482913"]]);
    expect(kinds('{"apiKeys": "hunter22x"}')).toEqual([["env-secret", "hunter22x"]]);
    const scrubbed = (line: string, ...secrets: string[]) => {
      const out = scrubText(line);
      for (const s of secrets) expect(out, line).not.toContain(s);
    };
    scrubbed(`APP_PASSWORD=localPass42 API_KEY=${OPENAI}`, "localPass42", OPENAI);
    scrubbed("password: localPass42 # DEBUG=1 PASSWORD=oldPass42", "localPass42", "oldPass42");
    scrubbed('password: "localPass42" # was localPass42', "localPass42");
    scrubbed("password: hunter22 password: hunter22", "hunter22");
    scrubbed("APP_PASSWORD=red maple river", "red maple river");
    scrubbed("APP_PASSWORD=localPass42 DB_PASSWORD=oldPass42", "localPass42", "oldPass42");
    scrubbed("APP_PASSWORD=localPass42 node -e 'console.log(123)'", "localPass42");
    scrubbed("APP_PASSWORD='red (maple) river' npm run dev", "red (maple) river");
    expect(kinds('{"secretKey": "hunter22x"}')).toEqual([["env-secret", "hunter22x"]]);
    expect(kinds('  dbPassword: "hunter22x",')).toEqual([["env-secret", "hunter22x"]]);
  });

  it("reads lines between a private key's BEGIN and END that are not its body with the other rules", () => {
    const lines = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "DB_PASSWORD=sample42", "-----END PRIVATE KEY-----"];
    expect(findSecrets(lines).map((s) => [s.line, s.kind])).toEqual([
      [0, "private-key"],
      [1, "private-key"],
      [2, "env-secret"],
      [3, "private-key"],
    ]);
  });

  it("scrubs secrets from screen text, line by line", () => {
    expect(scrubText(`Listening on :3000\nSTRIPE_SECRET_KEY=${STRIPE}\nok`)).toBe(
      "Listening on :3000\nSTRIPE_SECRET_KEY=[redacted: API key]\nok",
    );
    expect(scrubText("nothing here")).toBe("nothing here");
  });

  it("masks the whole line a secret is on, a little taller: where it sits in a proportional font is a guess", () => {
    const text = `Secret key  ${STRIPE}  rotated 2026-12-01`;
    const [found] = detectSecrets([{ text, box: { x: 0.1, y: 0.5, w: 0.6, h: 0.02 } }]);
    expect(found?.kind).toBe("api-key");
    expect(found!.box.x).toBeLessThanOrEqual(0.1);
    expect(found!.box.x + found!.box.w).toBeGreaterThanOrEqual(0.7);
    expect(found!.box.y).toBeLessThan(0.5);
    expect(found!.box.y + found!.box.h).toBeGreaterThan(0.52);
    expect(lineBox({ text, box: { x: 0.999, y: 0, w: 0.001, h: 0.02 } }).x + 0.0001, "inside the frame").toBeLessThanOrEqual(1);
  });
});

describe("redaction regions", () => {
  const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.05 };
  const frames: OcrFrame[] = [
    { ms: 0, text: "hello", blocks: [{ text: "hello", box }] },
    { ms: 3000, text: `KEY=${STRIPE}`, blocks: [{ text: `STRIPE_SECRET_KEY=${STRIPE}`, box }] },
    { ms: 7000, text: "bye", blocks: [{ text: "bye", box }] },
  ];

  it("keeps a keyframe's secrets masked until the next keyframe, leaving get_frames to read the exact frames", () => {
    const r: Redactions = { regions: [], scanned: [] };
    addFromOcr(r, frames, 9000);
    expect(r.scanned, "processing samples its own frames, not the ones get_frames sends").toEqual([]);
    expect(r.regions).toMatchObject([{ kind: "api-key", fromMs: 3000, toMs: 6999, enabled: true, source: "auto" }]);
    expect(masksAt(r.regions, 2999)).toEqual([]);
    expect(masksAt(r.regions, 5000)).toHaveLength(1);
    expect(masksAt(r.regions, 7000)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(STRIPE.slice(8));
  });

  it("does not add a secret again where a region masks it whole, or where the user turned it off", () => {
    const r: Redactions = { regions: [], scanned: [] };
    addFromOcr(r, frames, 9000);
    const spot = r.regions[0]!.box;
    const inside = { x: spot.x + 0.01, y: spot.y, w: spot.w / 2, h: spot.h };
    expect(addFound(r, [{ kind: "api-key", box: inside }], 4000, 4000)).toBe(0);
    // Moved a little: most of it is masked, but its end would show.
    const moved = { ...spot, x: spot.x + spot.w * 0.2 };
    expect(iou(spot, moved)).toBeGreaterThan(0.5);
    expect(addFound(r, [{ kind: "api-key", box: moved }], 4000, 4000), "moved: masked whole").toBe(1);
    r.regions.pop();
    r.regions[0]!.enabled = false;
    expect(addFound(r, [{ kind: "api-key", box: spot }], 4500, 4500), "turned off stays off").toBe(0);
    expect(addFound(r, [{ kind: "api-key", box: { x: 0.6, y: 0.6, w: 0.2, h: 0.05 } }], 4500, 4500), "moved: a new region").toBe(1);
    expect(addFound(r, [{ kind: "api-key", box: spot }], 8000, 8000), "after the window: a new region").toBe(1);
    expect(iou(spot, spot)).toBe(1);
  });

  it("applies the viewer's changes: toggles, drawn boxes for the whole recording, removing only drawn ones", () => {
    const r: Redactions = { regions: [], scanned: [] };
    addFromOcr(r, frames, 9000);
    const auto = r.regions[0]!.id;
    applyPatch(r, { enabled: { [auto]: false }, add: [{ box: { x: 0.5, y: 0.5, w: 0.25, h: 0.25 } }] }, 9000);
    expect(r.regions).toMatchObject([
      { id: auto, enabled: false },
      { kind: "manual", source: "manual", fromMs: 0, toMs: 9000, enabled: true },
    ]);
    const drawn = r.regions[1]!.id;
    applyPatch(r, { remove: [auto, drawn] }, 9000);
    expect(r.regions.map((g) => g.id)).toEqual([auto]);
    applyPatch(r, { add: [{ box: { x: 0.9, y: 0, w: 0.5, h: 0.1 } }] }, 9000);
    expect(r.regions.pop()!.box.w, "past the edge: cut at the frame").toBeCloseTo(0.1);
    expect(() => applyPatch(r, { add: [{ box: { x: 1.5, y: 0, w: 0.1, h: 0.1 } }] }, 9000)).toThrow(/0\.\.1/);
    expect(() => applyPatch(r, { add: [{ box: { x: 0, y: 0, w: 0, h: 0.1 } }] }, 9000)).toThrow(/positive/);
    expect(() => applyPatch(r, { add: [{ box: { x: 1, y: 0, w: 0.00005, h: 0.1 } }] }, 9000), "nothing left inside").toThrow(/positive/);
    expect(() => applyPatch(r, { add: [{ box: { x: 0, y: 0, w: 0.1, h: 0.1 }, fromMs: Infinity }] }, 9000)).toThrow(/ms/);
    expect(() => applyPatch(r, { remove: 1 } as never, 9000)).toThrow(/remove/);
    expect(() => applyPatch(r, { enabled: { [auto]: true }, add: [{ box: { x: 2, y: 0, w: 1, h: 1 } }] }, 9000)).toThrow();
    expect(r.regions[0]!.enabled, "a bad patch changes nothing").toBe(false);
  });

  it("a drawn box does not stand in for a secret found under it: removing the box leaves the secret masked", () => {
    const r: Redactions = { regions: [], scanned: [] };
    applyPatch(r, { add: [{ box: { x: 0, y: 0, w: 1, h: 1 } }] }, 9000);
    expect(addFound(r, [{ kind: "api-key", box }], 4000, 4000)).toBe(1);
    applyPatch(r, { remove: [r.regions[0]!.id] }, 9000);
    expect(masksAt(r.regions, 4000)).toMatchObject([{ kind: "api-key" }]);
    // A found region that ends sooner does not cover a longer find.
    expect(addFound(r, [{ kind: "api-key", box }], 4000, 8000)).toBe(1);
    // A card on the same line keeps its own region, so turning the key off leaves the card masked.
    expect(addFound(r, [{ kind: "card", box }], 4000, 4000)).toBe(1);
  });

  it("refuses a PATCH that mixes bad values in, before changing anything", () => {
    const r: Redactions = { regions: [], scanned: [] };
    addFromOcr(r, frames, 9000);
    const id = r.regions[0]!.id;
    const ok = { box: { x: 0, y: 0, w: 0.1, h: 0.1 } };
    expect(() => applyPatch(r, { enabled: { [id]: "no" as never }, add: [ok] }, 9000)).toThrow(/true or false/);
    expect(() => applyPatch(r, { add: [{ ...ok, fromMs: 5000, toMs: 1000 }] }, 9000)).toThrow(/before/);
    expect(() => applyPatch(r, { add: [{ ...ok, fromMs: 12.4, toMs: 12.3 }] }, 9000)).toThrow(/before/);
    expect(() => applyPatch(r, null as never, 9000)).toThrow(/object/);
    expect(r.regions).toHaveLength(1);
  });

  it("keeps every write when two processes update redactions.json at once", async () => {
    const home = await tempHome();
    const [a, b] = [new RecordingStore(home), new RecordingStore(home)];
    const { id } = await a.create({ startedAtMs: Date.now(), durationMs: 6000, status: "ready" });
    const add = (s: RecordingStore, x: number) =>
      s.updateRedactions(id, (r) => applyPatch(r, { add: [{ box: { x, y: 0, w: 0.01, h: 0.01 } }] }, 6000));
    await Promise.all(Array.from({ length: 20 }, (_, i) => add(i % 2 ? a : b, i / 25)));
    expect((await a.readRedactions(id)).regions).toHaveLength(20);
  });
});

describe("masking frames with ffmpeg", () => {
  // screenVideo is white, with two thin black bars near the top left.
  const mask = { x: 0.5, y: 0.5, w: 0.25, h: 0.25 };

  it("fills each box black on the full frame, before the crop and the scale", async () => {
    const plain = grayPixels(await extractFrame(screenVideo(), 1000, { size: "small", durationMs: 6000 }));
    expect(plain.at(0.6, 0.6)).toBeGreaterThan(220);
    const masked = grayPixels(await extractFrame(screenVideo(), 1000, { size: "small", durationMs: 6000, masks: [mask] }));
    expect(masked.at(0.6, 0.6)).toBeLessThan(30);
    expect(masked.at(0.9, 0.9)).toBeGreaterThan(220);
    expect(masked.at(0.45, 0.6)).toBeGreaterThan(220);
    // The region's top-left quarter is the mask.
    const crop = grayPixels(
      await extractFrame(screenVideo(), 1000, {
        size: "full",
        durationMs: 6000,
        masks: [mask],
        region: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
      }),
    );
    expect(crop.at(0.2, 0.2)).toBeLessThan(30);
    expect(crop.at(0.75, 0.75)).toBeGreaterThan(220);
  });

  it("masks each overview cell before the grid is tiled", async () => {
    const times = overviewTimes(6000);
    const grid = await overviewGrid(screenVideo(), 6000, { masks: (ms) => (ms === times[1] ? [{ x: 0, y: 0, w: 1, h: 1 }] : []) });
    expect(grid.times).toEqual(times);
    const px = grayPixels(grid.image);
    // 4 × 3 cells: the second cell (top row) is black, its neighbours are not.
    expect(px.at(0.375, 1 / 6)).toBeLessThan(30);
    expect(px.at(0.625, 1 / 6)).toBeGreaterThan(220);
    expect(px.at(0.375, 0.5)).toBeGreaterThan(220);
  });
});

describe("the viewer's redactions API", () => {
  it("lists regions, toggles them, adds and removes drawn boxes, and refuses bad boxes and other origins", async () => {
    const store = new RecordingStore(await tempHome());
    const daemon = await startDaemon({ store, port: 0, process: { transcribe: false }, flushMs: 50, log: () => {} });
    try {
      const meta = await store.create({ startedAtMs: Date.now(), durationMs: 6000, status: "ready" });
      await store.updateRedactions(meta.id, (r) => addFound(r, [{ kind: "api-key", box: { x: 0.1, y: 0.1, w: 0.2, h: 0.05 } }], 0, 6000));
      const url = `${daemon.url}/api/recordings/${meta.id}/redactions`;
      const patch = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(url, { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      const listed = (await (await fetch(url)).json()) as Redactions;
      expect(listed.regions).toHaveLength(1);
      expect(listed).not.toHaveProperty("scanned");
      const auto = listed.regions[0]!.id;

      const added = (await (
        await patch({ enabled: { [auto]: false }, add: [{ box: { x: 0.5, y: 0.5, w: 0.2, h: 0.2 } }] })
      ).json()) as Redactions;
      expect(added.regions).toMatchObject([
        { id: auto, enabled: false },
        { kind: "manual", fromMs: 0, toMs: 6000, enabled: true },
      ]);
      const removed = (await (await patch({ remove: [auto, added.regions[1]!.id] })).json()) as Redactions;
      expect(removed.regions.map((r) => r.id)).toEqual([auto]);

      expect((await patch({ add: [{ box: { x: 2, y: 0, w: 1, h: 1 } }] })).status).toBe(400);
      expect((await patch({ remove: 1 })).status).toBe(400);
      expect((await patch({ enabled: { [auto]: true } }, { origin: "https://evil.example" })).status).toBe(403);
      expect((await store.readRedactions(meta.id)).regions[0]!.enabled).toBe(false);
    } finally {
      await daemon.close();
    }
  });
});

type ToolResult = { content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean };

describe("get_frames masks secrets in every mode", () => {
  let store: RecordingStore;
  let client: Client;
  const start = Date.UTC(2026, 11, 8, 10, 0, 0);
  let id: string;

  beforeAll(async () => {
    store = new RecordingStore(await tempHome());
    const meta = await store.create({ startedAtMs: start });
    id = meta.id;
    await copyFile(screenVideo(), store.file(id, "video.mp4"));
    await processRecording(store, id, { transcribe: false, screen: { helper: null }, title: { appleHelper: null, ollamaUrl: null } });
    // A box the user drew in the viewer: no OCR needed, so this runs on Linux CI too.
    await store.updateRedactions(id, (r) => applyPatch(r, { add: [{ box: { x: 0.5, y: 0.5, w: 0.25, h: 0.25 } }] }, 6000));
    const server = createServer(store);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
  }, 120_000);
  afterAll(async () => client?.close());

  const call = (args: Record<string, unknown>) =>
    client.callTool({ name: "get_frames", arguments: { recording: "tape://1", ...args } }) as Promise<ToolResult>;
  const texts = (r: ToolResult) => r.content.filter((c) => c.type === "text").map((c) => c.text!);
  const pixels = (r: ToolResult, i = 0) => grayPixels(Buffer.from(r.content.filter((c) => c.type === "image")[i]!.data!, "base64"));

  it("'at', 'window', 'changes' and 'region' frames carry the mask, and say so", async () => {
    const saved = process.env.TAPE_OCR_HELPER;
    process.env.TAPE_OCR_HELPER = "";
    try {
      const at = await call({ mode: "at", at: [1000, 99_000], size: "small" });
      expect(texts(at)[0]).toBe("Frame at 0:01.000 (1000 ms), masked: Drawn box");
      expect(texts(at)[1], "past the end is the last frame, masked too").toContain("masked: Drawn box");
      expect(texts(at).at(-1)).toContain("Black boxes hide secrets");
      expect(texts(at).at(-1)).toContain("could not read these frames");
      expect(pixels(at).at(0.6, 0.6)).toBeLessThan(30);
      expect(pixels(at, 1).at(0.6, 0.6)).toBeLessThan(30);

      const win = await call({ mode: "window", fromMs: 0, toMs: 5000, count: 3, size: "small" });
      for (const i of [0, 1, 2]) expect(pixels(win, i).at(0.6, 0.6)).toBeLessThan(30);

      const changes = await call({ mode: "changes", size: "small" });
      expect(texts(changes)[0]).toContain("Black boxes hide secrets");
      expect(pixels(changes, 2).at(0.6, 0.6)).toBeLessThan(30);

      const region = await call({ mode: "at", at: [1000], size: "full", region: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 } });
      expect(pixels(region).at(0.2, 0.2)).toBeLessThan(30);
      expect(pixels(region).at(0.75, 0.75)).toBeGreaterThan(220);
    } finally {
      if (saved === undefined) delete process.env.TAPE_OCR_HELPER;
      else process.env.TAPE_OCR_HELPER = saved;
    }
  });

  it("the overview grid masks every cell, and lists them", async () => {
    const res = await call({});
    expect(texts(res)[0]).toMatch(/1=0:00 \(250 ms\) masked: Drawn box/);
    const px = pixels(res);
    for (const col of [0, 1, 2, 3]) expect(px.at((col + 0.6) / 4, (0.6 + 0) / 3)).toBeLessThan(30);
  });

  it("passes an empty OCR helper setting on to agents' MCP servers, so it stays off there", () => {
    const saved = process.env.TAPE_OCR_HELPER;
    process.env.TAPE_OCR_HELPER = "";
    try {
      expect(defaultLauncher().env).toHaveProperty("TAPE_OCR_HELPER", "");
    } finally {
      if (saved === undefined) delete process.env.TAPE_OCR_HELPER;
      else process.env.TAPE_OCR_HELPER = saved;
    }
  });

  it("a box turned off in the viewer is no longer masked", async () => {
    const [drawn] = (await store.readRedactions(id)).regions;
    await store.updateRedactions(id, (r) => applyPatch(r, { enabled: { [drawn!.id]: false } }, 6000));
    const res = await call({ mode: "at", at: [1000], size: "small" });
    expect(texts(res)[0]).toBe("Frame at 0:01.000 (1000 ms)");
    expect(pixels(res).at(0.6, 0.6)).toBeGreaterThan(220);
    await store.updateRedactions(id, (r) => applyPatch(r, { enabled: { [drawn!.id]: true } }, 6000));
  });

  it("leaves the screen text under a drawn box out of what agents read", async () => {
    const keyframes = (await store.readKeyframes(id)) ?? [0];
    const blocks = [
      { text: "Saved 3 invoices", box: { x: 0.05, y: 0.1, w: 0.3, h: 0.04 } },
      { text: "Codename ZEPHYR launch", box: { x: 0.55, y: 0.6, w: 0.3, h: 0.04 } },
      // A private key whose BEGIN line is under the box: its body is still a secret.
      { text: "-----BEGIN PRIVATE KEY-----", box: { x: 0.55, y: 0.66, w: 0.15, h: 0.04 } },
      { text: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", box: { x: 0.05, y: 0.8, w: 0.3, h: 0.04 } },
      { text: "-----END PRIVATE KEY-----", box: { x: 0.05, y: 0.85, w: 0.3, h: 0.04 } },
    ];
    await writeFile(
      store.file(id, "ocr.json"),
      JSON.stringify(keyframes.map((ms) => ({ ms, text: blocks.map((b) => b.text).join("\n"), blocks }))),
    );
    const read = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }).then((r) => texts(r as ToolResult).join("\n"));
    const recording = await read("get_recording", { recording: "tape://1/@0:01" });
    expect(recording).toContain("Saved 3 invoices");
    expect(recording).not.toContain("ZEPHYR");
    expect(recording).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect(await read("get_frames", { recording: "tape://1", mode: "changes", size: "small" })).not.toContain("ZEPHYR");
    expect(await read("list_recordings", { query: "ZEPHYR" })).toContain("No recordings match");
  });
});

describe.skipIf(!onMac)("secrets read on screen (fake OCR helper)", () => {
  let store: RecordingStore;
  let client: Client;
  let helper: string;
  let id: string;
  const secretLine = `STRIPE_SECRET_KEY=${STRIPE}`;
  const savedHelper = process.env.TAPE_OCR_HELPER;

  beforeAll(async () => {
    store = new RecordingStore(await tempHome());
    // Keyframes show the secret from 2 s (line 2); a frame read on demand shows another one further down.
    helper = await fakeOcrHelper({
      lines: ["$ cat .env", secretLine, "Connected"],
      other: ["$ cat .env", "Connected", `token: ${GITHUB}`],
    });
    const meta = await store.create({ startedAtMs: Date.UTC(2026, 11, 8, 11, 0, 0) });
    id = meta.id;
    await copyFile(screenVideo(), store.file(id, "video.mp4"));
    const done = await processRecording(store, id, {
      transcribe: false,
      screen: { helper },
      title: { appleHelper: null, ollamaUrl: null },
    });
    expect(done.status, done.error).toBe("ready");
    // The MCP server finds the helper the way an agent's would inside Tape.app.
    process.env.TAPE_OCR_HELPER = helper;
    const server = createServer(store);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
  }, 120_000);
  afterAll(async () => {
    if (savedHelper === undefined) delete process.env.TAPE_OCR_HELPER;
    else process.env.TAPE_OCR_HELPER = savedHelper;
    await client?.close();
  });

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<ToolResult>;
  const texts = (r: ToolResult) => r.content.filter((c) => c.type === "text").map((c) => c.text!);

  it("processing records the keyframes' secrets as boxes, never their text", async () => {
    const raw = await readFile(store.file(id, "redactions.json"), "utf8");
    expect(raw).not.toContain(STRIPE.slice(8));
    const r = JSON.parse(raw) as Redactions;
    expect(r.scanned).toEqual([]);
    expect(r.regions).toMatchObject([{ kind: "api-key", fromMs: 2000, toMs: 6000, source: "auto", enabled: true }]);
  });

  it("agents read the screen text with the secret scrubbed", async () => {
    const overview = texts(await call("get_recording", { recording: "tape://1/@0:03" }))[0]!;
    expect(overview).not.toContain(STRIPE);
    expect(overview).toContain("STRIPE_SECRET_KEY=[redacted: API key]");
    const changes = texts(await call("get_frames", { recording: "tape://1", mode: "changes", size: "small" }));
    expect(changes.join("\n")).not.toContain(STRIPE);
    expect(changes[2]).toContain("masked: API key");
    const search = texts(await call("list_recordings", { query: STRIPE.slice(0, 20) }))[0]!;
    expect(search).toContain("No recordings match");
  });

  it("reads each frame it sends that nobody read, once, and masks what that exact frame shows", async () => {
    const calls = async () => (await readFile(join(dirname(helper), "calls.log"), "utf8")).trim().split("\n").length;
    const before = await calls();
    const first = await call("get_frames", { recording: "tape://1", mode: "at", at: [1500], size: "small" });
    expect(texts(first)[0]).toBe("Frame at 0:01.500 (1500 ms), masked: API key");
    expect(await calls()).toBe(before + 1);
    const r = await store.readRedactions(id);
    expect(r.scanned).toContain(1500);
    expect(r.regions.find((g) => g.fromMs === 1500)).toMatchObject({ kind: "api-key", toMs: 1500, source: "auto" });
    await call("get_frames", { recording: "tape://1", mode: "at", at: [1500], size: "small" });
    expect(await calls(), "cached").toBe(before + 1);
    expect(await readFile(store.file(id, "redactions.json"), "utf8")).not.toContain(GITHUB.slice(4));
    // masksFor alone, the way get_frames calls it.
    const fm = await masksFor(store, id, store.file(id, "video.mp4"), [1500, 2500], { durationMs: 6000, helper });
    expect(fm.labels.get(1500)).toBe("API key");
    expect(fm.labels.get(2500)).toBe("API key");
    expect(fm.note).toBeUndefined();
  });

  it("says so, and still masks the known regions, when the helper fails", async () => {
    const broken = join(dirname(helper), "broken.sh");
    await writeFile(broken, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const fm = await masksFor(store, id, store.file(id, "video.mp4"), [3500], { durationMs: 6000, helper: broken });
    expect(fm.note).toMatch(/failed to read 1 frame/);
    expect(fm.labels.get(3500)).toBe("API key");
  });

  it("masks what it found even when redactions.json cannot be saved", async () => {
    const failing = Object.assign(Object.create(store) as RecordingStore, {
      updateRedactions: () => Promise.reject(new Error("disk full")),
    });
    const fm = await masksFor(failing, id, store.file(id, "video.mp4"), [500], { durationMs: 6000, helper });
    expect(fm.labels.get(500)).toBe("API key");
  });

  it("does not count a frame the helper could not read as read", async () => {
    const unreadable = join(dirname(helper), "unreadable.sh");
    await writeFile(
      unreadable,
      `#!/usr/bin/env node\nconst f = process.argv.slice(process.argv.indexOf("--") + 1);\nconsole.log(JSON.stringify(f.map((file) => ({ file, error: "could not decode" }))));\n`,
      { mode: 0o755 },
    );
    const fm = await masksFor(store, id, store.file(id, "video.mp4"), [4500], { durationMs: 6000, helper: unreadable });
    expect(fm.note).toMatch(/could not read 1 frame/);
    expect((await store.readRedactions(id)).scanned).not.toContain(4500);
  });
});
