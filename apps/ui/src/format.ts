/** Video time: 0:42, 12:05, 3:12:07. */
export function clock(ms: number | undefined): string {
  const total = Math.max(0, Math.floor((ms ?? 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** A recording's length: like `clock`, but a recording under a second reads 0:01, not 0:00. */
export const durationClock = (ms: number | undefined): string => clock(ms && ms > 0 ? Math.max(ms, 1000) : ms);

/** "Dec 5, 2:40 PM", with the year when it is not this year. */
export function when(iso: string): string {
  const d = new Date(iso);
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return d.toLocaleString(undefined, { year, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const number = new Intl.NumberFormat();
/** Counts with the user's thousands separator: 1,218. */
export const count = (n: number): string => number.format(n);

/** "pl" → "Polish". Unknown or empty codes come back as given. */
export function language(code: string | undefined): string {
  if (!code) return "";
  try {
    return new Intl.DisplayNames(undefined, { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}
