import { describe, expect, it } from "vitest";
import { formatHotkey, hotkeyKeys, hotkeyLabel, hotkeyProblem, parseHotkey } from "../src/core/hotkey.ts";

describe("dictation hotkeys", () => {
  it("reads presets and recorded shortcuts, modifiers in macOS's order", () => {
    expect(parseHotkey("ctrl-opt-d")).toEqual({
      modifiers: ["ctrl", "opt"],
      code: "KeyD",
    });
    expect(parseHotkey("ctrl+opt+cmd+Digit1")).toEqual({
      modifiers: ["ctrl", "opt", "cmd"],
      code: "Digit1",
    });
    expect(parseHotkey("F13")).toEqual({ modifiers: [], code: "F13" });
    expect(parseHotkey("opt+ctrl+KeyK")).toBeUndefined(); // out of order
    expect(parseHotkey("ctrl+ctrl+KeyK")).toBeUndefined();
    expect(parseHotkey("ctrl+Escape")).toBeUndefined(); // Esc cancels a dictation
    expect(parseHotkey("ctrl+MetaLeft")).toBeUndefined();
    expect(parseHotkey("ctrl+F21")).toBeUndefined();
    expect(parseHotkey("ctrl+__proto__")).toBeUndefined();
  });

  it("writes a shortcut as its preset when it is one", () => {
    expect(formatHotkey({ modifiers: ["opt", "ctrl"], code: "Space" })).toBe("ctrl-opt-space");
    expect(formatHotkey({ modifiers: ["cmd", "shift", "ctrl"], code: "KeyK" })).toBe("ctrl+shift+cmd+KeyK");
  });

  it("labels keys the way macOS menus do", () => {
    expect(hotkeyKeys("ctrl-shift-space")).toEqual(["⌃", "⇧", "Space"]);
    expect(hotkeyKeys("opt+cmd+Slash")).toEqual(["⌥", "⌘", "/"]);
    expect(hotkeyLabel("ctrl+opt+ArrowUp")).toBe("⌃⌥↑");
  });

  it("refuses keys people type with, app shortcuts and the recording shortcut", () => {
    expect(hotkeyProblem("ctrl-opt-space")).toBeUndefined();
    expect(hotkeyProblem("ctrl+opt+KeyK")).toBeUndefined();
    expect(hotkeyProblem("opt+cmd+KeyK")).toBeUndefined();
    expect(hotkeyProblem("shift+cmd+F5")).toBeUndefined();
    expect(hotkeyProblem("F19")).toBeUndefined();
    expect(hotkeyProblem("KeyK")).toBe("K types text; add ⌃ or ⌘");
    expect(hotkeyProblem("shift+KeyK")).toBe("⇧K types text; add ⌃ or ⌘");
    expect(hotkeyProblem("opt+KeyS")).toBe("⌥S types text; add ⌃ or ⌘");
    expect(hotkeyProblem("opt+Space")).toBe("⌥Space types text; add ⌃ or ⌘");
    expect(hotkeyProblem("cmd+KeyC")).toBe("⌘C is an app shortcut; add ⌃ or ⌥");
    expect(hotkeyProblem("shift+cmd+KeyC")).toBe("⇧⌘C is an app shortcut; add ⌃ or ⌥");
    expect(hotkeyProblem("ctrl+opt+cmd+KeyR")).toBe("⌃⌥⌘R starts and stops a recording");
    expect(hotkeyProblem("ctrl+Fn")).toMatch(/does not know that key/);
  });
});
