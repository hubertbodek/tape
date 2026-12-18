/** 83_450 -> "1:23" ; with fraction -> "1:23.450" */
export function clock(ms: number, withMs = false): string {
  const total = Math.max(0, Math.floor(ms));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const base = `${m}:${String(s).padStart(2, "0")}`;
  return withMs ? `${base}.${String(total % 1000).padStart(3, "0")}` : base;
}

/** "00:01:23.450" as WebVTT wants it. */
export function vttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const f = total % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(f).padStart(3, "0")}`;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [${text.length - max} more chars]`;
}

export function ellipsize(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

export function oneLine(text: string, max = 300): string {
  return ellipsize(text.replace(/\s+/g, " ").trim(), max);
}

export function quote(text: string): string {
  return JSON.stringify(text);
}
