import { useCallback, useEffect, useState, type ReactNode } from "react";
import { CircleIcon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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
    <header className="sticky top-0 z-10 flex h-13 shrink-0 items-center gap-3 border-b bg-background px-5">
      <Link className="flex items-center gap-2 type-heading no-underline" href="/">
        <span className="size-2.5 rounded-full bg-record ring-3 ring-record/20" />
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
    <Tooltip>
      <TooltipTrigger render={<Button variant={recording ? "destructive" : "outline"} onClick={() => native.toggleRecording()} />}>
        {recording ? (
          <SquareIcon data-icon="inline-start" className="fill-current" />
        ) : (
          <CircleIcon data-icon="inline-start" className="fill-record text-record" />
        )}
        {recording ? "Stop recording" : "Start recording"}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <KbdGroup>
          <Kbd>⌃</Kbd>
          <Kbd>⌥</Kbd>
          <Kbd>⌘</Kbd>
          <Kbd>R</Kbd>
        </KbdGroup>
      </TooltipContent>
    </Tooltip>
  );
}
