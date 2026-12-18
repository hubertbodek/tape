import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPatch,
  DAY_MS,
  expired,
  loadSettings,
  settingsFile,
  settingsView,
  UPGRADE_GRACE_DAYS,
  type StoredSettings,
} from "../src/core/retention.ts";
import { RecordingStore } from "../src/core/store.ts";
import type { RecordingMeta, RecordingStatus } from "../src/core/types.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { tempHome } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const ago = (days: number, extraMs = 0) => new Date(NOW - days * DAY_MS - extraMs).toISOString();
const meta = (id: string, createdAt: string, status: RecordingStatus = "ready"): RecordingMeta => ({
  id,
  createdAt,
  startedAtMs: Date.parse(createdAt),
  status,
});

describe("retention: which recordings expire", () => {
  it("cuts off at exactly N days after creation", () => {
    const metas = [meta("justunder", ago(14, -1)), meta("exactly", ago(14)), meta("justover", ago(14, 1)), meta("old", ago(90))];
    expect(expired(metas, 14, NOW).map((m) => m.id)).toEqual(["justover", "old"]);
    expect(expired(metas, 7, NOW).map((m) => m.id)).toEqual(["justunder", "exactly", "justover", "old"]);
    expect(expired(metas, 90, NOW).map((m) => m.id)).toEqual([]);
  });

  it("keeps everything with Never", () => {
    expect(expired([meta("ancient", ago(3650)), meta("old", ago(91))], null, NOW)).toEqual([]);
  });

  it("never expires a recording that is recording or processing, or has no readable date", () => {
    const metas = [
      meta("rec", ago(30), "recording"),
      meta("proc", ago(30), "processing"),
      meta("bad", "not a date"),
      meta("failed", ago(30), "failed"),
    ];
    expect(expired(metas, 7, NOW).map((m) => m.id)).toEqual(["failed"]);
  });
});

describe("retention: settings.json", () => {
  it("starts a new library at 2 weeks with no grace period", async () => {
    const home = await tempHome();
    const s = await loadSettings(home, async () => false, NOW);
    expect(s).toEqual({ retentionDays: 14 });
    expect(JSON.parse(await readFile(settingsFile(home), "utf8"))).toEqual({ retentionDays: 14 });
  });

  it("gives a library from before retention a grace period and a notice instead of a cleanup", async () => {
    const home = await tempHome();
    const s = await loadSettings(home, async () => true, NOW);
    expect(s.retentionStartsAt).toBe(new Date(NOW + UPGRADE_GRACE_DAYS * DAY_MS).toISOString());
    // Loading again keeps the stored grace period rather than starting a new one.
    expect(await loadSettings(home, async () => true, NOW + DAY_MS)).toEqual(s);

    // The notice counts what will be past 14 days on the day cleanup starts.
    const metas = [meta("a", ago(30)), meta("b", ago(10)), meta("c", ago(1))];
    expect(settingsView(s, metas, NOW)).toEqual({
      retentionDays: 14,
      retentionStartsAt: s.retentionStartsAt,
      notice: { at: s.retentionStartsAt, count: 2 },
    });
    expect(settingsView({ ...s, noticeDismissed: true }, metas, NOW).notice).toBeUndefined();
    expect(settingsView(s, metas, NOW + 8 * DAY_MS)).toEqual({ retentionDays: 14 });
  });

  it("falls back to 2 weeks on a value Settings does not offer", async () => {
    const home = await tempHome();
    await writeFile(settingsFile(home), JSON.stringify({ retentionDays: 3 }));
    expect(await loadSettings(home, async () => true, NOW)).toEqual({ retentionDays: 14 });
  });

  it("choosing a retention ends the grace period; other values are refused", () => {
    const upgrading: StoredSettings = { retentionDays: 14, retentionStartsAt: ago(-7) };
    expect(applyPatch(upgrading, { retentionDays: 30 })).toEqual({ retentionDays: 30 });
    expect(applyPatch(upgrading, { retentionDays: null })).toEqual({ retentionDays: null });
    expect(applyPatch(upgrading, { dismissNotice: true })).toEqual({ ...upgrading, noticeDismissed: true });
    expect(() => applyPatch(upgrading, { retentionDays: 5 })).toThrow(/7, 14, 30, 90 or null/);
    expect(() => applyPatch(upgrading, { retentionDays: "14" })).toThrow();
  });
});

