#!/usr/bin/env node
import { connect } from "node:net";
import { join } from "node:path";
import { syncExtensionIfChanged } from "../core/checkout.ts";
import { EXTENSION_DIR, RELEASE } from "../core/layout.ts";
import { DEFAULT_PORT, tapeHome } from "../core/store.ts";
import { defaultLauncher, writeLauncher } from "./launcher.ts";
import { startDaemon } from "./server.ts";

const port = Number(process.env.TAPE_PORT ?? DEFAULT_PORT);

/** Whether something already listens on the daemon's port. */
function portTaken(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" }, () => (socket.destroy(), resolve(true)));
    socket.on("error", () => resolve(false));
  });
}

// Before it listens, the daemon that gets the port prepares what other programs pick up from the
// support folder; when another daemon holds the port, its copies are left alone.
// - The MCP launcher (launcher.ts) agents register now runs this Tape's MCP server, wherever the app
//   moved. A checkout daemon started by hand on the shared library (no TAPE_ROOT from Tape.app, no
//   TAPE_HOME of its own) leaves it to the app, so agents never end up on a stray worktree.
// - The release app ships its extension in the bundle; the browser loads a copy from the support
//   folder. After an app update the copy is replaced and stamped with the new hash, and the
//   extension reloads itself when the daemon's hello carries that hash. Checkouts sync through
//   `npm run tape:use`. The copy is complete before the daemon listens, so no hello can make the
//   extension reload into half-copied files.
if ((RELEASE || process.env.TAPE_ROOT || process.env.TAPE_HOME) && !(await portTaken())) {
  const launcher = defaultLauncher();
  try {
    if (await writeLauncher(launcher)) console.log(`[tape] MCP launcher ${launcher.path} → ${launcher.entry}`);
  } catch (err) {
    console.error(`[tape] could not write the MCP launcher ${launcher.path}: ${(err as Error).message}`);
  }
  if (RELEASE) {
    const dest = join(tapeHome(), "extension");
    try {
      const { hash, copied } = await syncExtensionIfChanged(EXTENSION_DIR, dest);
      if (copied) console.log(`[tape] extension ${hash} copied to ${dest}`);
    } catch (err) {
      console.error(`[tape] could not copy the extension to ${dest}: ${(err as Error).message}`);
    }
  }
}

const daemon = await startDaemon({ port }).catch((err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[tape] port ${port} is taken; another daemon is probably running.`);
    process.exit(0);
  }
  throw err;
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    daemon.close().finally(() => process.exit(0));
  });
}
