#!/usr/bin/env node
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { syncExtensionIfChanged } from "../core/checkout.ts";
import { EXTENSION_DIR, RELEASE } from "../core/layout.ts";
import { DEFAULT_PORT, tapeHome } from "../core/store.ts";
import { defaultLauncher, ownsLauncher, writeLauncher } from "./launcher.ts";
import { startDaemon } from "./server.ts";

const port = Number(process.env.TAPE_PORT ?? DEFAULT_PORT);

/** Whether something already listens on the daemon's port. */
function portTaken(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" }, () => (socket.destroy(), resolve(true)));
    socket.on("error", () => resolve(false));
  });
}

// The release app ships its extension in the bundle; the browser loads a copy from the support
// folder. After an app update the copy is replaced and stamped with the new hash, and the extension
// reloads itself when the daemon's hello carries that hash. Checkouts sync through `npm run tape:use`.
// The copy is complete before the daemon listens, so no hello can make the extension reload into
// half-copied files; when another daemon holds the port, its copy is left alone.
if (RELEASE && !(await portTaken())) {
  const dest = join(tapeHome(), "extension");
  try {
    const { hash, copied } = await syncExtensionIfChanged(EXTENSION_DIR, dest);
    if (copied) console.log(`[tape] extension ${hash} copied to ${dest}`);
  } catch (err) {
    console.error(`[tape] could not copy the extension to ${dest}: ${(err as Error).message}`);
  }
}

const daemon = await startDaemon({ port }).catch((err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[tape] port ${port} is taken; another daemon is probably running.`);
    process.exit(0);
  }
  throw err;
});

// Once it holds the port, the daemon points the MCP launcher agents register (launcher.ts) at its
// own MCP server, wherever the app moved, when it owns the launcher (see ownsLauncher); any other
// daemon only creates it when there is none, so the manual steps never name a missing file.
const launcher = defaultLauncher();
if (ownsLauncher || !existsSync(launcher.path)) {
  try {
    if (await writeLauncher(launcher)) console.log(`[tape] MCP launcher ${launcher.path} → ${launcher.entry}`);
  } catch (err) {
    console.error(`[tape] could not write the MCP launcher ${launcher.path}: ${(err as Error).message}`);
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    daemon.close().finally(() => process.exit(0));
  });
}
