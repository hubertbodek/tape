import { describe, expect, it } from "vitest";
import { extractFrame, overviewGrid, probe } from "../src/core/media.ts";
import { jpegSize, silentVideo } from "./helpers.ts";

describe("media", () => {
  it("probes, extracts sized and cropped frames, and builds an overview grid", async () => {
    const video = silentVideo();
    const info = await probe(video);
    expect(info).toMatchObject({ width: 1920, height: 1080, hasAudio: false });
    expect(info.durationMs).toBeGreaterThan(3900);

    expect(jpegSize(await extractFrame(video, 1000, { size: "small" }))).toEqual({ width: 640, height: 360 });
    expect(jpegSize(await extractFrame(video, 1000, { size: "full" }))).toEqual({ width: 1920, height: 1080 });
    // Top-right quarter at full resolution: 960×540, under the 720p cap so not scaled.
    expect(jpegSize(await extractFrame(video, 1000, { size: "medium", region: { x: 0.5, y: 0, w: 0.5, h: 0.5 } }))).toEqual({
      width: 960,
      height: 540,
    });
    // Past the end clamps to the last frame instead of failing.
    expect((await extractFrame(video, 60_000, { size: "small", durationMs: info.durationMs })).length).toBeGreaterThan(1000);
    // A container that reports a longer duration than its video stream (audio outlasting the picture) still gives a
    // frame: ffmpeg fails on a seek past the last frame, and extractFrame steps back.
    expect((await extractFrame(video, 60_000, { size: "small", durationMs: info.durationMs + 400 })).length).toBeGreaterThan(1000);

    const grid = await overviewGrid(video, info.durationMs);
    expect(grid.times).toHaveLength(12);
    const size = jpegSize(grid.image);
    expect(size.height).toBe((270 + 8) * 3);
    expect(size.width).toBe((480 + 8) * 4);
  });
});
