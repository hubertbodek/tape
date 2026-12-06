// The viewer's own player controls on a bare <video>: play/pause, time, speed, mute and volume, full screen.
// The TapeStrip is the only scrubber. Keyboard shortcuts work across the whole viewer except while typing.
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactElement, type RefObject } from "react";
import { MaximizeIcon, MinimizeIcon, PauseIcon, PlayIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { clock } from "../format.ts";

const RATES = [1, 1.5, 2] as const;

/**
 * For buttons clicked between shortcuts: the press takes no focus, as WebKit already does, so Space plays instead of
 * pressing the last button clicked. Whatever had focus still loses it, so an edited title saves.
 */
export function noFocusOnPress(e: MouseEvent) {
  e.preventDefault();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

export type Player = ReturnType<typeof usePlayer>;

/** Player state mirrored from the video's own events, so it stays right whatever changed it. */
export function usePlayer(video: RefObject<HTMLVideoElement | null>, stage: RefObject<HTMLElement | null>) {
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const sync = () => setFullscreen(!!document.fullscreenElement && document.fullscreenElement === stage.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, [stage]);

  const videoProps = {
    onPlay: () => setPaused(false),
    onPause: () => setPaused(true),
    onVolumeChange: (e: { currentTarget: HTMLVideoElement }) => {
      setMuted(e.currentTarget.muted);
      setVolume(e.currentTarget.volume);
    },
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
  }, [video]);
  const changeVolume = useCallback(
    (to: number) => {
      const v = video.current;
      if (!v) return;
      v.volume = Math.min(1, Math.max(0, to));
      v.muted = v.volume === 0;
    },
    [video],
  );
  /** One step through 1×, 1.5×, 2×: `by` is +1 or -1, or 0 to cycle (the button). */
  const stepRate = useCallback(
    (by: -1 | 0 | 1) => {
      const v = video.current;
      if (!v) return;
      // From the element, not state: a second key press can land before the ratechange event has rendered.
      const at = Math.max(
        0,
        RATES.findIndex((r) => r === v.playbackRate),
      );
      const next = by === 0 ? (at + 1) % RATES.length : Math.min(RATES.length - 1, Math.max(0, at + by));
      v.playbackRate = RATES[next]!;
    },
    [video],
  );
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else stage.current?.requestFullscreen().catch(() => {});
  }, [stage]);

  return { paused, muted, volume, rate, fullscreen, videoProps, toggle, toggleMute, changeVolume, stepRate, toggleFullscreen };
}

/**
 * Space/K, ←/→ (5 s), J/L (10 s), M, F, and < / > for speed. Ignored while typing (title, filter), with a
 * modifier held (⌘L, ⌃F…), and for keys the focused control already handled, such as the TapeStrip's arrows.
 */
export function usePlayerKeys(enabled: boolean, player: Player, seekBy: (ms: number) => void) {
  // The latest handlers, so the listener is added once rather than on every timeupdate render.
  const latest = useRef({ player, seekBy });
  latest.current = { player, seekBy };
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const { player, seekBy } = latest.current;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t && (t.isContentEditable || t.closest("textarea, select, input:not([type=range], [type=checkbox], [type=radio])"))) return;
      // Space keeps its meaning on a button, link or tab focused from the keyboard (see noFocusOnPress for clicks),
      // and the arrows on the volume slider.
      const control = t?.closest("button, a[href], [role=tab], [role=menuitem]");
      const run: Record<string, () => void> = {
        k: player.toggle,
        j: () => seekBy(-10_000),
        l: () => seekBy(10_000),
        m: player.toggleMute,
        f: player.toggleFullscreen,
        "<": () => player.stepRate(-1),
        ">": () => player.stepRate(1),
      };
      if (!control) run[" "] = player.toggle;
      // Shift+arrows extend a text selection.
      if (!t?.closest("input") && !e.shiftKey) {
        run.ArrowLeft = () => seekBy(-5000);
        run.ArrowRight = () => seekBy(5000);
      }
      const name = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const action = run[name];
      if (!action) return;
      e.preventDefault();
      // Holding a key repeats a seek, never a toggle: a held F would flip full screen at key-repeat speed.
      if (e.repeat && !["j", "l", "ArrowLeft", "ArrowRight"].includes(name)) return;
      action();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

function Control({
  label,
  keys,
  container,
  children,
}: {
  label: string;
  keys: string[];
  container: Element | null;
  children: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} onMouseDown={noFocusOnPress} />
      {/* In full screen only the stage is drawn, so the tooltip has to live inside it. */}
      <TooltipContent container={container}>
        {label}
        {keys.map((k) => (
          <Kbd key={k}>{k}</Kbd>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

export function Transport({
  player,
  nowMs,
  durationMs,
  hasAudio,
  stage,
}: {
  player: Player;
  nowMs: number;
  durationMs: number;
  hasAudio: boolean;
  stage: RefObject<HTMLElement | null>;
}) {
  const { paused, muted, volume, rate, fullscreen } = player;
  const container = fullscreen ? stage.current : null;
  const silent = muted || volume === 0;
  return (
    <div className="flex items-center gap-1" data-slot="transport">
      <Control label={paused ? "Play" : "Pause"} keys={["K"]} container={container}>
        <Button size="icon-sm" aria-label={paused ? "Play" : "Pause"} onClick={player.toggle}>
          {paused ? <PlayIcon className="fill-current" /> : <PauseIcon className="fill-current" />}
        </Button>
      </Control>
      <span className="ml-2 type-code whitespace-nowrap tabular-nums" data-slot="time">
        {clock(nowMs)} <span className="text-muted-foreground">/ {clock(durationMs)}</span>
      </span>
      <span className="flex-1" />
      <Control label="Speed" keys={["<", ">"]} container={container}>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Playback speed ${rate}×`}
          className="min-w-10 type-code"
          onClick={() => player.stepRate(0)}
        >
          {rate}×
        </Button>
      </Control>
      <Control label={hasAudio ? (silent ? "Unmute" : "Mute") : "No audio"} keys={hasAudio ? ["M"] : []} container={container}>
        <Button variant="ghost" size="icon-sm" aria-label={silent ? "Unmute" : "Mute"} disabled={!hasAudio} onClick={player.toggleMute}>
          {silent || !hasAudio ? <VolumeXIcon /> : <Volume2Icon />}
        </Button>
      </Control>
      <input
        type="range"
        aria-label="Volume"
        min={0}
        max={1}
        step={0.05}
        disabled={!hasAudio}
        value={silent ? 0 : volume}
        onChange={(e) => player.changeVolume(Number(e.target.value))}
        className="mr-1 h-1 w-20 cursor-pointer accent-foreground disabled:cursor-default disabled:opacity-50 max-sm:hidden"
      />
      <Control label={fullscreen ? "Exit full screen" : "Full screen"} keys={["F"]} container={container}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={fullscreen ? "Exit full screen" : "Full screen"}
          disabled={!document.fullscreenEnabled}
          onClick={player.toggleFullscreen}
        >
          {fullscreen ? <MinimizeIcon /> : <MaximizeIcon />}
        </Button>
      </Control>
    </div>
  );
}
