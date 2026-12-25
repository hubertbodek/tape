#!/usr/bin/env node
// Stands in for the `tailscale` CLI in a verify-tape run, so the run never changes what the user's own Tailscale serves.
// launch.sh copies it to <run>/bin/tailscale and gives the daemon TAPE_TAILSCALE. It answers the calls the daemon makes
// (apps/daemon/src/daemon/tailscale.ts) and keeps what is served in serve.json next to itself.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = join(import.meta.dirname, "serve.json");
const HOST = "studio.tail1234.ts.net";
const args = process.argv.slice(2);
let served;
try {
  served = JSON.parse(readFileSync(file, "utf8"));
} catch {
  served = {};
}

const peer = (name, OS, Online) => ({ HostName: name, DNSName: `${name}.tail1234.ts.net.`, OS, Online });
const [command, sub] = args;
if (command === "status") {
  console.log(
    JSON.stringify({
      BackendState: "Running",
      Self: { DNSName: `${HOST}.`, OS: "macOS", Online: true },
      CertDomains: [HOST],
      Peer: { a: peer("linux-box", "linux", true), b: peer("old-laptop", "macOS", false), c: peer("phone", "iOS", true) },
    }),
  );
} else if (command === "serve" && sub === "status") {
  const web = Object.entries(served).map(([port, Proxy]) => [`${HOST}:${port}`, { Handlers: { "/": { Proxy } } }]);
  console.log(JSON.stringify(web.length ? { Web: Object.fromEntries(web) } : {}));
} else if (command === "serve") {
  const port = args.map((a) => a.match(/^--https?=(\d+)$/)?.[1]).find(Boolean);
  if (!port) {
    console.error(`fake tailscale: no port in ${args.join(" ")}`);
    process.exit(1);
  }
  if (args.at(-1) === "off") delete served[port];
  else served[port] = args.at(-1);
  writeFileSync(file, JSON.stringify(served));
} else {
  console.error(`fake tailscale: unexpected ${args.join(" ")}`);
  process.exit(1);
}
