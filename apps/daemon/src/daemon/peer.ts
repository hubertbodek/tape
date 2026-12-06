// Names the browser on the other end of the extension's WebSocket.
//
// The extension can only name its browser from navigator.userAgentData, and Chromium forks often
// report themselves as Google Chrome there (Helium does). The process that owns the socket knows
// better: on macOS its executable sits inside the browser's app bundle.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** "/Applications/Helium.app/Contents/MacOS/Helium" → "Helium". Helper apps nest inside the browser's bundle, so the outermost .app wins. */
export function appNameFromPath(path: string): string | undefined {
  const m = path.match(/\/([^/]+)\.app\//);
  return m?.[1];
}

/** The app's name with the Chromium version the extension reported: ("Helium", "Google Chrome 148") → "Helium 148". */
export function browserLabel(app: string, reported: string): string {
  const version = reported.match(/\s(\d+)$/)?.[1];
  return version ? `${app} ${version}` : app;
}

/** The app owning the TCP connection from 127.0.0.1:`remotePort` to this process, or undefined when it cannot be told. */
export async function appOwningPort(remotePort: number, timeoutMs = 2000): Promise<string | undefined> {
  if (process.platform !== "darwin" || !Number.isInteger(remotePort) || remotePort <= 0) return undefined;
  try {
    // Both ends of the loopback connection match; the end that is not this process is the browser.
    const { stdout } = await run("/usr/sbin/lsof", ["-nP", `-iTCP@127.0.0.1:${remotePort}`, "-sTCP:ESTABLISHED", "-Fp"], {
      timeout: timeoutMs,
    });
    const pid = stdout
      .split("\n")
      .filter((l) => l.startsWith("p"))
      .map((l) => Number(l.slice(1)))
      .find((p) => p > 0 && p !== process.pid);
    if (!pid) return undefined;
    const { stdout: exe } = await run("/bin/ps", ["-o", "comm=", "-p", String(pid)], { timeout: timeoutMs });
    return appNameFromPath(exe.trim());
  } catch {
    return undefined;
  }
}
