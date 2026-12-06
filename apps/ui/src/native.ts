// Bridge to the Tape macOS app. Inside the Tape window, the Swift side injects `window.tapeNative` and
// listens on `window.webkit.messageHandlers.tape`. In a plain browser neither exists and the UI hides
// what only the app can do.

export type Rect = { x: number; y: number; width: number; height: number };

export type NativeMessage =
  | { type: "toggleRecording" }
  | { type: "copy"; text: string }
  | { type: "openExternal"; url: string }
  /** The header strip the window can be dragged by, minus the controls in it. In CSS px, which are points here. */
  | { type: "titlebar"; height: number; controls: Rect[] };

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
  | { type: "relaunch" };

interface TapeNativeInfo {
  version: string;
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

export const native = {
  permissions: () => query<Permissions>({ type: "permissions" }),
  requestPermission: (permission: Permission) => query<Permissions>({ type: "requestPermission", permission }),
  reveal: (path: string) => query<null>({ type: "reveal", path }),
  relaunch: () => query<null>({ type: "relaunch" }),
  diagnostics: () => query<string>({ type: "diagnostics" }),
  toggleRecording: () => post({ type: "toggleRecording" }),
  titlebar: (height: number, controls: Rect[]) => post({ type: "titlebar", height, controls }),

  /** The app writes to the macOS pasteboard; the browser falls back to the Clipboard API. */
  async copy(text: string) {
    if (!post({ type: "copy", text })) await navigator.clipboard.writeText(text);
  },
};
