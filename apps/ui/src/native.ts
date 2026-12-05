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

interface TapeNativeInfo {
  version: string;
}

declare global {
  interface Window {
    tapeNative?: TapeNativeInfo;
    webkit?: { messageHandlers?: { tape?: { postMessage(message: NativeMessage): void } } };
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

export const native = {
  toggleRecording: () => post({ type: "toggleRecording" }),
  titlebar: (height: number, controls: Rect[]) => post({ type: "titlebar", height, controls }),

  /** The app writes to the macOS pasteboard; the browser falls back to the Clipboard API. */
  async copy(text: string) {
    if (!post({ type: "copy", text })) await navigator.clipboard.writeText(text);
  },
};
