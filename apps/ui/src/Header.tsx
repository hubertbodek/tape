import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, useRecordingStream, type Health } from "./api.ts";
import { isNative, native } from "./native.ts";
import { Link } from "./router.tsx";

/** Daemon health: which browsers are connected and whether a recording runs. */
export function useHealth(): Health | null {
  const [health, setHealth] = useState<Health | null>(null);
  const load = useCallback(() => {
    api.health().then(setHealth, () => setHealth(null));
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);
  useRecordingStream(load);
  return health;
}

export function Header({ children }: { children?: ReactNode }) {
  return (
    <header className="top">
      <Link className="brand" href="/">
        <i />
        Tape
      </Link>
      {children}
    </header>
  );
}

/** Start/stop from the window. Only the macOS app can record, so the browser does not show it. */
export function RecordButton({ health }: { health: Health | null }) {
  if (!isNative()) return null;
  const recording = !!health?.recording;
  return (
    <button className={recording ? "rec-btn on" : "rec-btn"} onClick={() => native.toggleRecording()} title="⌃⌥⌘R">
      <i />
      {recording ? "Stop recording" : "Start recording"}
    </button>
  );
}
