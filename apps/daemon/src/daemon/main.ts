#!/usr/bin/env node
import { join } from "node:path";
import { syncExtensionIfChanged } from "../core/checkout.ts";
import { EXTENSION_DIR, RELEASE } from "../core/layout.ts";
import { DEFAULT_PORT, tapeHome } from "../core/store.ts";
import { startDaemon } from "./server.ts";

const port = Number(process.env.TAPE_PORT ?? DEFAULT_PORT);
const daemon = await startDaemon({ port }).catch((err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[tape] port ${port} is taken; another daemon is probably running.`);
    process.exit(0);
  }
  throw err;
});

// The release app ships its extension in the bundle; the browser loads a copy from the support
// folder. After an app update the copy is replaced and stamped with the new hash, and the extension
// reloads itself when the daemon's hello carries that hash. Checkouts sync through `npm run tape:use`.
// Only once the port is ours: a daemon that loses it to a running one leaves that one's copy alone.
if (RELEASE) {
  const dest = join(tapeHome(), "extension");
  try {
    const { hash, copied } = await syncExtensionIfChanged(EXTENSION_DIR, dest);
    if (copied) console.log(`[tape] extension ${hash} copied to ${dest}`);
  } catch (err) {
    console.error(`[tape] could not copy the extension to ${dest}: ${(err as Error).message}`);
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    daemon.close().finally(() => process.exit(0));
  });
}
