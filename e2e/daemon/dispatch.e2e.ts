// Settings → Quick dispatch (#90): turning on the app's post-stop panel and saving the agents it sends recordings
// to, against the real daemon. The panel itself is native (PostStopHUD.swift): showing it after a stop and a real
// agent launch are human steps; the daemon's tests run a dispatch end to end.
import { expect } from "e2e";
import { describe, test } from "./test.ts";

interface Settings {
  postStopHud?: { enabled: boolean; focusOnStop: boolean };
  dispatch?: { targets: { id: string; name: string; command: string; cwd?: string }[] };
}

const settingsOf = async (request: { get(url: string): Promise<{ json(): Promise<unknown> }> }) =>
  (await (await request.get("/api/settings")).json()) as Settings;

describe("quick dispatch settings", () => {
  const SHOW = "Show the quick-dispatch panel when a recording stops";

  test("turns the panel on and saves an agent for it", async ({ app, browser, request, screen }) => {
    await app.open("/settings");
    const show = screen.getByRole("checkbox", SHOW);
    await expect(show).not.toBeChecked();

    await show.tap();

    await expect(show).toBeChecked();
    await expect.poll(async () => (await settingsOf(request)).postStopHud).toEqual({ enabled: true, focusOnStop: false });

    await screen.getByRole("button", "Add Claude Code").tap();
    await screen.getByRole("textbox", "Working directory of agent 1").fill("~/Developer/app");
    await screen.getByRole("button", "Save agents").tap();

    const saved = {
      id: "claude-code",
      name: "Claude Code",
      command: 'claude -p "Inspect and fix the bug in {{ref}}. {{note}}"',
      cwd: "~/Developer/app",
    };
    await expect.poll(async () => (await settingsOf(request)).dispatch?.targets).toEqual([saved]);
    await expect(screen.getByRole("button", "Save agents")).toBeDisabled();

    await browser.reload();
    await expect(screen.getByRole("checkbox", SHOW)).toBeChecked();
    await expect(screen.getByRole("textbox", "Command of agent 1")).toHaveValue(saved.command);
    await expect(screen.getByRole("textbox", "Working directory of agent 1")).toHaveValue(saved.cwd);

    // Leave the browser's library as it was for the other tests.
    await request.put("/api/settings", { json: { postStopHud: { enabled: false }, dispatch: { targets: [] } } });
  });

  test("refuses a command Tape would not run the way it reads", async ({ app, browser, screen }) => {
    await app.open("/settings");
    await screen.getByRole("button", "Add Script").tap();
    const command = browser.locator('input[aria-label^="Command of agent"]').last();

    await command.fill("cd ~/app && claude {{ref}}");

    await expect(browser.locator('[data-testid="dispatch-problem"]')).toContainText("without a shell");
    await expect(screen.getByRole("button", "Save agents")).toBeDisabled();

    await command.fill("{{ref}} --help");

    await expect(browser.locator('[data-testid="dispatch-problem"]')).toContainText("cannot be a placeholder");
    await expect(screen.getByRole("button", "Save agents")).toBeDisabled();
  });
});
