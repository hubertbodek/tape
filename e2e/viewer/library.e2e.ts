// The library on fixture data: what each dataset shows, and the worst case at the narrowest phone width.
import { describe, test } from "@e2e-dev/web";
import { expect, type Screen } from "e2e";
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

  test("search narrows the library to the matches", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", "Search recordings").fill("redirect");

    await expect(browser.locator("[data-result]")).toHaveCount(1);
    await expect(browser.locator("[data-result]")).toContainText("Login redirect loop");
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

// Search on the demo recording: a save that fails twice at 0:10 (a request, then a console error) and a terminal on
// screen. Each hit is its own row with its own ref.
describe("library search", () => {
  const SEARCH = "Search recordings";
  const hitsOf = (screen: Screen, title: string) => screen.getByRole("list", `Matches in ${title}`).getByRole("listitem");

  test("lists each hit with its time, source and exact anchor", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", SEARCH).fill("500");

    await expect(hitsOf(screen, "Checkout fails on save")).toHaveText([
      /^0:10\s*Fetch\s*POST shop\.example\.com\/api\/save → 500\s*#4/,
      /^0:10\s*Error\s*Save failed: 500\s*#5/,
    ]);
    await expect(screen.getByRole("button", "Copy tape://1#4")).toBeVisible();
    await expect(screen.getByRole("button", "Copy tape://1#5")).toBeVisible();
  });

  test("text on screen links to its moment", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", SEARCH).fill("ECONNREFUSED");

    await expect(hitsOf(screen, "Checkout fails on save")).toHaveText([
      /^0:11\s*Screen\s*Error: connect ECONNREFUSED 127\.0\.0\.1:5432\s*@0:11/,
    ]);
    await expect(screen.getByRole("button", "Copy tape://1/@0:11")).toBeVisible();
  });

  test("a hit opens the recording with its event expanded", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    await screen.getByRole("searchbox", SEARCH).fill("500");

    await hitsOf(screen, "Checkout fails on save")
      .getByRole("link", /Save failed: 500/)
      .tap();

    await expect(browser).toHaveURL("/r/k3x9demo?event=5&data=demo");
    await expect(
      browser.locator("[data-event='console']").filter({ hasText: "Save failed: 500" }).getByRole("button").first(),
    ).toHaveAttribute("aria-expanded", "true");
  });

  test("Copy on a hit copies its exact ref", async ({ app, browser, screen }) => {
    // The viewer suite has no clipboard permission: keep what the page writes.
    await browser.addInitScript(() => {
      navigator.clipboard.writeText = async (text: string) => {
        (window as unknown as { copied: string }).copied = text;
      };
    });
    await app.open("/?data=demo");
    await screen.getByRole("searchbox", SEARCH).fill("500");

    await screen.getByRole("button", "Copy tape://1#4").tap();

    await expect.poll(() => browser.evaluate(() => (window as unknown as { copied?: string }).copied ?? null)).toBe("tape://1#4");
  });

  test("Enter opens the first hit", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    const search = screen.getByRole("searchbox", SEARCH);
    await search.fill("500");
    await screen.getByRole("button", "Copy tape://1#5").waitFor();

    await search.press("Enter");

    await expect(browser).toHaveURL("/r/k3x9demo?event=4&data=demo");
  });

  test("a title match links to the whole recording", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", SEARCH).fill("redirect");

    await expect(hitsOf(screen, "Login redirect loop")).toHaveText([/^Title\s*Login redirect loop\s*tape:\/\/2/]);
    await expect(hitsOf(screen, "Login redirect loop").getByRole("link")).toHaveAttribute("href", "/r/m2p7demo?data=demo");
  });

  test("shows three hits, then all of them", async ({ app, screen }) => {
    await app.open("/?data=demo");
    await screen.getByRole("searchbox", SEARCH).fill("save");
    await hitsOf(screen, "Checkout fails on save").nth(2).waitFor();

    await screen.getByRole("button", "Show all 6 matches").tap();

    await expect(hitsOf(screen, "Checkout fails on save")).toHaveCount(6);
  });

  test("a new query shows each recording's first hits again", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    const search = screen.getByRole("searchbox", SEARCH);
    await search.fill("save");
    await screen.getByRole("button", "Show all 6 matches").tap();
    await hitsOf(screen, "Checkout fails on save").nth(5).waitFor();

    await search.fill("sav");
    await expect(browser).toHaveURL("/?data=demo&q=sav");

    await expect(hitsOf(screen, "Checkout fails on save")).toHaveCount(3);
    await expect(screen.getByRole("button", "Show fewer")).toHaveCount(0);
  });

  test("says how many recordings match and shows the rest a page at a time", async ({ app, browser, screen }) => {
    await app.open("/?data=huge");
    const cards = browser.locator("[data-result]");
    // Recording 1, 10–19, 100–199 and 1000.
    await screen.getByRole("searchbox", SEARCH).fill("Recording 1");
    await cards.nth(49).waitFor();
    await expect(browser.locator("main [role=status]")).toHaveText("112 recordings match");
    await expect(screen.getByText("50 of 112 shown")).toBeVisible();

    await screen.getByRole("button", "Show more recordings").tap();
    await cards.nth(99).waitFor();
    await screen.getByRole("button", "Show more recordings").tap();

    await expect(cards).toHaveCount(112);
    await expect(screen.getByRole("button", "Show more recordings")).toHaveCount(0);
  });

  test("filters by kind before the first page of matches", async ({ app, browser, screen }) => {
    await app.open("/?data=huge");
    await screen.getByRole("searchbox", SEARCH).fill("Recording 1");
    await browser.locator("[data-result]").nth(49).waitFor();

    // The one screenshot is the oldest match, past the first 50.
    await screen.getByRole("group", "Show").getByRole("button", "Screenshots 1").tap();

    await expect(browser.locator("[data-result]")).toHaveText([/Recording 1000/]);
    await expect(browser.locator("main [role=status]")).toHaveText("1 screenshot matches");
  });

  test("a search with no match of the shown kind offers all kinds", async ({ app, browser, screen }) => {
    await app.open("/?data=huge");
    await screen.getByRole("group", "Show").getByRole("button", "Screenshots 1").tap();
    await screen.getByRole("searchbox", SEARCH).fill("Recording 999");
    await screen.getByText("No screenshots match “Recording 999”").waitFor();

    await screen.getByRole("button", "Show all kinds").tap();

    await expect(browser.locator("[data-result]")).toHaveText([/Recording 999/]);
    await expect(screen.getByRole("searchbox", SEARCH)).toHaveValue("Recording 999");
  });

  test("Back from a hit returns to the search at its scroll position", async ({ app, browser, screen }) => {
    await app.open("/?data=huge");
    await screen.getByRole("searchbox", SEARCH).fill("Recording 1");
    const row = screen.getByRole("list", "Matches in Recording 130").getByRole("link");
    // In view first, so the tap does not scroll: the position kept is the one read here.
    await row.hover();
    const y = await browser.evaluate(() => Math.round(window.scrollY));
    if (y <= 0) throw new Error("the results do not scroll at this height");
    await row.tap();
    await browser.locator("video, [data-event]").first().waitFor();

    await browser.evaluate(() => {
      history.back();
      return null;
    });

    await expect(screen.getByRole("searchbox", SEARCH)).toHaveValue("Recording 1");
    await expect.poll(() => browser.evaluate(() => Math.round(window.scrollY))).toBe(y);
  });

  test("Connect agent opens over the search and keeps it; the logo clears it", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    await screen.getByRole("searchbox", SEARCH).fill("redirect");
    await expect(browser).toHaveURL("/?data=demo&q=redirect");

    await screen.getByRole("button", "Connect agent").tap();
    await screen.getByRole("dialog", "Connect your agent").waitFor();
    await expect(browser).toHaveURL("/connect?q=redirect&data=demo");
    await screen.getByRole("dialog", "Connect your agent").press("Escape");

    await expect(browser).toHaveURL("/?q=redirect&data=demo");
    await expect(hitsOf(screen, "Login redirect loop")).toHaveCount(1);

    await screen.getByRole("link", "Tape, all recordings").tap();

    await expect(screen.getByRole("searchbox", SEARCH)).toHaveValue("");
    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(3);
  });

  test("typing keeps working when the browser refuses history calls", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    // WebKit (the Tape window) throws past 100 history calls in 30 s.
    await browser.evaluate(() => {
      history.replaceState = () => {
        throw new DOMException("Attempt to use history.replaceState() more than 100 times per 30 seconds", "SecurityError");
      };
      return null;
    });
    const search = screen.getByRole("searchbox", SEARCH);

    await search.fill("redirect");

    await expect(search).toHaveValue("redirect");
    await expect(hitsOf(screen, "Login redirect loop")).toHaveCount(1);
  });

  test("tells a screen reader how many recordings match", async ({ app, browser, screen }) => {
    await app.open("/?data=demo");
    const search = screen.getByRole("searchbox", SEARCH);
    const status = browser.locator("main [role=status]");

    await search.fill("redirect");
    await expect(status).toHaveText("1 recording matches");

    await search.fill("zzzqqq");
    await expect(status).toHaveText("No recordings match");
  });

  test("a search with no match offers to clear it", async ({ app, screen }) => {
    await app.open("/?data=demo");
    await screen.getByRole("searchbox", SEARCH).fill("zzzqqq");
    await screen.getByText("No matches for “zzzqqq”").waitFor();

    await screen.getByRole("button", "Clear search").tap();

    await expect(screen.getByRole("searchbox", SEARCH)).toHaveValue("");
    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(3);
  });

  test("Escape in the search brings the whole library back", async ({ app, screen }) => {
    await app.open("/?data=demo");
    const search = screen.getByRole("searchbox", SEARCH);
    await search.fill("redirect");
    await screen.getByText("Matched by text.").waitFor();

    await search.press("Escape");

    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(3);
  });

  test("a failed search keeps the query and offers Retry", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", SEARCH).fill("!busy");

    await expect(screen.getByText("Search failed: the search index is busy")).toBeVisible();
    await expect(screen.getByRole("button", "Retry")).toBeVisible();
    await expect(screen.getByRole("searchbox", SEARCH)).toHaveValue("!busy");
  });

  test("a search the daemon never answers says so in words", async ({ app, screen }) => {
    await app.open("/?data=demo");

    await screen.getByRole("searchbox", SEARCH).fill("!offline");

    await expect(screen.getByText("Search failed: Tape is not answering. Check that it is running, then retry.")).toBeVisible();
    await expect(screen.getByRole("button", "Retry")).toBeVisible();
    await expect(screen.getByRole("searchbox", SEARCH)).toHaveValue("!offline");
  });
});
