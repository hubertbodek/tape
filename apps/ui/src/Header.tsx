import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon, SquareIcon, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, useRecordingStream, type Health } from "./api.ts";
import { TapeLogo } from "./brand.tsx";
import { clock } from "./format.ts";
import { isNative, native, useNativeHistory } from "./native.ts";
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

const CONTROLS = "a, button, input, textarea, select, [role=button], [role=tab], [data-no-drag]";

/**
 * In the Tape window the header doubles as the title bar: the app drags the window by it, except where a
 * control sits. This reports the header's height and the controls' boxes whenever they move.
 */
function useTitlebar() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = ref.current;
    if (!header || !isNative()) return;
    let frame = 0;
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const controls = [...header.querySelectorAll(CONTROLS)].map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        native.titlebar(header.getBoundingClientRect().height, controls);
      });
    };
    report();
    const resize = new ResizeObserver(report);
    resize.observe(header);
    const mutate = new MutationObserver(report);
    mutate.observe(header, { subtree: true, childList: true, attributes: true, characterData: true });
    window.addEventListener("resize", report);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutate.disconnect();
      window.removeEventListener("resize", report);
      native.titlebar(0, []);
    };
  }, []);
  return ref;
}

export function Header({ children }: { children?: ReactNode }) {
  const ref = useTitlebar();
  return (
    <header
      ref={ref}
      className="sticky top-0 z-10 flex h-13 shrink-0 items-center gap-3 border-b bg-background px-5 select-none titlebar:pl-[84px]"
    >
      <HistoryButtons />
      <Link className="text-[19px] leading-none no-underline" href="/" aria-label="Tape, all recordings">
        <TapeLogo />
      </Link>
      {children}
    </header>
  );
}

/**
 * Back and Forward, next to the traffic lights. Only the Tape window: it has no browser chrome, while a browser
 * tab has its own buttons. The app reports when each is possible; ⌘[ / ⌘] and the swipe go through it too.
 */
function HistoryButtons() {
  const state = useNativeHistory();
  if (!state) return null;
  return (
    <div className="-mx-1 flex items-center">
      <HistoryButton label="Back" shortcut="[" icon={ChevronLeftIcon} enabled={state.canGoBack} onClick={() => history.back()} />
      <HistoryButton label="Forward" shortcut="]" icon={ChevronRightIcon} enabled={state.canGoForward} onClick={() => history.forward()} />
    </div>
  );
}

function HistoryButton(props: { label: string; shortcut: string; icon: LucideIcon; enabled: boolean; onClick: () => void }) {
  const Icon = props.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button variant="ghost" size="icon-sm" aria-label={props.label} disabled={!props.enabled} onClick={props.onClick} />}
      >
        <Icon className="size-4.5" />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {props.label}
        <KbdGroup>
          <Kbd>⌘</Kbd>
          <Kbd>{props.shortcut}</Kbd>
        </KbdGroup>
      </TooltipContent>
    </Tooltip>
  );
}

/** Time since the running recording started, ticking once a second. Null when nothing records. */
function useElapsed(id: string | null): number | null {
  const [startedAtMs, setStartedAtMs] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setStartedAtMs(null);
    if (!id) return;
    let live = true;
    api.recording(id).then(
      (m) => live && setStartedAtMs(m.startedAtMs),
      () => {},
    );
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id]);
  return id && startedAtMs ? Math.max(0, now - startedAtMs) : null;
}

/** Start/stop from the window. Only the macOS app can record, so the browser does not show it. */
export function RecordButton({ health }: { health: Health | null }) {
  const recording = health?.recording ?? null;
  const elapsed = useElapsed(recording);
  if (!isNative()) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant={recording ? "record" : "outline"} onClick={() => native.toggleRecording()} />}>
        {recording ? (
          <SquareIcon data-icon="inline-start" className="size-3! fill-current" />
        ) : (
          <span aria-hidden="true" className="mx-0.5 size-2 rounded-full bg-record" />
        )}
        {recording ? "Stop" : "Record"}
        {recording && <span className="type-counter opacity-80">{clock(elapsed ?? 0)}</span>}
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
