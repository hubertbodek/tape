// The viewer's player: state mirrored from a bare <video>, the view modes around it (default, theater, full screen,
// side panel, tape size, captions), the keyboard map, the transport bar and the shortcut sheet.
// Design: docs/design/viewer-player on t3/design-player-view-modes (issue #9).
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  CaptionsIcon,
  CheckIcon,
  CopyIcon,
  MaximizeIcon,
  MenuIcon,
  MinimizeIcon,
  MinusIcon,
  PanelRightIcon,
  PauseIcon,
  PlayIcon,
  RectangleHorizontalIcon,
  Rows3Icon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { Slider } from "@/components/ui/slider";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { clock, count, durationClock } from "../format.ts";

export const RATES = [1, 1.5, 2] as const;
export const ZOOM_MAX = 12;

/**
 * For buttons clicked between shortcuts: the press takes no focus, as WebKit already does, so Space plays instead of
 * pressing the last button clicked. Whatever had focus still loses it, so an edited title saves.
 */
export function noFocusOnPress(e: MouseEvent) {
  e.preventDefault();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

// ---------- player ----------

export type Player = ReturnType<typeof usePlayer>;

/** Player state mirrored from the video's own events, so it stays right whatever changed it. */
export function usePlayer(video: RefObject<HTMLVideoElement | null>) {
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);

  // Also called right where the player sets the volume: volumechange comes as a task of its own, and a second key or
  // click on the slider before it arrives would step from the old volume.
  const mirrorVolume = useCallback((v: HTMLVideoElement) => {
    setMuted(v.muted);
    setVolume(v.volume);
  }, []);
  const videoProps = {
    onPlay: () => setPaused(false),
    onPause: () => setPaused(true),
    onVolumeChange: (e: { currentTarget: HTMLVideoElement }) => mirrorVolume(e.currentTarget),
    onRateChange: (e: { currentTarget: HTMLVideoElement }) => setRate(e.currentTarget.playbackRate),
  };

  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    // play() rejects when the source is missing or the load is aborted; the button simply stays on Play.
    if (v.paused || v.ended) v.play().catch(() => {});
    else v.pause();
  }, [video]);
  const toggleMute = useCallback(() => {
    const v = video.current;
    if (!v) return;
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) v.volume = 1;
    mirrorVolume(v);
  }, [video, mirrorVolume]);
  const changeVolume = useCallback(
    (to: number) => {
      const v = video.current;
      if (!v) return;
      v.volume = Math.min(1, Math.max(0, Math.round(to * 100) / 100));
      v.muted = v.volume === 0;
      mirrorVolume(v);
    },
    [video, mirrorVolume],
  );
  const changeRate = useCallback(
    (to: number) => {
      if (video.current) video.current.playbackRate = to;
    },
    [video],
  );
  /** One step along 1×, 1.5×, 2×, read from the element: a second key press can land before ratechange renders. */
  const stepRate = useCallback(
    (by: -1 | 1) => {
      const v = video.current;
      if (!v) return;
      const at = Math.max(
        0,
        RATES.findIndex((r) => r === v.playbackRate),
      );
      v.playbackRate = RATES[Math.min(RATES.length - 1, Math.max(0, at + by))]!;
    },
    [video],
  );

  return { paused, muted, volume, rate, videoProps, toggle, toggleMute, changeVolume, changeRate, stepRate };
}

// ---------- view modes ----------

export type Mode = "default" | "theater" | "full";
export type TapeSize = "bar" | "tracks" | "expanded";
type Collapsed = Exclude<TapeSize, "expanded">;
type Prefs = {
  panel: Record<Mode, boolean>;
  tape: Record<Mode, TapeSize>;
  /** The size E returns to when it collapses the expanded tape. */
  lastTape: Record<Mode, Collapsed>;
  captions: boolean;
  zoom: number;
  /** The expanded tape scrolls with the playhead while it plays. */
  follow: boolean;
};

