import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

const GITHUB = "https://github.com/hubertbodek/tape";

describe("landing page", () => {
  test.beforeEach(async ({ app }) => {
    await app.open("/");
  });

  test("says what Tape does", async ({ browser, screen }) => {
    await expect(browser).toHaveTitle("Tape: screen recordings your coding agent can read");
    await expect(screen.getByText(/Record your screen and talk through the bug\./)).toBeVisible();
  });

  test("sends people to the repository", async ({ screen }) => {
    const main = screen.getByRole("main");

    await expect(main.getByRole("link", "Get Tape on GitHub")).toHaveAttribute("href", `${GITHUB}#setup`);
    await expect(main.getByRole("link", "Source on GitHub")).toHaveAttribute("href", GITHUB);
  });

  test("with reduced motion the loop shows its last step", async ({ screen }) => {
    await expect(
      screen.getByText("Paste the link to your agent. It reads the recording over MCP and pulls only what it needs."),
    ).toBeVisible();
  });

  test("its share image is served", async ({ app, browser, request }) => {
    const image = await browser.evaluate(() => document.querySelector<HTMLMetaElement>("meta[property='og:image']")?.content ?? null);
    if (!image) throw new Error("the page has no og:image");

    // The page names the published URL; the build serves the same file from its root.
    const response = await request.get(`${app.baseUrl}${new URL(image).pathname.replace(/^\/tape/, "")}`);

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("image/png");
  });

  test("fits a 320px screen", async ({ browser, screen }) => {
    await browser.setViewport({ width: 320, height: 700 });
    await screen.getByRole("link", "Source on GitHub").waitFor();

    const overflow = await browser.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("looks as designed", async ({ screen }) => {
    await screen.getByRole("link", "Source on GitHub").waitFor();

    await expect(screen).toHaveScreenshot("landing.png");
  });
});
