// What Tape hides from agents, on fixture data: the demo recording has a token at 0:03 and an API key at 0:14
// (fixtures.ts demoRedactions). The masking itself is the daemon's (test/redact.test.ts); this covers the viewer's list.
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

const PAGE = "/r/k3x9demo?data=demo";

describe("redactions", () => {
  test("the header says how many regions are hidden, and the list shows each with its moment", async ({ app, browser, screen }) => {
    await app.open(PAGE);

    await screen.getByRole("button", "Redacted 2 regions").tap();

    await expect(browser.locator("[data-slot=redaction]")).toHaveCount(2);
    await expect(browser.locator("[data-slot=redaction]").first()).toContainText("0:03");
    await expect(browser.locator("[data-slot=redaction]").first()).toContainText("Token");
    await expect(browser.locator("[data-slot=redaction]").last()).toContainText("0:14");
    await expect(browser.locator("[data-slot=redaction]").last()).toContainText("API key");
  });

  test("turning one region off leaves the others hidden", async ({ app, screen }) => {
    await app.open(PAGE);
    await screen.getByRole("button", "Redacted 2 regions").tap();

    await screen.getByRole("checkbox", "Hide API key at 0:14").uncheck();

    await expect(screen.getByRole("button", "Redacted 1 region")).toBeVisible();
    await expect(screen.getByRole("checkbox", "Hide API key at 0:14")).not.toBeChecked();
    await expect(screen.getByRole("checkbox", "Hide Token at 0:03")).toBeChecked();
  });

  test("a box drawn over the picture is hidden from agents for the whole recording", async ({ app, browser, screen }) => {
    await app.open(PAGE);
    await screen.getByRole("button", "Redacted 2 regions").tap();
    await screen.getByRole("button", "Draw a box").tap();
    const layer = browser.locator(".v-redact[data-drawing]");
    const box = await layer.boundingBox();
    if (!box) throw new Error("the drawing layer has no box");

    await browser.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6);
    await browser.mouse.down();
    await browser.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.65);
    await browser.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.75);
    await browser.mouse.up();
    await screen.getByRole("button", "Redacted 3 regions").tap();

    await expect(browser.locator(".v-redact[data-drawing]")).toHaveCount(0);
    await expect(browser.locator("[data-slot=redaction-box]")).toHaveCount(1);
    await expect(browser.locator("[data-slot=redaction]").first()).toContainText("whole");
    await expect(browser.locator("[data-slot=redaction]").first()).toContainText("Drawn box");
  });
});
