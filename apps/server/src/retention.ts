// Data retention on the server: a recording the Mac has sent nothing of for this many days is deleted for good (there is
// no Trash here). Counted from the last file that arrived, not from when it was recorded, so an old recording sent today
// stays the whole period, and one still uploading is never cut off. Half-sent copies without a meta.json go the same way.
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ID_RE } from "@tape/daemon/refs";

export const DEFAULT_RETENTION_DAYS = 14;
const DAY_MS = 86_400_000;

/** TAPE_SERVER_RETENTION_DAYS: whole days, or "never" (null). Anything else throws: a typo must not pick what is deleted. */
export function parseRetentionDays(raw: string | undefined): number | null {
  const value = raw?.trim().toLowerCase();
  if (!value) return DEFAULT_RETENTION_DAYS;
  if (value === "never") return null;
  const days = Number(value);
  if (!Number.isSafeInteger(days) || days < 1)
    throw new Error(`TAPE_SERVER_RETENTION_DAYS is a number of days (1 or more) or "never", not ${JSON.stringify(raw)}`);
  return days;
}

/** When the last file of a recording arrived. */
async function lastArrival(dir: string): Promise<number> {
  const files = await readdir(dir);
  const times = await Promise.all((files.length ? files.map((f) => join(dir, f)) : [dir]).map((f) => stat(f).then((s) => s.mtimeMs)));
  return Math.max(...times);
}

/** Deletes what is past the limit at `now` and answers with its ids. A recording that cannot be read or removed stays. */
export async function clearExpired(root: string, days: number | null, now: number, log: (msg: string) => void): Promise<string[]> {
  if (days === null) return [];
  const cutoff = now - days * DAY_MS;
  const gone: string[] = [];
  for (const id of await readdir(root).catch(() => [] as string[])) {
    if (!ID_RE.test(id)) continue;
    const dir = join(root, id);
    try {
      if ((await lastArrival(dir)) >= cutoff) continue;
      await rm(dir, { recursive: true, force: true });
      gone.push(id);
    } catch (err) {
      // A file renamed while it was looked at means an upload is landing: not one to delete.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`retention: could not delete ${id}: ${(err as Error).message}`);
    }
  }
  if (gone.length) log(`retention: deleted ${gone.length} recording${gone.length === 1 ? "" : "s"} sent more than ${days} days ago`);
  return gone;
}
