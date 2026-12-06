import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Keeps a playhead on the video's clock. `nowMs` comes from `timeupdate`, about 4 times a second, so a playhead
 * drawn from it steps. While the video plays, `write` runs every frame with the video's own time, straight to the
 * DOM, without a React render. `write` should set a transform, never a layout property.
 */
export function usePlayhead(write: (ms: number) => void, nowMs: number, playing: boolean, readNow: () => number) {
  const latest = useRef(write);
  useLayoutEffect(() => {
    latest.current = write;
    write(nowMs);
  });
  useEffect(() => {
    if (!playing) return;
    let frame = requestAnimationFrame(function tick() {
      latest.current(readNow());
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, readNow]);
}
