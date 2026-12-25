#!/usr/bin/env node
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { syncExtensionIfChanged } from "../core/checkout.ts";
import { EXTENSION_DIR, RELEASE } from "../core/layout.ts";
import { DEFAULT_PORT, tapeHome } from "../core/store.ts";
import { defaultLauncher, ownsLauncher, writeLauncher } from "./launcher.ts";
import { startDaemon } from "./server.ts";
import { createTailscale, noTailscale } from "./tailscale.ts";

const port = Number(process.env.TAPE_PORT ?? DEFAULT_PORT);

/** Whether something already listens on the daemon's port. */
function portTaken(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" }, () => (socket.destroy(), resolve(true)));
    socket.on("error", () => resolve(false));
  });
}

// The browser loads the extension unpacked from <TAPE_HOME>/extension, the folder the setup screen shows.
// Release: the app ships it in the bundle; after an app update the copy is replaced and stamped with the
// new hash, and the extension reloads itself when the daemon's hello carries that hash.
// Checkout: `bun run tape:use` keeps the copy in sync; the daemon only creates it when it is missing
// (a fresh home, an isolated run).
// The copy is complete before the daemon listens, so no hello can make the extension reload into
// half-copied files; when another daemon holds the port, its copy is left alone.
const extensionCopy = join(tapeHome(), "extension");
if ((RELEASE || (!existsSync(extensionCopy) && existsSync(EXTENSION_DIR))) && !(await portTaken())) {
  try {
    const { hash, copied } = await syncExtensionIfChanged(EXTENSION_DIR, extensionCopy);
    if (copied) console.log(`[tape] extension ${hash} copied to ${JSON.stringify(extensionCopy)}`);
  } catch (err) {
    console.error(`[tape] could not copy the extension to ${JSON.stringify(extensionCopy)}: ${(err as Error).message}`);
  }
}

const shutdown = () => daemon.close().finally(() => process.exit(0));
// An isolated run (TAPE_HOME) must not change what the user's own Tailscale serves; TAPE_TAILSCALE gives it a CLI to use.
const tailscale = process.env.TAPE_HOME && !process.env.TAPE_TAILSCALE ? noTailscale : createTailscale();
const machinesPort = process.env.TAPE_MACHINES_PORT ? Number(process.env.TAPE_MACHINES_PORT) : undefined;
const daemon = await startDaemon({ port, tailscale, machinesPort, onShutdown: () => void shutdown() }).catch(
  (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[tape] port ${port} is taken; another daemon is probably running.`);
      process.exit(0);
    }
    throw err;
  },
);

// Once it holds the port, the daemon points the MCP launcher agents register (launcher.ts) at its
// own MCP server, wherever the app moved, when it owns the launcher (see ownsLauncher); any other
// daemon only creates it when there is none, so the manual steps never name a missing file.
const launcher = defaultLauncher();
if (ownsLauncher || !existsSync(launcher.path)) {
  try {
    if (await writeLauncher(launcher))
      console.log(`[tape] MCP launcher ${JSON.stringify(launcher.path)} → ${JSON.stringify(launcher.entry)}`);
  } catch (err) {
    console.error(`[tape] could not write the MCP launcher ${JSON.stringify(launcher.path)}: ${(err as Error).message}`);
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void shutdown());
