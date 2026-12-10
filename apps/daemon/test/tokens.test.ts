import { describe, expect, it } from "vitest";
import { estimateTokens, imageTokens } from "../src/core/tokens.ts";

describe("estimateTokens", () => {
  it("is zero for nothing and for whitespace", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens(" \n\t ")).toBe(0);
  });

  // The point of the fit: chars / 4 counts an overview's URLs, paths and timestamps far too cheaply.
  it("counts a timeline's symbols and digits dearer than prose", () => {
    const timeline = "[0:15] FETCH 200 GET https://lifecycle.polykit.studio/api/auth/session (12 ms)";
    const prose = "Start with get recording using the exact ref the user sent and read the voiceover first";
    expect(timeline.length).toBeLessThan(prose.length);
    expect(estimateTokens(timeline)).toBeGreaterThan(estimateTokens(prose));
  });

  it("reads Polish letters as letters", () => {
    expect(estimateTokens("Dodajmy tu gdzieś licznik tokenów")).toBe(estimateTokens("Dodajmy tu gdzies licznik tokenow"));
  });
});

describe("imageTokens", () => {
  it("counts a small picture at its own size", () => {
    expect(imageTokens(750, 100)).toBe(100);
  });

  it("counts a Retina window as get_recording sends it: 1080 tall, then 1568 on the long edge", () => {
    // 3024×1964 → 1663×1080 → 1568×1018
    expect(imageTokens(3024, 1964)).toBe(Math.ceil((1568 * ((1964 * 1568) / 3024)) / 750));
  });

  it("never enlarges a picture", () => {
    expect(imageTokens(10, 10)).toBe(1);
  });
});
