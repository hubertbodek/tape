// Connect agent → Remote machine, on fixture data: `demo` has one machine added and two more in the network, `empty` has
// no Tailscale, `one` has it stopped, `worst` has a long list and an address Tailscale refused. The daemon side (tokens,
// the listener, Tailscale) is proven in apps/daemon/test/machines.test.ts.
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

const TOKEN = `tape-${"0123456789abcdef".repeat(4)}`;

describe("remote machines", () => {
  test("Add on a listed machine shows its setup, with its token, and puts it with those that can read", async ({
    app,
    browser,
    screen,
  }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=demo");
    await dialog.getByRole("radio", "Remote machine").tap();

    await dialog.getByRole("button", "Add linux-box").tap();

    await expect(dialog.getByText("Add Tape to an agent on linux-box")).toBeVisible();
    await expect(browser.locator("[data-testid=remote-setup] [data-agent=claude-code] pre")).toHaveText(
      `claude mcp add -s user --transport http tape https://studio.tail1234.ts.net:47824/mcp --header 'Authorization: Bearer ${TOKEN}'`,
    );
    await expect(browser.locator("[data-machine=linux-box]")).toContainText("has not read yet");

    await dialog.getByRole("tab", "Cursor").tap();
    await expect(browser.locator("[data-testid=remote-setup] [data-agent=cursor] pre")).toContainText(`"Authorization": "Bearer ${TOKEN}"`);

    await dialog.getByRole("button", "Add another machine").tap();
    await expect(browser.locator("[data-testid=remote-setup]")).toHaveCount(0);
    await expect(browser.locator("[data-peer=old-laptop]")).toBeVisible();
    await expect(browser.locator("[data-peer=linux-box]")).toHaveCount(0);
  });

  test("a machine already added is not offered again", async ({ app, browser, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=demo");
    await dialog.getByRole("radio", "Remote machine").tap();

    await expect(browser.locator("[data-machine=build-box]")).toContainText("Last read");
    await expect(browser.locator("[data-peer]")).toHaveCount(2);
    await expect(browser.locator("[data-peer=old-laptop]")).toContainText("macOS · offline");
    await expect(browser.locator("[data-peer=build-box]")).toHaveCount(0);
  });

  test("a machine Tape does not list can be named", async ({ app, browser, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=demo");
    await dialog.getByRole("radio", "Remote machine").tap();
    await expect(dialog.getByRole("button", "Add machine")).toBeDisabled();

    await dialog.getByRole("textbox", "Machine name").fill("Office server");
    await dialog.getByRole("button", "Add machine").tap();

    await expect(dialog.getByText("Add Tape to an agent on Office server")).toBeVisible();
    await expect(browser.locator("[data-machine='Office server']")).toBeVisible();
  });

  test("the token is gone once the dialog closes", async ({ app, browser, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    const setup = browser.locator("[data-testid=remote-setup]");
    await app.open("/connect?data=demo");
    await dialog.getByRole("radio", "Remote machine").tap();
    await dialog.getByRole("button", "Add linux-box").tap();
    await setup.waitFor();

    await dialog.getByRole("button", "Done").tap();
    await expect(dialog).toHaveCount(0);
    await browser.back();
    await dialog.getByRole("radio", "Remote machine").tap();

    await expect(browser.locator("[data-machine=linux-box]")).toBeVisible();
    await expect(setup).toHaveCount(0);
  });

  test("Remove takes a machine off the list, with the setup it was shown, and offers it again", async ({ app, browser, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=demo");
    await dialog.getByRole("radio", "Remote machine").tap();
    await dialog.getByRole("button", "Add linux-box").tap();
    await browser.locator("[data-testid=remote-setup]").waitFor();

    await dialog.getByRole("button", "Remove linux-box").tap();

    await expect(browser.locator("[data-machine=linux-box]")).toHaveCount(0);
    await expect(browser.locator("[data-testid=remote-setup]")).toHaveCount(0);
    await expect(browser.locator("[data-peer=linux-box]")).toBeVisible();
  });

  test("without Tailscale it says what to install, and offers no machine to add", async ({ app, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=empty");

    await dialog.getByRole("radio", "Remote machine").tap();

    await expect(dialog.getByRole("alert")).toContainText("Install Tailscale to reach this Mac");
    await expect(dialog.getByRole("link", "Get Tailscale")).toHaveAttribute("href", "https://tailscale.com/download");
    await expect(dialog.getByRole("textbox", "Machine name")).toHaveCount(0);
  });

  test("with Tailscale stopped it says to open it", async ({ app, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=one");

    await dialog.getByRole("radio", "Remote machine").tap();

    await expect(dialog.getByRole("alert")).toContainText("Tailscale is not running");
    await expect(dialog.getByRole("link", "Get Tailscale")).toHaveCount(0);
  });

  test("an address Tailscale refused links to where it is allowed, and long names stay inside the dialog", async ({
    app,
    browser,
    screen,
  }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=worst");

    await dialog.getByRole("radio", "Remote machine").tap();

    await expect(dialog.getByRole("link", "Open Tailscale")).toHaveAttribute("href", /^https:\/\/login\.tailscale\.com\//);
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const el = document.querySelector("[data-testid=remote-machines]")!;
          return el.scrollWidth - el.clientWidth;
        }),
      )
      .toBe(0);
  });
});
