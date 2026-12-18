import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon, RotateCcwIcon, SettingsIcon, SquareIcon, Trash2Icon, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Health } from "./api.ts";
import { TapeLogo } from "./brand.tsx";
import { clock } from "./format.ts";
import { canDiscardRecording, canQueryNative, isNative, native, useNativeHistory } from "./native.ts";
import { useRecording } from "./queries.ts";
import { Link } from "./router.tsx";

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
    mutate.observe(header, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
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
      className="sticky top-0 z-10 flex h-13 shrink-0 items-center gap-3 border-b bg-background px-5 select-none titlebar:pl-21"
    >
      <HistoryButtons />
      <Link className="text-logo leading-none no-underline" href="/" aria-label="Tape, all recordings">
        <TapeLogo />
      </Link>
      {children}
      <Tooltip>
        <TooltipTrigger
          render={<Button variant="ghost" size="icon" aria-label="Settings" className="ml-auto" render={<Link href="/settings" />} />}
        >
          <SettingsIcon />
        </TooltipTrigger>
        <TooltipContent side="bottom">Settings</TooltipContent>
      </Tooltip>
    </header>
  );
}

/**
 * Back and Forward, next to the traffic lights. Only the Tape window: it has no browser chrome, while a browser
 * tab has its own buttons. The app reports when each is possible; ⌘[ / ⌘] and the swipe go through it too.
 */
function HistoryButtons() {
  const state = useNativeHistory();
  if (!canQueryNative()) return null;
  // The slot keeps its width even before (or without) an answer from the app, so the logo never moves.
  return (
    <div data-testid="history-buttons" className="-mx-1 flex w-14 shrink-0 items-center">
      {state && (
        <>
          <HistoryButton label="Back" shortcut="[" icon={ChevronLeftIcon} enabled={state.canGoBack} onClick={() => history.back()} />
          <HistoryButton
            label="Forward"
            shortcut="]"
            icon={ChevronRightIcon}
            enabled={state.canGoForward}
            onClick={() => history.forward()}
          />
        </>
      )}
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
  const startedAtMs = useRecording(id).data?.startedAtMs;
  const now = useNow(!!id);
  return id && startedAtMs ? Math.max(0, now - startedAtMs) : null;
}

/** The current time, updated once a second while `ticking`. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  return now;
}

/**
 * Start/stop from the window, and while recording, Restart and Discard next to Stop. Only the macOS app can record,
 * so the browser does not show it; an app build without Restart and Discard shows Stop alone.
 */
export function RecordButton({ health }: { health: Health | null }) {
  const recording = health?.recording ?? null;
  const elapsed = useElapsed(recording);
  if (!isNative()) return null;
  return (
    <div className="flex items-center gap-1">
      {recording && canDiscardRecording() && (
        <>
          <RecordingControl
            label="Restart recording"
            hint="Discards this take and starts a new one"
            onClick={() => native.restartRecording()}
          >
            <RotateCcwIcon />
          </RecordingControl>
          <RecordingControl label="Discard recording" hint="Stops and moves it to the Trash" onClick={() => native.discardRecording()}>
            <Trash2Icon />
          </RecordingControl>
        </>
      )}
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
    </div>
  );
}

function RecordingControl(props: { label: string; hint: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="outline" size="icon" aria-label={props.label} onClick={props.onClick} />}>
        {props.children}
      </TooltipTrigger>
      <TooltipContent side="bottom">{props.hint}</TooltipContent>
    </Tooltip>
  );
}
