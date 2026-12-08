// The player (design in issue #9): no native controls; play and pause by button, click and keys; the TapeStrip is the seek bar.
// Keys must keep reaching the player right after a click on any control (as in WKWebView, where a click takes no focus),
// and must never fire while a text field has focus.
import type { Browser } from "@e2e-dev/web";
import { expect } from "e2e";
import { refBase, stored } from "./page.ts";
import { blur, clockOf, layout, near, player, videoReady } from "./player.ts";
import { describe, test } from "./test.ts";

/** Waits until the video plays and its time has moved. */
async function playing(browser: Browser) {
  await expect.poll(async () => (await player(browser)).paused).toBe(false);
  await expect.poll(async () => (await player(browser)).t).toBeGreaterThan(0);
}

/** How many menus are open two frames from now: a pick must close the menu at once, with no exit animation. */
const menusInTwoFrames = (browser: Browser) =>
  browser.evaluate(
    () =>
      new Promise<number>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done(document.querySelectorAll("[role=menu]").length))),
      ),
  );

const speedButton = /^Playback speed/;

describe("player", () => {
  test.beforeEach(async ({ app, browser, recording }) => {
    await app.open(`/r/${recording}`);
    if (!(await videoReady(browser))) throw new Error("the video did not load");
  });

  test("loads the video without native controls, paused", async ({ browser }) => {
    const state = await player(browser);

    expect(state).toMatchObject({ controls: false, paused: true });
    expect(state.duration).toBeCloseTo(30, 0);
  });

  test("the Play button plays the video", async ({ browser, screen }) => {
    await screen.getByRole("button", "Play").tap();

    await expect(screen.getByRole("button", "Pause")).toBeVisible();
    await expect.poll(async () => (await player(browser)).t).toBeGreaterThan(0.2);
    expect((await player(browser)).paused).toBe(false);
  });

  test("the playhead moves every frame while playing", async ({ browser, screen }) => {
    await screen.getByRole("button", "Play").tap();
    await playing(browser);

    // Driven by timeupdate it would step about four times a second; 12 frames must show at least 8 positions.
    const heads = await browser.evaluate(
      () =>
        new Promise<number[]>((done) => {
          const head = document.querySelector("[data-slot=playhead-time]")!.parentElement!;
          const xs: number[] = [];
          const tick = () => {
            xs.push(head.getBoundingClientRect().left);
            if (xs.length < 12) requestAnimationFrame(tick);
            else done(xs);
          };
          requestAnimationFrame(tick);
        }),
    );

    expect(new Set(heads).size).toBeGreaterThanOrEqual(8);
  });

  test("Space pauses a playing video", async ({ browser, screen }) => {
    await screen.getByRole("button", "Play").tap();
    await playing(browser);

    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(true);
  });

  test("Space plays right after clicking a transport button", async ({ browser, screen }) => {
    const captions = screen.getByRole("button", "Captions");
    await captions.tap();
    await screen.getByRole("button", "Captions", { pressed: false }).waitFor();

    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
    await expect(captions).toHaveAttribute("aria-pressed", "false");
  });

  test("K pauses a playing video", async ({ browser, screen }) => {
    await screen.getByRole("button", "Play").tap();
    await playing(browser);

    await browser.keyboard.press("k");

    await expect.poll(async () => (await player(browser)).paused).toBe(true);
  });

  test("K plays a paused video", async ({ browser }) => {
    await blur(browser);

    await browser.keyboard.press("k");

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
  });

  test("clicking the video plays it", async ({ browser }) => {
    await browser.locator("video").tap();

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
  });

  test("clicking a playing video pauses it", async ({ browser }) => {
    const video = browser.locator("video");
    await video.tap();
    await expect.poll(async () => (await player(browser)).paused).toBe(false);

    await video.tap();

    await expect.poll(async () => (await player(browser)).paused).toBe(true);
  });

  test("clicking the TapeStrip seeks the video and the time readout", async ({ browser, screen }) => {
    const half = (await player(browser)).duration / 2;

    await screen.getByRole("slider", "Tape position").tap();

    await expect.poll(async () => near((await player(browser)).t, half)).toBe(true);
    const state = await player(browser);
    expect(state.time?.startsWith(clockOf(state.t))).toBe(true);
  });

  test("→ on the focused TapeStrip steps 5 s once", async ({ browser, screen }) => {
    await screen.getByRole("slider", "Tape position").tap();
    await expect.poll(async () => (await player(browser)).focus).toBe("Tape position");
    const from = (await player(browser)).t;

    // The strip's own arrow handler steps; the page's global one must not step again.
    await browser.keyboard.press("ArrowRight");

    await expect.poll(async () => near((await player(browser)).t - from, 5)).toBe(true);
  });

  test("End jumps to the end and Home to the start", async ({ browser }) => {
    await blur(browser);
    const { duration } = await player(browser);
    await browser.keyboard.press("End");
    await expect.poll(async () => Math.abs((await player(browser)).t - duration)).toBeLessThan(0.5);

    await browser.keyboard.press("Home");

    await expect.poll(async () => (await player(browser)).t).toBe(0);
  });

  test("→ steps 5 s, L 10 s forward and J 10 s back", async ({ browser }) => {
    await blur(browser);

    await browser.keyboard.press("ArrowRight");
    await expect.poll(async () => near((await player(browser)).t, 5)).toBe(true);
    await browser.keyboard.press("l");
    await expect.poll(async () => near((await player(browser)).t, 15)).toBe(true);
    await browser.keyboard.press("j");

    await expect.poll(async () => near((await player(browser)).t, 5)).toBe(true);
  });

  test("→ steps 5 s right after clicking an event row", async ({ browser }) => {
    // Clicking a row seeks there and takes no focus (as in WebKit), so the arrows still step.
    await browser.locator("[data-event='tab'] button").filter({ hasText: "Switched to" }).first().tap();
    await expect.poll(async () => (await player(browser)).t).toBeGreaterThan(1);
    const from = (await player(browser)).t;

    await browser.keyboard.press("ArrowRight");

    await expect.poll(async () => near((await player(browser)).t - from, 5)).toBe(true);
  });

  test("Space plays right after clicking an event row", async ({ browser }) => {
    await browser.locator("[data-event='tab'] button").filter({ hasText: "Switched to" }).first().tap();
    await expect.poll(async () => (await player(browser)).t).toBeGreaterThan(1);

    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
  });

  test("Copy ref copies the recording's tape:// ref, and Space still plays right after", async ({
    browser,
    recording,
    request,
    screen,
  }) => {
    const { ref } = await stored(request, recording);
    await screen.getByRole("button", /^Copy ref/).tap();

    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
    expect(await browser.evaluate(() => navigator.clipboard.readText())).toBe(ref);
  });

  test("Shift+C copies a tape:// ref to the moment at the playhead", async ({ browser, recording, request }) => {
    const { ref } = await stored(request, recording);
    await blur(browser);
    await browser.keyboard.press("ArrowRight"); // 0:05
    await expect.poll(async () => near((await player(browser)).t, 5)).toBe(true);

    await browser.keyboard.press("Shift+C");

    await expect.poll(() => browser.evaluate(() => navigator.clipboard.readText())).toBe(`${refBase(ref)}/@0:05`);
    // Shift+C is not C: the captions stay on.
    await expect(browser.locator("button[aria-label=Captions]")).toHaveAttribute("aria-pressed", "true");
  });

  test("the Copy moment button copies a tape:// ref to the playhead", async ({ browser, recording, request, screen }) => {
    const { ref } = await stored(request, recording);
    await blur(browser);
    await browser.keyboard.press("l"); // 0:10
    await expect.poll(async () => near((await player(browser)).t, 10)).toBe(true);

    await screen.getByRole("button", "Copy moment ref").tap();

    await expect.poll(() => browser.evaluate(() => navigator.clipboard.readText())).toBe(`${refBase(ref)}/@0:10`);
  });

  test("clicking Play while editing the title saves the title", async ({ browser, recording, request, screen }) => {
    await screen.getByRole("textbox", "Recording title").tap();
    await browser.keyboard.press("ControlOrMeta+A");
    await browser.keyboard.type("Player check");

    await screen.getByRole("button", "Play").tap();

    await expect
      .poll(async () => ((await (await request.get(`/api/recordings/${recording}`)).json()) as { title?: string }).title)
      .toBe("Player check");
  });

  test("Space pauses right after clicking Play from the title field", async ({ browser, screen }) => {
    await screen.getByRole("textbox", "Recording title").tap();
    await browser.keyboard.press("ControlOrMeta+A");
    await browser.keyboard.type("Player check");
    await screen.getByRole("button", "Play").tap();
    await expect.poll(async () => (await player(browser)).paused).toBe(false);

    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(true);
  });

  test("M mutes while the volume slider has focus", async ({ browser, screen }) => {
    // The slider keeps focus after a click; the player's letter keys must still work there.
    await screen.getByRole("slider", "Volume").focus();
    await expect.poll(async () => (await player(browser)).focus).toBe("Volume");

    await browser.keyboard.press("m");

    await expect.poll(async () => (await player(browser)).muted).toBe(true);
  });

  test("each arrow on the volume slider steps from the volume the last one set", async ({ browser, screen }) => {
    await screen.getByRole("slider", "Volume").focus();
    await expect.poll(async () => (await player(browser)).focus).toBe("Volume");

    // Two presses with no task between them, so the video's volumechange event (a task of its own) has not run for the
    // first when the second lands: the slider must show the new volume at once, not when that event arrives. Pressed
    // a click or key apart, the second could otherwise start again from the old volume.
    const volume = await browser.evaluate(async () => {
      const slider = document.activeElement!;
      const press = async () => {
        slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
        slider.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true, cancelable: true }));
        await Promise.resolve();
      };
      await press();
      await press();
      return document.querySelector("video")!.volume;
    });

    expect(volume).toBeCloseTo(0.9, 2);
  });

  test("M unmutes a muted video", async ({ browser }) => {
    await blur(browser);
    await browser.keyboard.press("m");
    await expect.poll(async () => (await player(browser)).muted).toBe(true);

    await browser.keyboard.press("m");

    await expect.poll(async () => (await player(browser)).muted).toBe(false);
  });

  test("↓ lowers the volume by 10%", async ({ browser }) => {
    await blur(browser);

    await browser.keyboard.press("ArrowDown");

    await expect.poll(async () => (await player(browser)).volume).toBeCloseTo(0.9, 2);
  });

  test("↑ raises the volume by 10%", async ({ browser }) => {
    await blur(browser);
    await browser.keyboard.press("ArrowDown");
    await expect.poll(async () => (await player(browser)).volume).toBeCloseTo(0.9, 2);

    await browser.keyboard.press("ArrowUp");

    await expect.poll(async () => (await player(browser)).volume).toBeCloseTo(1, 2);
  });

  test("> steps the speed up to 1.5× and 2×", async ({ browser }) => {
    await blur(browser);
    await browser.keyboard.press(">");
    await expect.poll(async () => (await player(browser)).rate).toBe(1.5);

    await browser.keyboard.press(">");

    await expect.poll(async () => (await player(browser)).rate).toBe(2);
  });

  test("< steps the speed down", async ({ browser }) => {
    await blur(browser);
    await browser.keyboard.press(">");
    await expect.poll(async () => (await player(browser)).rate).toBe(1.5);

    await browser.keyboard.press("<");

    await expect.poll(async () => (await player(browser)).rate).toBe(1);
  });

  test("the speed menu sets 2× and closes", async ({ browser, screen }) => {
    await screen.getByRole("button", speedButton).tap();

    await screen.getByRole("menuitemradio", "2×").tap();

    await expect.poll(async () => (await player(browser)).rate).toBe(2);
    await expect(screen.getByRole("menu")).toBeHidden({ timeout: 2000 });
  });

  test("Space plays right after picking a speed in the menu", async ({ browser, screen }) => {
    // Picking with the mouse leaves no focus on the speed button, so Space plays instead of reopening the menu.
    await screen.getByRole("button", speedButton).tap();
    await screen.getByRole("menuitemradio", "1×").tap();

    // At once, while the menu may still be closing.
    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
    await expect(screen.getByRole("menu")).toHaveCount(0);
  });

  test("the speed menu closes at once after a pick", async ({ browser, screen }) => {
    await screen.getByRole("button", speedButton).tap();

    await screen.getByRole("menuitemradio", "1.5×").tap();

    expect(await menusInTwoFrames(browser)).toBe(0);
  });

  test("a tooltip opens after the pointer rests, not at once", async ({ browser, screen }) => {
    await browser.mouse.move(0, 0);
    const mute = screen.getByRole("button", /^(Mute|Unmute)$/);
    const box = await mute.boundingBox();
    if (!box) throw new Error("the Mute button has no box");
    // From the moment the pointer enters the button, the page notes when a tooltip first shows.
    await browser.evaluate(() => {
      const w = window as unknown as { __enter?: number; __tip?: number };
      const button = [...document.querySelectorAll("button")].find((b) => /^(Mute|Unmute)$/.test(b.getAttribute("aria-label") ?? ""))!;
      button.addEventListener("pointerenter", () => (w.__enter ??= performance.now()), { once: true });
      const watch = () => {
        const shown = [...document.querySelectorAll("[data-slot=tooltip-content]")].some(
          (t) => t.getClientRects().length > 0 && getComputedStyle(t).visibility !== "hidden",
        );
        if (shown && w.__enter !== undefined) w.__tip = performance.now();
        else requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
      return null;
    });

    await browser.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

    const wait = await expect
      .poll(() =>
        browser.evaluate(() => {
          const w = window as unknown as { __enter?: number; __tip?: number };
          return w.__tip === undefined || w.__enter === undefined ? null : w.__tip - w.__enter;
        }),
      )
      .not.toBeNull()
      .then(() =>
        browser.evaluate(() => {
          const w = window as unknown as { __enter: number; __tip: number };
          return w.__tip - w.__enter;
        }),
      );
    // The journey saw nothing 150 ms in and the tooltip 750 ms in.
    expect(wait).toBeGreaterThan(150);
    expect(wait).toBeLessThan(750);
  });

  test("the volume slider keeps focus when clicked right after picking a speed", async ({ browser, screen }) => {
    await screen.getByRole("button", speedButton).tap();
    await screen.getByRole("menuitemradio", "1×").tap();
    await browser.locator(".v-volume").tap();
    await expect.poll(async () => (await player(browser)).focus).toBe("Volume");
    const before = await player(browser);

    // Arrows on the focused slider change the volume, not the time.
    await browser.keyboard.press("ArrowLeft");

    await expect.poll(async () => (await player(browser)).volume).toBeLessThan(before.volume);
    expect((await player(browser)).t).toBe(before.t);
  });

  test("Space plays after closing the speed menu by clicking the picture", async ({ browser, screen }) => {
    await screen.getByRole("button", speedButton).tap();
    await screen.getByRole("menu").waitFor();
    await browser.locator("video").tap();
    await screen.getByRole("menu").waitFor({ state: "hidden" });

    await browser.keyboard.press("Space");

    await expect.poll(async () => (await player(browser)).paused).toBe(false);
    await expect(screen.getByRole("menu")).toHaveCount(0);
  });

  test("closing the speed menu with Esc returns focus to its button", async ({ browser, screen }) => {
    await screen.getByRole("button", speedButton).focus();
    await browser.keyboard.press("Enter");
    await screen.getByRole("menu").waitFor();

    await browser.keyboard.press("Escape");

    await screen.getByRole("menu").waitFor({ state: "hidden" });
    await expect.poll(async () => (await player(browser)).focus).toMatch(/^Playback speed/);
  });

  for (const hidden of [false, true]) {
    const name = hidden
      ? "the side panel shows the current event when it opens again mid-play"
      : "while playing, the side panel scrolls to keep the current event in view";
    test(name, async ({ browser, screen }) => {
      // Short enough that the panel scrolls: the last tab switch (0:14) starts below its fold.
      await browser.setViewport({ width: 1440, height: 420 });
      const lastTabInView = () =>
        browser.evaluate(() => {
          const box = document.querySelector(".v-panel [role=tabpanel]")!.getBoundingClientRect();
          const row = [...document.querySelectorAll(".v-panel [data-event=tab]")].at(-1)!.getBoundingClientRect();
          return row.top >= box.top && row.bottom <= box.bottom;
        });
      await browser.locator(".v-panel [data-event=tab]").last().waitFor();
      expect(await lastTabInView()).toBe(false);

      // From the start, so only following the playhead can bring that row in; at 2× it gets there in about 7 s.
      await browser.evaluate(() => {
        document.querySelector("video")!.playbackRate = 2;
        return null;
      });
      await screen.getByRole("button", "Play").tap();
      if (hidden) {
        await browser.keyboard.press("p");
        await expect.poll(async () => (await layout(browser)).panel).toBe(false);
      }

      // The viewer's own clock, not the video's: the current event moves with it, so 0:15 means 0:14's row is current.
      const shown = async () => {
        const [m, s] = ((await player(browser)).time ?? "0:00").split("/")[0]!.split(":").map(Number);
        return m! * 60 + s!;
      };
      await expect.poll(shown, { timeout: 12_000 }).toBeGreaterThanOrEqual(15);
      if (hidden) {
        // No event after 0:14: only opening the panel can bring that row in now.
        await browser.keyboard.press("p");
        await expect.poll(async () => (await layout(browser)).panel).toBe(true);
      }
      await expect.poll(lastTabInView).toBe(true);
    });
  }

  for (const [field, name] of [
    ["filter", "Filter events"],
    ["title", "Recording title"],
  ] as const) {
    test(`shortcuts are ignored while the ${field} has focus`, async ({ browser, screen }) => {
      const box = screen.getByRole("textbox", name);
      await box.tap();
      const before = await player(browser);

      await browser.keyboard.type("km ");

      const after = await player(browser);
      expect({ paused: after.paused, muted: after.muted }).toEqual({ paused: before.paused, muted: before.muted });
      await expect(box).toHaveValue(/km /);
    });
  }
});