describe("retention in the daemon", () => {
  const daemons: Daemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.close()));
  });

  async function library(settings: StoredSettings | null, recordings: [string, string, RecordingStatus?][]) {
    const home = await tempHome();
    const store = new RecordingStore(home);
    for (const [id, createdAt, status] of recordings)
      await store.create({ id, createdAt, startedAtMs: Date.parse(createdAt), status: status ?? "ready" });
    if (settings) await writeFile(settingsFile(home), JSON.stringify(settings));
    const trashDir = join(home, "trash");
    await mkdir(trashDir);
    return { home, store, trashDir };
  }

  async function start(store: RecordingStore, trashDir: string, now = NOW) {
    const d = await startDaemon({ store, port: 0, log: () => {}, trashDir, now: () => now });
    daemons.push(d);
    return d;
  }

  const ids = async (store: RecordingStore) => (await store.list()).map((m) => m.id).sort();

  it("moves recordings past the limit to the Trash on start, never one still processing", async () => {
    const { store, trashDir } = await library({ retentionDays: 14 }, [
      ["oldready", ago(15)],
      ["oldfailed", ago(40), "failed"],
      ["oldprocessing", ago(40), "processing"],
      ["recent", ago(13)],
    ]);
    const d = await start(store, trashDir);
    expect(await d.applyRetention()).toEqual([]); // the start pass already ran (same queue)
    expect(await ids(store)).toEqual(["oldprocessing", "recent"]);
    expect(existsSync(join(trashDir, "tape-oldready", "meta.json"))).toBe(true);
    expect(existsSync(join(trashDir, "tape-oldfailed", "meta.json"))).toBe(true);
    const listed = (await (await fetch(`${d.url}/api/recordings`)).json()) as { id: string }[];
    expect(listed.map((r) => r.id).sort()).toEqual(["oldprocessing", "recent"]);
  });

  it("runs again about a day later without a restart", async () => {
    const { store, trashDir } = await library({ retentionDays: 14 }, [["twelveday", ago(12)]]);
    let clock = NOW;
    let reads = 0; // the hourly check reads the clock on every tick
    const now = () => (reads++, clock);
    const d = await startDaemon({ store, port: 0, log: () => {}, trashDir, now, retentionCheckMs: 20 });
    daemons.push(d);
    await d.applyRetention();
    clock = NOW + 1 * DAY_MS; // a day later the next pass runs; 13 days old is still kept
    // Wait for a tick that sees the new day (it queues its pass at once), then for that pass: applyRetention
    // queues behind it. A fixed sleep would let a slow timer leave the check below with no pass to check.
    const seen = reads;
    while (reads === seen) await new Promise((r) => setTimeout(r, 5));
    await d.applyRetention();
    expect(await ids(store)).toEqual(["twelveday"]);
    clock = NOW + 3 * DAY_MS; // 15 days old at the following pass
    // The timer, not a call from here, must clear it. No budget: the test's timeout ends a pass that never runs.
    while ((await ids(store)).length) await new Promise((r) => setTimeout(r, 20));
    expect(await ids(store)).toEqual([]);
    expect(existsSync(join(trashDir, "tape-twelveday"))).toBe(true);
  });

  it("keeps everything with Never", async () => {
    const { store, trashDir } = await library({ retentionDays: null }, [["ancient", ago(400)]]);
    const d = await start(store, trashDir);
    expect(await d.applyRetention()).toEqual([]);
    expect(await ids(store)).toEqual(["ancient"]);
  });

  it("does not clean an upgraded library on its first start; it shows the notice, then cleans after the grace period", async () => {
    const { home, store, trashDir } = await library(null, [
      ["oldone", ago(30)],
      ["recent", ago(1)],
    ]);
    const first = await start(store, trashDir);
    await first.applyRetention();
    expect(await ids(store)).toEqual(["oldone", "recent"]);
    const view = (await (await fetch(`${first.url}/api/settings`)).json()) as Record<string, unknown>;
    const startsAt = new Date(NOW + UPGRADE_GRACE_DAYS * DAY_MS).toISOString();
    expect(view).toEqual({ retentionDays: 14, retentionStartsAt: startsAt, notice: { at: startsAt, count: 1 } });
    expect(JSON.parse(await readFile(settingsFile(home), "utf8"))).toEqual({ retentionDays: 14, retentionStartsAt: startsAt });
    await first.close();
    daemons.splice(0);

    // A week and a day later, the next start clears what is past 2 weeks.
    const later = await start(store, trashDir, NOW + (UPGRADE_GRACE_DAYS + 1) * DAY_MS);
    await later.applyRetention();
    expect(await ids(store)).toEqual(["recent"]);
  });

  it("PUT /api/settings saves the choice and applies a shorter limit at once", async () => {
    const { home, store, trashDir } = await library({ retentionDays: 30 }, [
      ["tenday", ago(10)],
      ["twoday", ago(2)],
    ]);
    const d = await start(store, trashDir);
    const put = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${d.url}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    expect((await put({ retentionDays: 5 })).status).toBe(400);
    // Another site in the browser cannot change it.
    expect((await put({ retentionDays: 7 }, { origin: "https://evil.example" })).status).toBe(403);
    expect(JSON.parse(await readFile(settingsFile(home), "utf8")).retentionDays).toBe(30);

    const res = await put({ retentionDays: 7 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ retentionDays: 7 });
    expect(JSON.parse(await readFile(settingsFile(home), "utf8"))).toEqual({ retentionDays: 7 });
    await d.applyRetention(); // waits for the pass the PUT queued
    expect(await ids(store)).toEqual(["twoday"]);
    expect(await (await fetch(`${d.url}/api/settings`)).json()).toEqual({ retentionDays: 7 });
  });

  it("tells open windows over /api/stream: the saved settings, then the ids retention and Delete removed", async () => {
    const { store, trashDir } = await library({ retentionDays: 30 }, [
      ["tenday", ago(10)],
      ["twoday", ago(2)],
    ]);
    const d = await start(store, trashDir);
    await d.applyRetention();
    const ac = new AbortController();
    const stream = await fetch(`${d.url}/api/stream`, { signal: ac.signal });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    // Reads until `needle` arrives; the test's timeout, not a budget here, ends a wait for one that never does.
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += value;
      }
      return text.includes(needle);
    };
    try {
      await fetch(`${d.url}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retentionDays: 7 }),
      });
      expect(await until(`event: settings\ndata: {"retentionDays":7}`)).toBe(true);
      expect(await until(`event: removed\ndata: {"ids":["tenday"]}`)).toBe(true);
      expect((await fetch(`${d.url}/api/recordings/twoday`, { method: "DELETE" })).status).toBe(200);
      expect(await until(`event: removed\ndata: {"ids":["twoday"]}`)).toBe(true);
    } finally {
      ac.abort();
    }
  });
});
