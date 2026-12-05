#!/usr/bin/env node
import { DEFAULT_PORT } from "../core/store.ts";
import { startDaemon } from "./server.ts";

const port = Number(process.env.TASMA_PORT ?? DEFAULT_PORT);
const daemon = await startDaemon({ port }).catch((err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[tasma] port ${port} is taken; another daemon is probably running.`);
    process.exit(0);
  }
  throw err;
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    daemon.close().finally(() => process.exit(0));
  });
}
