#!/usr/bin/env node
// Copies a checkout's browser extension to the folder the browser loads it from, stamped with its hash.
// Usage: node apps/daemon/scripts/sync-extension.ts <src: apps/extension> <dest>
import { syncExtension } from "../src/core/checkout.ts";

const [src, dest] = process.argv.slice(2);
if (!src || !dest) {
  console.error("usage: sync-extension.ts <src> <dest>");
  process.exit(2);
}
console.log(await syncExtension(src, dest));
