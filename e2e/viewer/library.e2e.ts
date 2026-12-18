// The library on fixture data: what each dataset shows, and the worst case at the narrowest phone width.
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";
import { overflow } from "./layout.ts";

describe("library", () => {
  test("lists the recordings, newest first", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await expect(screen.getByRole("heading", "Recordings")).toBeVisible();
    await expect(screen.getByRole("main").getByRole("link")).toHaveText([
      "Checkout fails on save",
      "Login redirect loop",
      "Search results flicker",
    ]);
  });

  test("search narrows the library to the matches", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", "Search recordings").fill("redirect");

    await expect(screen.getByRole("main").getByRole("link")).toHaveText(["Login redirect loop"]);
  });

  test("a search result shows and opens the moment that matched", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    await screen.getByRole("searchbox", "Search recordings").fill("nothing happens");
    await screen
      .getByText(/I click save and nothing happens/)
      .first()
      .waitFor();

    await screen.getByRole("link", "Checkout fails on save").tap();

    await expect(browser).toHaveURL("/r/k3x9demo?at=9000&data=demo");
  });

  test("a search with no match says so", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", "Search recordings").fill("zzzqqq");

    await expect(screen.getByText("No recordings match “zzzqqq”.")).toBeVisible();
    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(0);
  });

  test("Escape in the search brings the whole library back", async ({ app, screen }) => {
    await app.open("/?data=demo");
    const search = screen.getByRole("searchbox", "Search recordings");
    await search.fill("redirect");
    await screen.getByText("Matched by text.").waitFor();

    await search.press("Escape");

    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(3);
  });

  test("an empty library says how to record", async ({ app, screen }) => {
    await app.open("/?data=empty");

    await expect(screen.getByText("Nothing on tape yet")).toBeVisible();
    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(0);
  });

  test("lists a thousand recordings", async ({ app, screen }) => {
    const cards = screen.getByRole("main").getByRole("link");
    await app.open("/?data=huge");
    // React renders the whole list in one commit, which keeps a loaded machine busy past toHaveCount's 5 s: wait for
    // the list, under the action timeout, then count it.
    await cards.first().waitFor();

    await expect(cards).toHaveCount(1000);
  });

  test("a card opens its recording", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("link", "Login redirect loop").tap();

    await expect(browser).toHaveURL("/r/m2p7demo?data=demo");
    await expect(screen.getByRole("textbox", "Recording title")).toHaveValue("Login redirect loop");
  });

  test("the worst case fits a 320px screen", async ({ app, browser, screen }) => {
    await browser.setViewport({ width: 320, height: 700 });
    await app.open("/?data=worst");
    await screen.getByRole("main").getByRole("link").first().waitFor();

    // Every card stays inside main's padding, not only inside the viewport: a 300px card in a 280px column clips its border.
    const fit = await browser.evaluate(() => {
      const main = document.querySelector("main")!;
      const column = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight);
      return [...main.querySelectorAll("[data-slot=card]")].filter((c) => c.getBoundingClientRect().right > column + 0.5).length;
    });

    expect(fit).toBe(0);
    expect(await overflow(browser)).toBeLessThanOrEqual(0);
  });

  // A status badge beside the ref, a download error on the setup page, a screenshot's browser context: each pushed
  // Settings or text past a 320px screen before.
  // Each page with what shows once its data is in.
  const narrow = [
    ["/r/w3untitled", "input[aria-label='Recording title']"],
    ["/r/w2url", "input[aria-label='Recording title']"],
    ["/r/s4busy", "input[aria-label='Screenshot title']"],
    ["/r/s1wide", "[data-testid=screenshot-context-summary]"],
    ["/setup", "[data-model=vad]"],
    ["/settings", "[data-retention]"],
  ] as const;
  for (const [path, ready] of narrow) {
    test(`the worst case of ${path} fits a 320px screen`, async ({ app, browser }) => {
      await browser.setViewport({ width: 320, height: 700 });
      await app.open(`${path}?data=worst`);
      await browser.locator(ready).first().waitFor();

      expect(await overflow(browser)).toBeLessThanOrEqual(0);
      const settings = await browser.evaluate(() => document.querySelector("a[aria-label=Settings]")!.getBoundingClientRect().right);
      expect(settings).toBeLessThanOrEqual(320);
    });
  }

  test("Connect agent lists every agent", async ({ app, browser, screen }) => {
    await app.open("/connect?data=demo");

    const dialog = screen.getByRole("dialog", "Connect your agent");
    await expect(dialog.getByRole("tablist", "Agents").getByRole("tab")).toHaveText([
      /Claude Code/,
      /Claude Desktop/,
      /Codex/,
      /Cursor/,
      /Antigravity/,
      /VS Code/,
      /Other agents/,
    ]);
    // Each tab leads with the agent's logo.
    await expect(browser.locator("[role=tab] [data-agent-icon]")).toHaveCount(7);
    for (const id of ["claude-code", "claude-desktop", "codex", "cursor", "antigravity", "vscode", "other"]) {
      await expect(browser.locator(`[role=tab] [data-agent-icon="${id}"]`)).toBeVisible();
    }
    // The selected agent's logo takes its brand colour; the rest stay neutral.
    const color = (id: string) =>
      browser.evaluate((id) => getComputedStyle(document.querySelector(`[data-agent-icon="${id}"]`)!).color, id);
    expect(await color("claude-code")).toBe("rgb(217, 119, 87)");
    expect(await color("vscode")).not.toBe("rgb(0, 152, 255)");
  });

  test("Local AI titles offers the setup prompt", async ({ app, screen }) => {
    await app.open("/titles?data=demo");

    const dialog = screen.getByRole("dialog", "Local AI titles");
    await expect(dialog.getByRole("button", "Copy prompt")).toBeVisible();
    await expect(dialog).toContainText(/public weights only/i);
  });
});
