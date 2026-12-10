// Settings → Dictation (#98): each choice saves to the daemon at once, the vocabulary with its own button, and a
// browser (not the Tape window) explains the Accessibility permission pasting needs instead of offering to ask.
import { expect } from "e2e";
import type { DictationStatus } from "@tape/daemon/types";
import { describe, test } from "./test.ts";

// Every test that saves a setting asks for a daemon of its own (`own`): on the shared one, tests running at the same
// time would save over each other's shortcut.

describe("Settings: dictation", () => {
  const section = "settings-dictation";

  test("saves the shortcut, the listening mode and the cleanup as they are chosen", async ({ browser, own, screen }) => {
    const dictation = screen.getByTestId(section);
    const shortcut = dictation.getByRole("radio", "⌃ ⌥ D");
    const toggle = dictation.getByRole("radio", /^Press to start and stop/);
    const polish = dictation.getByRole("checkbox", "Clean up the text with the local AI model");
    await browser.goto(`${own.url}/settings`);

    await shortcut.check();
    await expect(shortcut).toBeChecked();
    await toggle.check();
    await expect(toggle).toBeChecked();
    await polish.check();
    await expect(dictation.getByTestId("dictation-polish")).toContainText("Removes hesitations");
    await browser.goto(`${own.url}/settings`);

    await expect(shortcut).toBeChecked();
    await expect(toggle).toBeChecked();
    await expect(polish).toBeChecked();
    const status = (await (await fetch(`${own.url}/api/dictation`)).json()) as DictationStatus;
    expect(status.settings).toMatchObject({ hotkey: "ctrl-opt-d", mode: "toggle", polish: true });
  });

  test("records a custom shortcut from the keys pressed", async ({ browser, own, screen }) => {
    const dictation = screen.getByTestId(section);
    const custom = dictation.getByRole("radio", "Custom shortcut");
    await browser.goto(`${own.url}/settings`);

    await custom.check();
    await expect(dictation.getByTestId("dictation-hotkey-recorder")).toBeFocused();
    await browser.keyboard.press("Control+Alt+KeyK");

    await expect(dictation.getByTestId("dictation-hotkey-custom")).toHaveText("⌃ ⌥ K");
    await browser.goto(`${own.url}/settings`);
    await expect(custom).toBeChecked();
    await expect(dictation.getByTestId("dictation-hotkey-custom")).toHaveText("⌃ ⌥ K");
    const status = (await (await fetch(`${own.url}/api/dictation`)).json()) as DictationStatus;
    expect(status.settings.hotkey).toBe("ctrl+opt+KeyK");
  });

  test("refuses a custom shortcut that types text, and Esc keeps the one before", async ({ browser, own, screen }) => {
    const dictation = screen.getByTestId(section);
    const preset = dictation.getByRole("radio", "⌃ ⌥ Space");
    await browser.goto(`${own.url}/settings`);
    await preset.check();
    await expect(preset).toBeChecked();

    await dictation.getByRole("radio", "Custom shortcut").check();
    await expect(preset).not.toBeChecked();
    await browser.keyboard.press("Shift+KeyK");
    await expect(dictation.getByTestId("dictation-hotkey-problem")).toHaveText("⇧K types text; add ⌃ or ⌘");
    await browser.keyboard.press("Escape");

    await expect(dictation.getByTestId("dictation-hotkey-recorder")).toHaveCount(0);
    await expect(preset).toBeChecked();
    const status = (await (await fetch(`${own.url}/api/dictation`)).json()) as DictationStatus;
    expect(status.settings.hotkey).toBe("ctrl-opt-space");
  });

  test("saves the vocabulary with its button, one term per line", async ({ browser, own, screen }) => {
    const dictation = screen.getByTestId(section);
    const vocabulary = dictation.getByLabel("Vocabulary");
    const save = dictation.getByRole("button", "Save vocabulary");
    await browser.goto(`${own.url}/settings`);
    await expect(save).toBeDisabled();

    await vocabulary.fill("Tape\n GitHub \ntape\n\nClaude Code");
    await save.tap();
    await expect(save).toBeDisabled();
    await browser.goto(`${own.url}/settings`);

    await expect(vocabulary).toHaveValue("Tape\nGitHub\nClaude Code");
    const status = (await (await fetch(`${own.url}/api/dictation`)).json()) as DictationStatus;
    expect(status.settings.vocabulary).toEqual(["Tape", "GitHub", "Claude Code"]);
  });

  test("in a browser, explains the Accessibility permission pasting needs", async ({ app, screen }) => {
    const dictation = screen.getByTestId(section);
    await app.open("/settings");

    await expect(dictation.getByRole("checkbox", "Paste into the app in front")).toBeChecked();
    await expect(dictation.getByTestId("dictation-accessibility")).toContainText("Pasting needs Accessibility for Tape");
    // Only the Tape window can ask macOS for it.
    await expect(dictation.getByRole("button", "Allow…")).toHaveCount(0);
    await expect(dictation.getByTestId("dictation-engine")).toContainText("loads the model for every dictation");
  });
});