const PREFS: Prefs = {
  panel: { default: true, theater: false, full: false },
  tape: { default: "tracks", theater: "tracks", full: "bar" },
  lastTape: { default: "tracks", theater: "tracks", full: "bar" },
  captions: true,
  zoom: 1,
  follow: true,
};
const PREFS_KEY = "tape.viewer";
const MODES: Mode[] = ["default", "theater", "full"];
const SIZES: TapeSize[] = ["bar", "tracks", "expanded"];

/** Stored prefs, field by field: anything missing or malformed falls back to the default. */
function loadPrefs(): Prefs {
  let raw: Partial<Prefs> = {};
  try {
    raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") ?? {};
  } catch {}
  const per = <T,>(key: "panel" | "tape" | "lastTape", ok: (v: unknown) => v is T) =>
    Object.fromEntries(MODES.map((m) => [m, ok(raw[key]?.[m]) ? raw[key]![m] : PREFS[key][m]])) as Record<Mode, T>;
  return {
    panel: per("panel", (v): v is boolean => typeof v === "boolean"),
    tape: per("tape", (v): v is TapeSize => SIZES.includes(v as TapeSize)),
    lastTape: per("lastTape", (v): v is Collapsed => v === "bar" || v === "tracks"),
    captions: typeof raw.captions === "boolean" ? raw.captions : PREFS.captions,
    zoom: typeof raw.zoom === "number" && raw.zoom >= 1 && raw.zoom <= ZOOM_MAX ? raw.zoom : PREFS.zoom,
    follow: typeof raw.follow === "boolean" ? raw.follow : PREFS.follow,
  };
}

export type View = ReturnType<typeof useView>;

/**
 * The mode, and the side panel and tape size of each mode, which it remembers separately. Full screen is the whole
 * page in the browser's full screen; leaving it (Esc, the button, the system) returns to the mode it came from.
 */
export function useView() {
  const [mode, setModeState] = useState<Mode>("default");
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const current = useRef(mode);
  current.current = mode;
  const back = useRef<Mode>("default");

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }, [prefs]);
  useEffect(() => {
    const sync = () => {
      if (!document.fullscreenElement && current.current === "full") setModeState(back.current);
      // A request that resolves after the viewer already left full mode (F or Esc pressed during the animation).
      if (document.fullscreenElement && current.current !== "full") document.exitFullscreen().catch(() => {});
    };
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  // Leaving the viewer in full screen leaves full screen too.
  useEffect(
    () => () => {
      current.current = "default"; // a request still pending when the viewer goes away exits once it lands
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    },
    [],
  );

  // requestFullscreen runs inside the click or key press: WebKit refuses it outside a user gesture.
  const setMode = useCallback((to: Mode) => {
    const from = current.current;
    if (to === from) return;
    if (to === "full") {
      back.current = from;
      document.documentElement
        .requestFullscreen?.()
        .then(() => (current.current === "full" ? undefined : document.exitFullscreen()))
        .catch(() => {});
    } else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    current.current = to;
    setModeState(to);
  }, []);
  const toggleFull = useCallback(() => setMode(current.current === "full" ? back.current : "full"), [setMode]);
  const toggleTheater = useCallback(() => setMode(current.current === "theater" ? "default" : "theater"), [setMode]);
  const togglePanel = useCallback(() => {
    const m = current.current;
    setPrefs((p) => ({ ...p, panel: { ...p.panel, [m]: !p.panel[m] } }));
  }, []);
  const setTape = useCallback((size: TapeSize) => {
    const m = current.current;
    setPrefs((p) => ({
      ...p,
      tape: { ...p.tape, [m]: size },
      lastTape: size === "expanded" ? p.lastTape : { ...p.lastTape, [m]: size },
    }));
  }, []);
  const toggleTape = useCallback(() => {
    const m = current.current;
    setPrefs((p) => ({ ...p, tape: { ...p.tape, [m]: p.tape[m] === "expanded" ? p.lastTape[m] : "expanded" } }));
  }, []);
  const toggleCaptions = useCallback(() => setPrefs((p) => ({ ...p, captions: !p.captions })), []);
  const setZoom = useCallback(
    (z: number | ((z: number) => number)) =>
      setPrefs((p) => ({ ...p, zoom: Math.min(ZOOM_MAX, Math.max(1, typeof z === "function" ? z(p.zoom) : z)) })),
    [],
  );
  const setFollow = useCallback((follow: boolean) => setPrefs((p) => ({ ...p, follow })), []);

  return {
    mode,
    panel: prefs.panel[mode],
    tape: prefs.tape[mode],
    captions: prefs.captions,
    zoom: prefs.zoom,
    follow: prefs.follow,
    setMode,
    toggleFull,
    toggleTheater,
    togglePanel,
    setTape,
    toggleTape,
    toggleCaptions,
    setZoom,
    setFollow,
  };
}

/** True once the pointer has rested for 2.6 s while `active` (full screen, playing), so the controls can hide. */
export function useIdle(active: boolean) {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    if (!active) return;
    // The controls stay while the speed menu is open or a control has keyboard focus.
    const rest = () => {
      if (document.querySelector(".v-ctl :focus-visible, .v-topbar :focus-visible, [role=menu]")) t = setTimeout(rest, 2600);
      else setIdle(true);
    };
    let t = setTimeout(rest, 2600);
    const wake = () => {
      setIdle(false);
      clearTimeout(t);
      t = setTimeout(rest, 2600);
    };
    window.addEventListener("pointermove", wake);
    window.addEventListener("pointerdown", wake);
    window.addEventListener("keydown", wake);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [active]);
  return idle;
}

