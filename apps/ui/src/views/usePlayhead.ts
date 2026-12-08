import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Keeps a playhead on the video's clock. `nowMs` comes from `timeupdate`, about 4 times a second, so a playhead
 * drawn from it steps. While the video plays, `write` runs every frame with the video's own time, straight to the
 * DOM, without a React render. `write` should set a transform (or scroll), never a layout property. A render while playing
 * writes the video's own time too: `nowMs` can be up to 250 ms behind it, which would step the playhead back.
 */
export function usePlayhead(write: (ms: number) => void, nowMs: number, playing: boolean, readNow: () => number) {
  const latest = useRef(write);
  useLayoutEffect(() => {
    latest.current = write;
    write(playing ? readNow() : nowMs);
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
