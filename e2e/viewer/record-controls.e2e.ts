// Restart and Discard next to Stop in the Tape window's header, against a stand-in for the Swift bridge that keeps
// every message the page posts. The `worst` dataset has a recording running. What the app then does with the
// message (stopping the capture, the Trash, starting again) is a human step.
import type { Browser } from "@e2e-dev/web";
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

/** The Tape window's bridge, in an app build that lists `features` (or an older one, with `features` left out). */
function bridge(features: string[] | null) {
  const w = window as unknown as Record<string, unknown>;
  const posted: unknown[] = [];
  w.__posted = posted;
  w.tapeNative = Object.freeze(features ? { version: "e2e", features } : { version: "e2e" });
  w.webkit = { messageHandlers: { tape: { postMessage: (m: unknown) => posted.push(m) } } };
}

/** What the page asked the app to do, without the header's `titlebar` reports. */
const posted = (browser: Browser) =>
  browser.evaluate(() => (window as unknown as { __posted: { type: string }[] }).__posted.filter((m) => m.type !== "titlebar"));

describe("recording controls", () => {
  test("Restart asks the app to restart the recording", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge, ["discardRecording", "restartRecording"]);
    await app.open("/?data=worst");

    await screen.getByRole("button", "Restart recording").tap();

    await expect.poll(() => posted(browser)).toEqual([{ type: "restartRecording" }]);
  });

  test("Discard asks the app to discard the recording", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge, ["discardRecording", "restartRecording"]);
    await app.open("/?data=worst");

    await screen.getByRole("button", "Discard recording").tap();

    await expect.poll(() => posted(browser)).toEqual([{ type: "discardRecording" }]);
  });

  test("an app build without them shows Stop alone", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge, null);
    await app.open("/?data=worst");

    await screen.getByRole("button", /Stop/).waitFor();

    await expect(screen.getByRole("button", "Restart recording")).toHaveCount(0);
    await expect(screen.getByRole("button", "Discard recording")).toHaveCount(0);
  });

  test("nothing recording shows Record alone", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge, ["discardRecording", "restartRecording"]);
    await app.open("/?data=demo");

    await screen.getByRole("button", /Record/).waitFor();

    await expect(screen.getByRole("button", "Restart recording")).toHaveCount(0);
    await expect(screen.getByRole("button", "Discard recording")).toHaveCount(0);
  });
});