/** A short notice over the picture ("+ 5 s", "Muted", "1.5×") that fades after 0.7 s. */
export function useHud() {
  const [hud, setHud] = useState<{ text: string; n: number } | null>(null);
  useEffect(() => {
    if (!hud) return;
    const t = setTimeout(() => setHud(null), 700);
    return () => clearTimeout(t);
  }, [hud]);
  const show = useCallback((text: string) => setHud((h) => ({ text, n: (h?.n ?? 0) + 1 })), []);
  return [hud?.text ?? null, show] as const;
}

// ---------- keyboard ----------

/** What a key does; a returned string is shown in the HUD. */
export type KeyMap = Record<string, () => string | void>;
/** Keys a held press repeats. Toggles never repeat: a held F would flip full screen at key-repeat speed. */
const REPEATS = new Set(["j", "l", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "-", "+", "="]);
const MOVES = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

/**
 * One window listener for the viewer's shortcuts. Skipped while typing (title, filter), with ⌘/⌃/⌥ held, inside an
 * open menu or dialog (except ? and Esc), and for keys the focused control already handled (the TapeStrip's arrows,
 * the tabs). Space keeps its meaning on a control focused from the keyboard; arrows on sliders and with Shift.
 */
export function useViewerKeys(enabled: boolean, keys: KeyMap, onHud: (text: string) => void) {
  const latest = useRef({ keys, onHud });
  latest.current = { keys, onHud };
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const name = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t?.isContentEditable || t?.closest("textarea, select, input:not([type=range], [type=checkbox], [type=radio])")) return;
      if (t?.closest("[role=menu], [role=dialog]") && name !== "?" && name !== "Escape") return;
      if (name === " " && t?.closest("button, a[href], [role=tab], [role=menuitem], [role=radio]")) return;
      if (MOVES.has(name) && (e.shiftKey || t?.closest("input, [role=slider]"))) return;
      const action = (e.shiftKey ? latest.current.keys[`Shift+${name}`] : undefined) ?? latest.current.keys[name];
      if (!action) return;
      e.preventDefault();
      if (e.repeat && !REPEATS.has(name)) return;
      const text = action();
      if (text) latest.current.onHud(text);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

