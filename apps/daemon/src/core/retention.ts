// Data retention (#58): recordings older than the chosen limit go to the Trash. The setting lives in
// <TAPE_HOME>/settings.json because the daemon owns the library and also runs without the app.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { patchPostStopHud, readDispatch, readPostStopHud, validateTargets } from "./dispatch.ts";
import { isValidOllamaModelName } from "./title.ts";
import type { DispatchSettings, PostStopHud, RecordingMeta, RetentionDays, SettingsPatch, TapeSettings } from "./types.ts";

export const DAY_MS = 86_400_000;
export const RETENTION_CHOICES: readonly RetentionDays[] = [7, 14, 30, 90, null];
export const DEFAULT_RETENTION_DAYS: RetentionDays = 14;
/**
 * A library from before retention keeps everything this long after the update. The default deletes data,
 * so the person gets a notice and time to change it instead of losing old recordings on the first start.
 */
export const UPGRADE_GRACE_DAYS = 7;

/** What settings.json holds. */
export interface StoredSettings {
  retentionDays: RetentionDays;
  /** Nothing is cleared before this time (a library that predates retention). */
  retentionStartsAt?: string;
  noticeDismissed?: boolean;
  /** Preferred local Ollama model for auto-titling; absent means Auto. */
  titleModel?: string;
  /** The app's post-stop panel (#90; core/dispatch.ts). */
  postStopHud?: PostStopHud;
  /** Local agents the panel sends recordings to (#90; core/dispatch.ts). */
  dispatch?: DispatchSettings;
}

export function isRetentionDays(value: unknown): value is RetentionDays {
  return RETENTION_CHOICES.includes(value as RetentionDays);
}

/**
 * Recordings past the limit at `now`: made more than `days` ago, counted from `createdAt`. A recording
 * that is still recording or processing never is, and neither is one whose date does not parse.
 */
export function expired(metas: RecordingMeta[], days: RetentionDays, now: number): RecordingMeta[] {
  if (days === null) return [];
  const cutoff = now - days * DAY_MS;
  return metas.filter((m) => m.status !== "recording" && m.status !== "processing" && Date.parse(m.createdAt) < cutoff);
}

export const settingsFile = (home: string): string => join(home, "settings.json");

async function readStored(home: string): Promise<StoredSettings | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(settingsFile(home), "utf8"));
  } catch {
    return null; // missing or unreadable: set up again
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return {
    retentionDays: isRetentionDays(r.retentionDays) ? r.retentionDays : DEFAULT_RETENTION_DAYS,
    ...(typeof r.retentionStartsAt === "string" &&
      !Number.isNaN(Date.parse(r.retentionStartsAt)) && { retentionStartsAt: r.retentionStartsAt }),
    ...(r.noticeDismissed === true && { noticeDismissed: true }),
    ...(typeof r.titleModel === "string" && isValidOllamaModelName(r.titleModel) && { titleModel: r.titleModel.trim() }),
    ...optional("postStopHud", readPostStopHud(r.postStopHud)),
    ...optional("dispatch", readDispatch(r.dispatch)),
  };
}

const optional = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));

export async function saveSettings(home: string, settings: StoredSettings): Promise<void> {
  const target = settingsFile(home);
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(settings, null, 2) + "\n");
  await rename(tmp, target);
}

/**
 * The stored settings, written on the first start. A library that already holds recordings then is one
 * from before retention: it gets UPGRADE_GRACE_DAYS before anything is cleared. A new one starts at once.
 */
export async function loadSettings(home: string, hasRecordings: () => Promise<boolean>, now: number): Promise<StoredSettings> {
  const stored = await readStored(home);
  if (stored) return stored;
  const fresh: StoredSettings = { retentionDays: DEFAULT_RETENTION_DAYS };
  if (await hasRecordings()) fresh.retentionStartsAt = new Date(now + UPGRADE_GRACE_DAYS * DAY_MS).toISOString();
  await saveSettings(home, fresh);
  return fresh;
}

/** Whether retention may clear recordings at `now` (the upgrade's grace period is over). */
export function retentionActive(settings: StoredSettings, now: number): boolean {
  return !settings.retentionStartsAt || Date.parse(settings.retentionStartsAt) <= now;
}

/** GET /api/settings: the stored settings plus the notice, counted against the library now. */
export function settingsView(settings: StoredSettings, metas: RecordingMeta[], now: number): TapeSettings {
  const startsAt = retentionActive(settings, now) ? undefined : settings.retentionStartsAt;
  return {
    retentionDays: settings.retentionDays,
    ...(startsAt && { retentionStartsAt: startsAt }),
    ...(startsAt &&
      !settings.noticeDismissed && {
        notice: { at: startsAt, count: expired(metas, settings.retentionDays, Date.parse(startsAt)).length },
      }),
    ...optional("postStopHud", settings.postStopHud),
    ...optional("dispatch", settings.dispatch),
  };
}

/**
 * Applies PUT /api/settings. Choosing a retention is the person's own decision, so it also ends the
 * upgrade's grace period and its notice. Throws (status 400) on a value Settings does not offer.
 * The post-stop panel and dispatch targets are checked here too; who may change them is server.ts's call.
 */
export function applyPatch(settings: StoredSettings, body: unknown): StoredSettings {
  const patch = (body && typeof body === "object" ? body : {}) as SettingsPatch & Record<string, unknown>;
  const next: StoredSettings = { ...settings };
  if ("retentionDays" in patch) {
    if (!isRetentionDays(patch.retentionDays))
      throw Object.assign(new Error("retentionDays must be 7, 14, 30, 90 or null (never)"), { status: 400 });
    next.retentionDays = patch.retentionDays;
    delete next.retentionStartsAt;
    delete next.noticeDismissed;
  }
  if (patch.dismissNotice === true) next.noticeDismissed = true;
  if ("postStopHud" in patch) next.postStopHud = patchPostStopHud(settings.postStopHud, patch.postStopHud);
  if ("dispatch" in patch) {
    const raw = patch.dispatch as unknown;
    if (!raw || typeof raw !== "object") throw Object.assign(new Error("dispatch must be an object"), { status: 400 });
    next.dispatch = { targets: validateTargets((raw as { targets?: unknown }).targets) };
  }
  return next;
}
