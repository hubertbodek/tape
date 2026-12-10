// Bridge to the Tape macOS app. Inside the Tape window, the Swift side injects `window.tapeNative` and
// listens on `window.webkit.messageHandlers.tape`. In a plain browser neither exists and the UI hides
// what only the app can do.
import { useSyncExternalStore } from "react";

export type Rect = { x: number; y: number; width: number; height: number };

export type NativeMessage =
  | { type: "toggleRecording" }
  /** Stops the running recording and moves it to the Trash. */
  | { type: "discardRecording" }
  /** Discards the running recording and starts a new one. */
  | { type: "restartRecording" }
  /** Opens the app's annotation editor on a screenshot. */
  | { type: "editScreenshot"; id: string; number?: number }
  | { type: "copy"; text: string }
  | { type: "openExternal"; url: string }
  /** The header strip the window can be dragged by, minus the controls in it. In CSS px, which are points here. */
  | { type: "titlebar"; height: number; controls: Rect[] }
  /** Dictation settings changed: the app registers the new shortcut and mode. */
  | { type: "dictationChanged" };

/** macOS privacy (TCC) state. Screen recording only tells granted from not granted. */
export type PermissionState = "granted" | "denied" | "notDetermined" | "restricted";
export type Permission = "microphone" | "screen";
export type Permissions = Record<Permission, PermissionState>;

/** Questions the app answers (WKScriptMessageHandlerWithReply): postMessage resolves with its reply. */
export type NativeQuery =
  | { type: "permissions" }
  /** Shows the macOS prompt where it still can, else opens the System Settings pane; answers with the new state. */
  | { type: "requestPermission"; permission: Permission }
  | { type: "reveal"; path: string }
  /** The Copy Diagnostics block as the menu item builds it: the app's part, then the daemon's. */
  | { type: "diagnostics" }
  /** Quits and reopens Tape, which macOS needs before a new screen recording permission applies. */
  | { type: "relaunch" }
  /** Whether the window can go back or forward now (NativeHistory). */
  | { type: "history" }
  /** Whether Tape may press ⌘V to paste a dictation (macOS Accessibility). */
  | { type: "accessibility" }
  /** Shows the Accessibility prompt and opens its System Settings pane; answers with the state now. */
  | { type: "requestAccessibility" }
  /** The screenshot shortcut as it is now (CaptureHotkey). */
  | { type: "captureHotkey" }
  /** Takes the next shortcut typed in the window; answers with the shortcut in use after it, or rejects with why it was refused. */
  | { type: "recordCaptureHotkey" }
  | { type: "resetCaptureHotkey" };

/** The answer to the two Accessibility queries. */
export type AccessibilityState = { accessibility: "granted" | "denied" };

/** The global shortcut that takes a screenshot. `registered` is false when macOS refused it. */
export type CaptureHotkey = {
  display: string;
  isDefault: boolean;
  registered: boolean;
};

/** What the window's history allows, from WKWebView's canGoBack / canGoForward. */
export type NativeHistory = { canGoBack: boolean; canGoForward: boolean };

/** The app dispatches this on `window`, with a NativeHistory as `detail`, whenever canGoBack or canGoForward changes. */
export const HISTORY_EVENT = "tape:history";

interface TapeNativeInfo {
  version: string;
  /** Messages beyond the first ones this build handles. Older builds have none and drop unknown messages silently. */
  features?: readonly string[];
}

declare global {
  interface Window {
    tapeNative?: TapeNativeInfo;
    webkit?: {
      messageHandlers?: {
        tape?: { postMessage(message: NativeMessage): void };
        tapeQuery?: { postMessage(query: NativeQuery): Promise<unknown> };
      };
    };
  }
}

export const isNative = (): boolean => !!window.tapeNative && !!window.webkit?.messageHandlers?.tape;

function post(message: NativeMessage): boolean {
  const handler = window.webkit?.messageHandlers?.tape;
  if (!handler) return false;
  handler.postMessage(message);
  return true;
}

