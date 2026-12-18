// How the configs start Tape's apps: each one with this Node, from the checkout, on a free port.
import { join } from "node:path";

export const repo = join(import.meta.dirname, "..");
export const node = process.execPath;
export const ui = join(repo, "apps/ui");
export const daemonMain = join(repo, "apps/daemon/src/daemon/main.ts");

/** The port nothing answers on: requests the viewer's fixtures do not cover fail at once, never reach the user's Tape. */
export const NO_DAEMON = "1";
