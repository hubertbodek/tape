// The Tape Server in the viewer, on fixture data (`?data=server`: a connected server, one item in each upload state):
// the library's marks, the recording page's state line with Send, Retry and Cancel, Settings → Server, and Connect
// agent → Remote machine. The daemon side (queue, resume, remote MCP) is proven in apps/server/test/remote.test.ts.
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

describe("tape server", () => {
  const card = (id: string) => `[data-slot=card]:has(a[href^="/r/${id}"])`;

  test("library cards mark what is on the server, on its way, or stuck", async ({ app, browser, screen }) => {
    await app.open("/?data=server");
    await screen.getByRole("link", "Only on this Mac").waitFor();

    await expect(browser.locator(`${card("s1onserver")} [data-testid=upload-mark]`)).toHaveText(/^On server$/i);
    await expect(browser.locator(`${card("s2uploading")} [data-testid=upload-mark]`)).toHaveText(/^Uploading 38%$/i);
    await expect(browser.locator(`${card("s3offline")} [data-testid=upload-mark]`)).toHaveText(/^Offline$/i);
    await expect(browser.locator(`${card("s4failed")} [data-testid=upload-mark]`)).toHaveText(/^Upload failed$/i);
    await expect(browser.locator(`${card("s5local")} [data-testid=upload-mark]`)).toHaveCount(0);
  });

  test("Copy ref on a card gives the server ref once an agent can read it there", async ({ app, browser, screen }) => {
    await app.open("/?data=server");
    await screen.getByRole("link", "Only on this Mac").waitFor();

    await expect(browser.locator(`${card("s2uploading")} button[aria-label="Copy ref for an agent"]`)).toHaveAttribute(
      "title",
      "tape://r/s2uploading/coupon-returns-422",
    );
    await expect(browser.locator(`${card("s5local")} button[aria-label="Copy ref for an agent"]`)).not.toHaveAttribute(
      "title",
      /tape:\/\/r\//,
    );
  });

  test("a recording still uploading says what an agent can read already", async ({ app, browser, screen }) => {
    await app.open("/r/s2uploading?data=server");

    await expect(screen.getByRole("status").filter({ hasText: /Agent can read/ })).toHaveText("Agent can read events · Video 38%");
    await expect(screen.getByRole("button", "Copy ref for agent")).toHaveAttribute("title", "tape://r/s2uploading/coupon-returns-422");
    // The header names it the way the copied ref does: by id, never by this Mac's number.
    await expect(browser.locator('header span[title="tape://r/s2uploading/coupon-returns-422"]')).toHaveText("tape://r/s2uploading");
  });

  test("an item Auto waits on says so, is named by id already, and can be kept on this Mac", async ({ app, browser, screen }) => {
    const state = browser.locator("[data-testid=upload-state]");
    await app.open("/?data=server");
    await expect(browser.locator(`${card("s6waiting")} [data-testid=upload-mark]`)).toHaveText(/^Will send$/i);

    await app.open("/r/s6waiting?data=server");
    await expect(state).toHaveText("Sends to your server when ready");
    await expect(screen.getByRole("button", "Copy ref for agent")).toHaveAttribute("title", "tape://r/s6waiting/just-stopped");

    await screen.getByRole("button", "Keep on this Mac").tap();

    await expect(state).toHaveText("Saved on this Mac");
    await expect(screen.getByRole("button", "Copy ref for agent")).not.toHaveAttribute("title", /tape:\/\/r\//);
  });

  test("a recording on the server says so and offers no send", async ({ app, browser, screen }) => {
    await app.open("/r/s1onserver?data=server");

    await expect(browser.locator("[data-testid=upload-state]")).toHaveText("On your server");
    await expect(screen.getByRole("button", "Send & copy ref")).toHaveCount(0);
  });

  test("an offline upload says it will resume and can be cancelled", async ({ app, browser, screen }) => {
    await app.open("/r/s3offline?data=server");

    await expect(browser.locator("[data-testid=upload-state]")).toHaveText("Offline · will resume");
    await expect(screen.getByRole("button", "Cancel")).toBeVisible();
    await expect(screen.getByRole("button", "Retry")).toHaveCount(0);
  });

  test("a failed upload shows the server's reason, and Retry queues it again", async ({ app, browser, screen }) => {
    const state = browser.locator("[data-testid=upload-state]");
    await app.open("/r/s4failed?data=server");
    await state.filter({ hasText: "Upload failed: The server answered 507: the disk is full" }).waitFor();

    await screen.getByRole("button", "Retry").tap();

    await expect(state).toHaveText("Waiting to send");
    await expect(screen.getByRole("button", "Retry")).toHaveCount(0);
  });

  test("Cancel on a failed upload keeps the recording on this Mac only", async ({ app, browser, screen }) => {
    const state = browser.locator("[data-testid=upload-state]");
    await app.open("/r/s4failed?data=server");
    await state.filter({ hasText: "Upload failed" }).waitFor();

    await screen.getByRole("button", "Cancel").tap();

    await expect(state).toHaveText("Saved on this Mac");
    await expect(screen.getByRole("button", "Send & copy ref")).toBeVisible();
  });

  test("Send & copy ref sends an item that is only on this Mac", async ({ app, browser, screen }) => {
    const state = browser.locator("[data-testid=upload-state]");
    await app.open("/r/s5local?data=server");
    await state.filter({ hasText: "Saved on this Mac" }).waitFor();

    await screen.getByRole("button", "Send & copy ref").tap();

    await expect(state).toHaveText("Waiting to send");
    await expect(screen.getByRole("button", "Send & copy ref")).toHaveCount(0);
  });

  test("with no server connected, a recording shows no server line", async ({ app, browser, screen }) => {
    await app.open("/r/k3x9demo?data=demo");
    await screen.getByRole("textbox", "Recording title").waitFor();

    await expect(browser.locator("[data-testid=server-status]")).toHaveCount(0);
  });

  test("Settings shows the connected server in one line, and says the token is saved here", async ({ app, browser, screen }) => {
    const card = browser.locator("[data-testid=settings-server]");
    await app.open("/settings?data=server");

    await expect(browser.locator("[data-testid=server-state]")).toHaveText(
      "Connected to http://nas.local:47830 · Tape Server 0.1.0 · 812.0 GB free · 2 recordings · kept 14 days",
    );
    await expect(card.getByLabel("Server URL")).toHaveValue("http://nas.local:47830");
    // The e2e policy reads no secure field; the placeholder says the saved token stays on this Mac, out of the field.
    await expect(screen.getByPlaceholder("Saved on this Mac")).toBeVisible();
    await expect(screen.getByRole("radio", "Manual")).toBeChecked();
  });

  test("Auto sends new recordings, and says what stays behind", async ({ app, browser, screen }) => {
    await app.open("/settings?data=server");
    await screen.getByRole("radio", "Manual").waitFor();

    await screen.getByRole("radio", "Auto").tap();

    await expect(screen.getByRole("radio", "Auto")).toBeChecked();
    await expect(browser.locator("[data-testid=server-mode]")).toHaveText(
      "Each new recording and screenshot goes to the server once it is ready. What you had before Auto stays here.",
    );
  });

  test("Disconnect leaves nothing connected", async ({ app, browser, screen }) => {
    const state = browser.locator("[data-testid=server-state]");
    await app.open("/settings?data=server");
    await state.filter({ hasText: /^Connected/ }).waitFor();

    await screen.getByRole("button", "Disconnect").tap();

    await expect(state).toHaveText("Not connected. Nothing leaves this Mac.");
    await expect(screen.getByRole("radio", "Auto")).toBeDisabled();
    await expect(screen.getByRole("button", "Disconnect")).toHaveCount(0);
  });

  test("with no server, Settings says nothing leaves this Mac and Manual/Auto waits for a connection", async ({ app, browser, screen }) => {
    await app.open("/settings?data=demo");

    await expect(browser.locator("[data-testid=server-state]")).toHaveText("Not connected. Nothing leaves this Mac.");
    await expect(screen.getByRole("radio", "Manual")).toBeChecked();
    await expect(screen.getByRole("radio", "Auto")).toBeDisabled();
    await expect(screen.getByRole("button", "Test & save")).toBeDisabled();
  });

  test("a refused token shows the server's answer in place of the state", async ({ app, browser, screen }) => {
    const card = browser.locator("[data-testid=settings-server]");
    await app.open("/settings?data=server");
    await card.getByLabel("Server URL").waitFor();

    await card.getByLabel("Server URL").fill("http://other.local:47830");
    await card.getByLabel("Owner token").fill("tape-wrong");
    await screen.getByRole("button", "Test & save").tap();

    await expect(browser.locator("[data-testid=server-state]")).toHaveText(
      "The server refused the token (this token is unknown or was revoked). Check Settings → Server.",
    );
  });

  test("a new server URL needs its token before Test & save", async ({ app, browser, screen }) => {
    const card = browser.locator("[data-testid=settings-server]");
    await app.open("/settings?data=server");
    await card.getByLabel("Server URL").waitFor();

    await card.getByLabel("Server URL").fill("http://other.local:47830");

    await expect(screen.getByRole("button", "Test & save")).toBeDisabled();
  });

  test("Connect agent → Remote machine mints a read token and shows each agent's setup", async ({ app, browser, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=server");
    await dialog.getByRole("radio", "Remote machine").tap();
    await dialog.getByRole("textbox", "Machine name").waitFor();

    await dialog.getByRole("textbox", "Machine name").fill("Build box");
    await dialog.getByRole("button", "Create token").tap();

    await expect(dialog.getByText("Add Tape to an agent on Build box")).toBeVisible();
    await expect(browser.locator("[data-testid=remote-setup] [data-agent=claude-code] pre")).toHaveText(
      `claude mcp add -s user --transport http tape http://nas.local:47830/mcp --header 'Authorization: Bearer tape-${"0123456789abcdef".repeat(4)}'`,
    );
    await expect(browser.locator("[data-testid=remote-setup] [data-agent=cursor] pre")).toContainText(
      '"url": "http://nas.local:47830/mcp"',
    );
    await expect(browser.locator("[data-token='Build box']")).toBeVisible();
  });

  test("Revoke removes a machine from the readers", async ({ app, browser, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    const linux = browser.locator("[data-token='Linux box']");
    await app.open("/connect?data=server");
    await dialog.getByRole("radio", "Remote machine").tap();
    await linux.waitFor();

    await linux.getByRole("button", "Revoke").tap();

    await expect(linux).toHaveCount(0);
    await expect(dialog.getByText("None yet.")).toBeVisible();
  });

  test("Remote machine without a server points to Settings", async ({ app, screen }) => {
    const dialog = screen.getByRole("dialog", "Connect your agent");
    await app.open("/connect?data=demo");

    await dialog.getByRole("radio", "Remote machine").tap();

    await expect(dialog.getByText(/Connect one in Settings first/)).toBeVisible();
    await expect(dialog.getByRole("button", "Open Settings")).toBeVisible();
  });
});