export const SHORTCUTS: [string, [string, string[]][]][] = [
  [
    "Playback",
    [
      ["Play / pause", ["Space", "K"]],
      ["Back / forward 5 s", ["←", "→"]],
      ["Back / forward 10 s", ["J", "L"]],
      ["Start / end", ["Home", "End"]],
      ["Slower / faster", ["<", ">"]],
      ["Mute", ["M"]],
      ["Volume", ["↑", "↓"]],
      ["Captions", ["C"]],
      ["Copy moment ref", ["⇧", "C"]],
    ],
  ],
  [
    "View",
    [
      ["Theater", ["T"]],
      ["Full screen", ["F"]],
      ["Side panel", ["P"]],
      ["Expand tape", ["E"]],
      ["Zoom tape", ["−", "+", "0"]],
      ["Leave full screen", ["Esc"]],
    ],
  ],
];

export function ShortcutSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        // Opened and closed from the keyboard (?), so it appears and goes at once.
        className="gap-3 data-closed:animate-none! data-open:animate-none! sm:max-w-[560px]"
        overlayClassName="data-closed:animate-none! data-open:animate-none!"
      >
        <DialogHeader>
          <DialogTitle>Keyboard</DialogTitle>
        </DialogHeader>
        {SHORTCUTS.map(([group, rows]) => (
          <section key={group} className="flex flex-col">
            <h3 className="mb-1.5 type-label text-muted-foreground">{group}</h3>
            <dl className="grid grid-cols-2 gap-x-7 max-sm:grid-cols-1">
              {rows.map(([label, ks]) => (
                <div key={label} className="flex items-center justify-between gap-3 border-t py-1.5">
                  <dt className="type-body-sm">{label}</dt>
                  <dd className="flex gap-1">
                    {ks.map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </DialogContent>
    </Dialog>
  );
}

// ---------- transport ----------

/** A control with its name and shortcut in a tooltip. */
export function Tip({ label, keys = [], children }: { label: string; keys?: string[]; children: ReactElement }) {
  return (
    <Tooltip delay={400}>
      <TooltipTrigger render={children} onMouseDown={noFocusOnPress} />
      <TooltipContent>
        {label}
        {keys.map((k) => (
          <Kbd key={k}>{k}</Kbd>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

export const KEY_BUTTON =
  "text-muted-foreground hover:text-foreground aria-checked:bg-muted aria-checked:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground";

export type Stats = { events: number; failed: number; errors: number };

export function StatLine({ stats, className }: { stats: Stats; className?: string }) {
  return (
    <span className={cn("flex gap-3.5 type-tag whitespace-nowrap", className)}>
      <span className="text-muted-foreground">{count(stats.events)} events</span>
      {stats.failed > 0 && <span className="text-destructive">{count(stats.failed)} failed</span>}
      {stats.errors > 0 && <span className="text-destructive">{count(stats.errors)} errors</span>}
    </span>
  );
}

const SIZE_BUTTONS: { size: TapeSize; label: string; keys: string[]; icon: ReactNode }[] = [
  { size: "bar", label: "Tape: bar", keys: [], icon: <MinusIcon /> },
  { size: "tracks", label: "Tape: tracks", keys: [], icon: <MenuIcon /> },
  { size: "expanded", label: "Tape: expanded", keys: ["E"], icon: <Rows3Icon /> },
];

export function Transport({
  player,
  view,
  nowMs,
  durationMs,
  hasAudio,
  stats,
  momentRef,
  onCopyMoment,
}: {
  player: Player;
  view: View;
  nowMs: number;
  durationMs: number;
  hasAudio: boolean;
  stats: Stats;
  momentRef?: string;
  onCopyMoment?: () => Promise<boolean>;
}) {
  const { paused, muted, volume, rate } = player;
  const silent = muted || volume === 0 || !hasAudio;
  const full = view.mode === "full";
  const [copiedMoment, setCopiedMoment] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  async function copyMoment() {
    if (!onCopyMoment) return;
    if (!(await onCopyMoment())) return;
    setCopiedMoment(true);
    clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedMoment(false), 1600);
  }

  return (
    <div className="v-transport" data-slot="transport">
      <Tip label={paused ? "Play" : "Pause"} keys={["Space", "K"]}>
        <Button size="icon" aria-label={paused ? "Play" : "Pause"} onClick={player.toggle}>
          {paused ? <PlayIcon className="fill-current" /> : <PauseIcon className="fill-current" />}
        </Button>
      </Tip>
      <span className="mr-1 ml-3.5 type-counter whitespace-nowrap" data-slot="time">
        <b className="font-medium">{clock(nowMs)}</b>
        <span className="mx-1 text-muted-foreground">/</span>
        <span className="text-muted-foreground">{durationClock(durationMs)}</span>
      </span>
      {onCopyMoment && (
        <Tip label={momentRef ? `Copy ${momentRef}` : "Copy moment ref"} keys={["⇧", "C"]}>
          <Button variant="ghost" size="icon-sm" aria-label="Copy moment ref" className={cn(KEY_BUTTON, "mr-1")} onClick={copyMoment}>
            {copiedMoment ? <CheckIcon className="text-success" /> : <CopyIcon />}
          </Button>
        </Tip>
      )}
      <span className="flex-1" />
      <StatLine stats={stats} className="v-stats mr-3" />
      <Tip label={view.captions ? "Hide captions" : "Show captions"} keys={["C"]}>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Captions"
          aria-pressed={view.captions}
          className={KEY_BUTTON}
          onClick={view.toggleCaptions}
        >
          <CaptionsIcon />
        </Button>
      </Tip>
      <SpeedMenu rate={rate} onRate={player.changeRate} />
      <Tip label={!hasAudio ? "No audio" : silent ? "Unmute" : "Mute"} keys={hasAudio ? ["M"] : []}>
        <Button
          variant="ghost"
          size="icon"
          aria-label={silent ? "Unmute" : "Mute"}
          aria-disabled={!hasAudio || undefined}
          className={cn(KEY_BUTTON, !hasAudio && "opacity-50")}
          onClick={() => hasAudio && player.toggleMute()}
        >
          {silent ? <VolumeXIcon /> : <Volume2Icon />}
        </Button>
      </Tip>
      <Slider
        aria-label="Volume"
        className="v-volume mr-2 ml-0.5 shrink-0 data-horizontal:w-14"
        min={0}
        max={100}
        step={5}
        disabled={!hasAudio}
        value={[silent ? 0 : Math.round(volume * 100)]}
        onValueChange={(v) => player.changeVolume((Array.isArray(v) ? v[0]! : v) / 100)}
      />
      <span className="mx-1.5 h-5 w-px shrink-0 bg-border" />
      <div role="radiogroup" aria-label="Tape size" className="flex gap-0.5" onKeyDown={radioKeys(view)}>
        {SIZE_BUTTONS.map((b) => (
          <Tip key={b.size} label={b.label} keys={b.keys}>
            <Button
              variant="ghost"
              size="icon"
              role="radio"
              aria-label={b.label}
              aria-checked={view.tape === b.size}
              tabIndex={view.tape === b.size ? 0 : -1}
              className={KEY_BUTTON}
              onClick={() => view.setTape(b.size)}
            >
              {b.icon}
            </Button>
          </Tip>
        ))}
      </div>
      <span className="mx-1.5 h-5 w-px shrink-0 bg-border" />
      <Tip label={view.panel ? "Hide side panel" : "Show side panel"} keys={["P"]}>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Side panel"
          aria-pressed={view.panel}
          className={KEY_BUTTON}
          onClick={view.togglePanel}
        >
          <PanelRightIcon />
        </Button>
      </Tip>
      {!full && (
        <Tip label="Theater mode" keys={["T"]}>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Theater mode"
            aria-pressed={view.mode === "theater"}
            className={KEY_BUTTON}
            onClick={view.toggleTheater}
          >
            <RectangleHorizontalIcon />
          </Button>
        </Tip>
      )}
      <Tip label={full ? "Exit full screen" : "Full screen"} keys={["F"]}>
        <Button
          variant="ghost"
          size="icon"
          aria-label={full ? "Exit full screen" : "Full screen"}
          aria-pressed={full}
          className={KEY_BUTTON}
          onClick={view.toggleFull}
        >
          {full ? <MinimizeIcon /> : <MaximizeIcon />}
        </Button>
      </Tip>
    </div>
  );
}

function SpeedMenu({ rate, onRate }: { rate: number; onRate: (rate: number) => void }) {
  // After a pick with the mouse or touch, the focus the menu hands back (to its button, or the next control when it
  // can't) is dropped at once, so Space plays instead of pressing that button. A press
  // of the user's own in the meantime ends this: focus they move (the volume slider) stays. A click outside the menu
  // returns no focus, and closing from the keyboard returns it to the button as usual.
  const stopDropping = useRef<(() => void) | null>(null);
  const dropFocus = () => {
    const el = document.activeElement;
    if (el instanceof HTMLElement && el.closest("[data-slot=transport]")) el.blur();
  };
  useEffect(() => () => stopDropping.current?.(), []);
  return (
    <DropdownMenu
      onOpenChange={(open, d) => {
        stopDropping.current?.();
        stopDropping.current = null;
        if (open || !d || d.source === "keyboard" || d.source === "virtual") return;
        const stop = () => {
          document.removeEventListener("focusin", dropFocus);
          document.removeEventListener("pointerdown", stop, true);
          if (stopDropping.current === stop) stopDropping.current = null;
        };
        document.addEventListener("focusin", dropFocus);
        document.addEventListener("pointerdown", stop, true);
        stopDropping.current = stop;
        dropFocus();
      }}
      onOpenChangeComplete={(open) => {
        const stop = stopDropping.current;
        if (open || !stop) return;
        // The menu closes without an exit animation, so this runs before focus comes back: stop a frame later.
        requestAnimationFrame(() => {
          if (stopDropping.current !== stop) return;
          dropFocus();
          stop();
        });
      }}
    >
      <Tooltip delay={400}>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button variant="ghost" size="sm" aria-label={`Playback speed ${rate}×`} className={cn(KEY_BUTTON, "h-8 px-2 type-tag")} />
              }
            />
          }
        >
          {rate}×
        </TooltipTrigger>
        <TooltipContent>
          Playback speed<Kbd>&lt;</Kbd>
          <Kbd>&gt;</Kbd>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="end"
        // A pick closes it at once: the speed already changed, and an exit animation would only hold focus in the menu.
        className="w-36 duration-150 ease-(--ease-out) data-closed:animate-none!"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="type-label">Speed</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={String(rate)} onValueChange={(v) => onRate(Number(v))}>
            {RATES.map((r) => (
              <DropdownMenuRadioItem key={r} value={String(r)} closeOnSelect className="type-code">
                {r}×
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Arrow keys move between the tape sizes, as in any radio group, instead of seeking the video. */
function radioKeys(view: View) {
  return (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (!by || e.shiftKey) return;
    e.preventDefault();
    const sizes = SIZE_BUTTONS.map((b) => b.size);
    const radios = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
    const from = radios.indexOf(document.activeElement as HTMLElement);
    const next = sizes[((from < 0 ? sizes.indexOf(view.tape) : from) + by + sizes.length) % sizes.length]!;
    view.setTape(next);
    radios[sizes.indexOf(next)]?.focus();
  };
}
