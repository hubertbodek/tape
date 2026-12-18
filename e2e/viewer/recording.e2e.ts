// A recording's page on fixture data. The video is missing on purpose (fixtures have no media): the player is covered
// against a real daemon in daemon/player.e2e.ts.
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";
import { overflow } from "./layout.ts";

/** Runs before the page's scripts: logs, every frame for ~3 s, where the side panel and its third row sit. */
function trackPositions() {
  const seen: { panel: number[]; row: number[] } = { panel: [], row: [] };
  (window as unknown as { __positions: typeof seen }).__positions = seen;
  let frames = 0;
  const tick = () => {
    const panel = document.querySelector("aside.v-panel");
    const row = document.querySelectorAll("[data-event]")[2];
    if (panel) seen.panel.push(Math.round(panel.getBoundingClientRect().top));
    if (row) seen.row.push(Math.round(row.getBoundingClientRect().top));
    if (++frames < 180) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

describe("recording", () => {
  // On a phone the panel sits under the player: it once dropped 232px when the controls mounted with the meta, and the
  // rows below a voiceover line moved when the transcript landed after the events.
  test("the panel and its rows hold still while the recording loads", async ({ app, browser }) => {
    await browser.setViewport({ width: 390, height: 844 });
    await browser.addInitScript(trackPositions);
    await app.open("/r/k3x9demo?data=demo");
    await browser.locator("[data-event]").nth(2).waitFor();

    await expect
      .poll(() => browser.evaluate(() => (window as unknown as { __positions: { panel: number[] } }).__positions.panel.length))
      .toBeGreaterThanOrEqual(120);
    const seen = await browser.evaluate(() => (window as unknown as { __positions: { panel: number[]; row: number[] } }).__positions);
    expect(new Set(seen.panel).size).toBe(1);
    expect(new Set(seen.row).size).toBe(1);
  });

  test("lists the recording's events", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");

    await expect(screen.getByRole("textbox", "Recording title")).toHaveValue("Checkout fails on save");
    // Six captured events and the two voiceover lines, on one timeline.
    await expect(browser.locator("[data-event]")).toHaveCount(8);
  });

  test("the filter keeps the events that match", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await browser.locator("[data-event]").first().waitFor();

    await screen.getByRole("textbox", "Filter events").fill("api/save");

    await expect(browser.locator("[data-event]")).toHaveCount(1);
    await expect(browser.locator("[data-event='network']")).toContainText("500");
  });

  test("the filter finds text read from the screen, with no event behind it", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await browser.locator("[data-event]").first().waitFor();
    // Unfiltered, keyframes are not rows.
    await expect(browser.locator("[data-event='screen']")).toHaveCount(0);

    await screen.getByRole("textbox", "Filter events").fill("econnrefused 127");

    await expect(browser.locator("[data-event]")).toHaveCount(1);
    await expect(browser.locator("[data-event='screen']")).toContainText("Error: connect ECONNREFUSED 127.0.0.1:5432");
    await expect(browser.locator("[data-event='screen']")).toContainText("0:11");
  });

  test("the Failed chip keeps failed requests and errors", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await browser.locator("[data-event]").first().waitFor();

    await screen.getByRole("button", "Failed 2").tap();

    await expect(screen.getByRole("button", "Failed 2")).toHaveAttribute("aria-pressed", "true");
    await expect(browser.locator("[data-event]")).toHaveCount(2);
  });

  test("the Failed chip counts the failures on the current tab that match the filter", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await browser.locator("[data-event]").first().waitFor();
    const chip = screen.getByRole("button", /^Failed \d+$/);

    await expect(chip).toHaveText("Failed 2");
    await screen.getByRole("tab", /^Network/).tap();
    await expect(chip).toHaveText("Failed 1");
    await screen.getByRole("tab", /^Console/).tap();
    await expect(chip).toHaveText("Failed 1");
    await screen.getByRole("tab", /^Timeline/).tap();
    await screen.getByRole("textbox", "Filter events").fill("api/save");
    await expect(chip).toHaveText("Failed 1");
  });

  test("Transcript ignores the Failed chip, so switching to it never empties the list", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await browser.locator("[data-event]").first().waitFor();
    await screen.getByRole("button", "Failed 2").tap();
    await expect(browser.locator("[data-event]")).toHaveCount(2);

    await screen.getByRole("tab", /^Transcript/).tap();

    await expect(browser.locator("[data-event='say']")).toHaveCount(2);
    await expect(screen.getByRole("button", /^Failed/)).toHaveCount(0);
    // Back on the timeline the chip is still on.
    await screen.getByRole("tab", /^Timeline/).tap();
    await expect(screen.getByRole("button", "Failed 2")).toHaveAttribute("aria-pressed", "true");
    await expect(browser.locator("[data-event]")).toHaveCount(2);
  });

  test("an expanded event shows its exact link with a button to copy it", async ({ app, browser }) => {
    await app.open("/r/k3x9demo?data=demo");
    // The 500 and the error it logs both read 0:10: only their links tell them apart.
    const request = browser.locator("[data-event='network']").filter({ hasText: "api/save" });
    const error = browser.locator("[data-event='console']").filter({ hasText: "Save failed" });

    await request.getByRole("button").first().tap();
    await error.getByRole("button").first().tap();

    await expect(request.getByText(/^tape:\/\/\d+#4$/)).toBeVisible();
    await expect(error.getByText(/^tape:\/\/\d+#5$/)).toBeVisible();
    await expect(request.getByRole("button", "Copy event link")).toBeVisible();
    await expect(error.getByRole("button", "Copy event link")).toBeVisible();
  });

  test("the worst case has no horizontal overflow at 320px", async ({ app, browser }) => {
    await browser.setViewport({ width: 320, height: 700 });
    await app.open("/r/w1long?data=worst");
    await browser.locator("[data-event]").first().waitFor();

    expect(await overflow(browser)).toBeLessThanOrEqual(0);
  });

  test("a click names its React component in the row, and its component stack and source file once opened", async ({ app, browser }) => {
    await app.open("/r/w1long?data=worst");
    const row = browser.locator("[data-event='click']").filter({ hasText: "Zapłać teraz" });

    // Opening it scrolls it into view: WebKit reads no text from rows that content-visibility skips.
    await row.getByRole("button").first().tap();

    await expect(row).toContainText("<SubmitPaymentButtonWithTermsAcceptanceConfirmation>");

    await expect(row).toContainText(
      "CheckoutLayoutWithStickyOrderSummaryAndPromotions > PaymentStepContainerForLoggedInAndGuestCustomers > PaymentForm > PaymentActions > SubmitPaymentButtonWithTermsAcceptanceConfirmation",
    );
    await expect(row).toContainText("payment/components/SubmitPaymentButtonWithTermsAcceptanceConfirmation.tsx:1428:17");
  });

  test("an opened click's component and source fit 320px", async ({ app, browser }) => {
    await app.open("/r/w1long?data=worst");
    const row = browser.locator("[data-event='click']").filter({ hasText: "Zapłać teraz" });
    // Opened first: at 320px the fixture switcher pinned to the bottom covers the row.
    await row.getByRole("button").first().tap();
    await browser.setViewport({ width: 320, height: 700 });
    // An attribute, not the text: WebKit reads no text from a row that content-visibility skips off screen.
    await expect(row.getByRole("button").first()).toHaveAttribute("aria-expanded", "true");

    expect(await overflow(browser)).toBeLessThanOrEqual(0);
  });

  test("a WebSocket row opens its messages with time, direction and how it closed", async ({ app, browser, screen }) => {
    await browser.setViewport({ width: 320, height: 700 });
    await app.open("/r/w1long?data=worst");
    await screen.getByRole("tab", /^Network/).tap();
    const socket = browser.locator("[data-event='network']").filter({ hasText: "realtime" });

    await socket.getByRole("button").first().tap();

    const messages = socket.getByRole("list", "Messages").getByRole("listitem");
    await expect(socket).toContainText("1,840 messages");
    await expect(socket).toContainText(/Messages \(1,840, 1,834 past the capture limit not kept\)/i); // the label is upper case
    await expect(messages).toHaveCount(9);
    await expect(messages.nth(1)).toHaveAttribute("data-dir", "out"); // connection_init, sent by the page
    await expect(messages.nth(1)).toContainText("0:03");
    await expect(messages.nth(5)).toContainText("[binary, 65536 B]");
    await expect(messages.nth(4)).toContainText("(cut, 48,213 B in all)");
    await expect(socket).toContainText("Closed 1011 internal error");
    expect(await overflow(browser)).toBeLessThanOrEqual(0);
  });

  test("an event stream still open at the end says so", async ({ app, browser, screen }) => {
    await app.open("/r/w1long?data=worst");
    await screen.getByRole("tab", /^Network/).tap();
    const stream = browser.locator("[data-event='network']").filter({ hasText: "notifications/stream" });

    await stream.getByRole("button").first().tap();

    await expect(stream.getByRole("list", "Messages").getByRole("listitem").nth(1)).toContainText("cart-updated");
    await expect(stream).toContainText("Still open when the recording stopped");
  });

  test("a long title stays on one line that never scrolls", async ({ app, browser, screen }) => {
    await app.open("/r/w1long?data=worst");
    await screen.getByRole("textbox", "Recording title").waitFor();

    const field = await browser.evaluate(() => {
      const el = document.querySelector<HTMLElement>("[aria-label='Recording title']")!;
      return { tag: el.tagName, scrolls: el.scrollHeight > el.clientHeight, ellipsis: getComputedStyle(el).textOverflow };
    });
    expect(field).toEqual({ tag: "INPUT", scrolls: false, ellipsis: "ellipsis" });
  });

  test("the pointer on a cut-off title shows the whole title", async ({ app, screen }) => {
    await app.open("/r/w1long?data=worst");

    await screen.getByRole("textbox", "Recording title").hover();

    await expect(screen.getByRole("tooltip")).toContainText("Safari vs Chrome (second attempt, slow)");
  });

  test("the recording's facts sit in the header, not next to the title", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await screen.getByRole("textbox", "Recording title").waitFor();

    await expect(browser.locator("header [data-slot=facts]")).toContainText("2880×1800");
    await expect(browser.locator(".v-title [data-slot=facts]")).toHaveCount(0);
  });

  test("an unknown recording says it is unavailable", async ({ app, screen }) => {
    await app.open("/r/nosuchrec?data=demo");

    await expect(screen.getByText("Recording unavailable")).toBeVisible();
    await expect(screen.getByText("recording nosuchrec not found")).toBeVisible();
  });

  test("an unknown address shows Page not found", async ({ app, browser, screen }) => {
    await app.open("/nowhere?data=demo");

    await expect(screen.getByText("Page not found")).toBeVisible();
    await expect(browser).toHaveTitle("Page not found · Tape");
  });
});
