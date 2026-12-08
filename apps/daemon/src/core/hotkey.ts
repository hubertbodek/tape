// Dictation shortcuts (#98): the three presets Settings offers, and a custom one the person records there. Pure, so
// the viewer shows and checks shortcuts with the same rules the daemon saves them by. The app registers them with
// Carbon (DictationShortcut.parse in apps/macos/Sources/Tape/DictationCore.swift), which needs a key besides the
// modifiers and no Input Monitoring.
//
// A custom shortcut is written `ctrl+opt+shift+cmd+<code>`: the modifiers it has, in macOS's order (⌃⌥⇧⌘), then the
// key as a KeyboardEvent.code ("KeyK", "Digit1", "F13", "Space"). The code names the key's place on the keyboard,
// not the character it types, as Carbon's key codes do.
import type { DictationHotkey, DictationPreset } from "./types.ts";

export const DICTATION_PRESETS: readonly DictationPreset[] = ["ctrl-opt-space", "ctrl-opt-d", "ctrl-shift-space"];

export const MODIFIERS = ["ctrl", "opt", "shift", "cmd"] as const;
export type Modifier = (typeof MODIFIERS)[number];

export const MODIFIER_SYMBOLS: Record<Modifier, string> = { ctrl: "⌃", opt: "⌥", shift: "⇧", cmd: "⌘" };

const NAMED: Record<string, string> = {
  Space: "Space",
  Enter: "Return",
  Tab: "Tab",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

/** The key's label, or undefined for a key a shortcut cannot use (Esc cancels a dictation; modifiers alone; media keys). */
export function keyLabel(code: string): string | undefined {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  const f = /^F([1-9]|1[0-9]|20)$/.exec(code);
  if (f) return code;
  return Object.hasOwn(NAMED, code) ? NAMED[code] : undefined;
}

export interface Shortcut {
  modifiers: Modifier[];
  code: string;
}

const PRESET_SHORTCUTS: Record<DictationPreset, Shortcut> = {
  "ctrl-opt-space": { modifiers: ["ctrl", "opt"], code: "Space" },
  "ctrl-opt-d": { modifiers: ["ctrl", "opt"], code: "KeyD" },
  "ctrl-shift-space": { modifiers: ["ctrl", "shift"], code: "Space" },
};

export const isPreset = (hotkey: string): hotkey is DictationPreset => (DICTATION_PRESETS as readonly string[]).includes(hotkey);

/** A preset or a well-formed custom shortcut, else undefined. Says nothing about whether it is allowed (`hotkeyProblem`). */
export function parseHotkey(hotkey: string): Shortcut | undefined {
  if (isPreset(hotkey)) return PRESET_SHORTCUTS[hotkey];
  const parts = hotkey.split("+");
  const code = parts.pop();
  if (!code || keyLabel(code) === undefined) return undefined;
  // Each modifier once, in order.
  let at = 0;
  for (const part of parts) {
    const i = MODIFIERS.indexOf(part as Modifier);
    if (i < at) return undefined;
    at = i + 1;
  }
  return { modifiers: parts as Modifier[], code };
}

/** How a shortcut is written in settings.json: a preset's id when it is one, else `ctrl+opt+…+<code>`. */
export function formatHotkey(shortcut: Shortcut): DictationHotkey {
  const modifiers = MODIFIERS.filter((m) => shortcut.modifiers.includes(m));
  const preset = DICTATION_PRESETS.find((id) => {
    const p = PRESET_SHORTCUTS[id];
    return p.code === shortcut.code && p.modifiers.join("+") === modifiers.join("+");
  });
  return preset ?? ([...modifiers, shortcut.code].join("+") as DictationHotkey);
}

/** The keys to show, one per key cap: ["⌃", "⌥", "Space"]. */
export function hotkeyKeys(hotkey: string): string[] {
  const s = parseHotkey(hotkey);
  if (!s) return [hotkey];
  return [...s.modifiers.map((m) => MODIFIER_SYMBOLS[m]), keyLabel(s.code)!];
}

/** As the menu and messages write it: "⌃⌥Space". */
export const hotkeyLabel = (hotkey: string) => hotkeyKeys(hotkey).join("");

/**
 * Why Tape will not take this shortcut, in words for Settings, or undefined when it can. A dictation shortcut is held
 * while the person speaks into another app, so it must not be a key they type with or a shortcut every app uses.
 */
export function hotkeyProblem(hotkey: string): string | undefined {
  const s = parseHotkey(hotkey);
  if (!s) return "Tape does not know that key; try a letter, a number, Space or F1–F20";
  if (isPreset(hotkey)) return undefined;
  const label = hotkeyLabel(hotkey);
  const fKey = /^F\d+$/.test(s.code);
  const has = (m: string) => s.modifiers.some((x) => x === m);
  // ⌥ types characters too (⌥S is "ś" on Polish Pro, ⌥Space a non-breaking space): only ⌃ or ⌘ frees the key.
  if (!fKey && !has("ctrl") && !has("cmd")) return `${label} types text; add ⌃ or ⌘`;
  if (!fKey && has("cmd") && !has("ctrl") && !has("opt")) return `${label} is an app shortcut; add ⌃ or ⌥`;
  if (formatHotkey(s) === "ctrl+opt+cmd+KeyR") return "⌃⌥⌘R starts and stops a recording";
  return undefined;
}
