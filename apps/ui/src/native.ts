// Bridge to the Tape macOS app. Inside the Tape window, the Swift side injects `window.tapeNative` and
// listens on `window.webkit.messageHandlers.tape`. In a plain browser neither exists and the UI hides
// what only the app can do.

export type NativeMessage =
  | { type: "toggleRecording" }
  | { type: "copy"; text: string }
  | { type: "openExternal"; url: string };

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

export const native = {
  toggleRecording: () => post({ type: "toggleRecording" }),

  /** The app writes to the macOS pasteboard; the browser falls back to the Clipboard API. */
  async copy(text: string) {
    if (!post({ type: "copy", text })) await navigator.clipboard.writeText(text);
  },
};