// Lets CSS place the header around the traffic lights (the `titlebar:` variant in index.css).
if (isNative()) document.documentElement.setAttribute("data-native", "");

/** Null outside the Tape window, or in an app build older than the setup screen. */
async function query<T>(q: NativeQuery): Promise<T | null> {
  const handler = window.webkit?.messageHandlers?.tapeQuery;
  if (!handler) return null;
  return (await handler.postMessage(q)) as T;
}

export const canQueryNative = (): boolean => isNative() && !!window.webkit?.messageHandlers?.tapeQuery;

/** Whether this app build dictates (#98): it answers the Accessibility queries and picks up new shortcuts at once. */
export const canDictate = (): boolean => isNative() && !!window.tapeNative?.features?.includes("dictation");

/** Whether this app build can discard and restart a running recording. */
export const canDiscardRecording = (): boolean => isNative() && !!window.tapeNative?.features?.includes("discardRecording");

/** Whether this app build has the screenshot annotation editor. */
export const canEditScreenshot = (): boolean => isNative() && !!window.tapeNative?.features?.includes("editScreenshot");

/** Whether this app build can show and change the screenshot shortcut. */
export const canSetCaptureHotkey = (): boolean => canQueryNative() && !!window.tapeNative?.features?.includes("captureHotkey");

export const native = {
  permissions: () => query<Permissions>({ type: "permissions" }),
  requestPermission: (permission: Permission) => query<Permissions>({ type: "requestPermission", permission }),
  reveal: (path: string) => query<null>({ type: "reveal", path }),
  relaunch: () => query<null>({ type: "relaunch" }),
  diagnostics: () => query<string>({ type: "diagnostics" }),
  history: () => query<NativeHistory>({ type: "history" }),
  accessibility: () => query<AccessibilityState>({ type: "accessibility" }),
  requestAccessibility: () => query<AccessibilityState>({ type: "requestAccessibility" }),
  dictationChanged: () => post({ type: "dictationChanged" }),
  toggleRecording: () => post({ type: "toggleRecording" }),
  discardRecording: () => post({ type: "discardRecording" }),
  restartRecording: () => post({ type: "restartRecording" }),
  editScreenshot: (id: string, number?: number) => post({ type: "editScreenshot", id, number }),
  captureHotkey: () => query<CaptureHotkey>({ type: "captureHotkey" }),
  recordCaptureHotkey: () => query<CaptureHotkey>({ type: "recordCaptureHotkey" }),
  resetCaptureHotkey: () => query<CaptureHotkey>({ type: "resetCaptureHotkey" }),
  titlebar: (height: number, controls: Rect[]) => post({ type: "titlebar", height, controls }),

  /** The app writes to the macOS pasteboard; the browser falls back to the Clipboard API. */
  async copy(text: string) {
    if (!post({ type: "copy", text })) await navigator.clipboard.writeText(text);
  },
};

// The window's history state, shared by every header (each page renders its own) so Back and Forward do not
// blink while a page mounts. Null outside the Tape window and in an app build that does not report it.
let historyState: NativeHistory | null = null;
const historyListeners = new Set<() => void>();

function setHistory(next: NativeHistory | null) {
  historyState = next;
  for (const listener of historyListeners) listener();
}

if (canQueryNative()) {
  let reported = false;
  historyState = { canGoBack: false, canGoForward: false };
  window.addEventListener(HISTORY_EVENT, (e) => {
    const d = (e as CustomEvent<Partial<NativeHistory> | null>).detail;
    reported = true;
    setHistory({ canGoBack: !!d?.canGoBack, canGoForward: !!d?.canGoForward });
  });
  // The first answer; an event that arrived meanwhile is newer.
  native.history().then(
    (h) => !reported && setHistory(h ? { canGoBack: !!h.canGoBack, canGoForward: !!h.canGoForward } : null),
    () => setHistory(null),
  );
}

export function useNativeHistory(): NativeHistory | null {
  return useSyncExternalStore(
    (listener) => {
      historyListeners.add(listener);
      return () => historyListeners.delete(listener);
    },
    () => historyState,
  );
}
