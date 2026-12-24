#!/usr/bin/env node
// Runs a Tape Server: `node src/main.ts` (or the Docker image). Settings come from the environment:
//   TAPE_SERVER_DATA   where recordings and tokens live (default ~/.tape-server; /data in the image)
//   TAPE_SERVER_PORT   default 47830
//   TAPE_SERVER_HOST   default 0.0.0.0
//   TAPE_SERVER_URL    the address other machines use, printed in the pairing link (default http://<hostname>:<port>)
//   TAPE_SERVER_RETENTION_DAYS   days a recording stays after it was last sent, or "never" (default 14)
//   TAPE_SERVER_ALLOWED_ORIGINS  comma-separated origins a browser page may call from (default none)
//
// `node src/main.ts owner-token [name]` mints another owner token (a lost one cannot be shown again) and exits.
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseRetentionDays } from "./retention.ts";
import { DEFAULT_PORT, startTapeServer } from "./server.ts";
import { TokenStore } from "./tokens.ts";

const data = process.env.TAPE_SERVER_DATA ?? join(homedir(), ".tape-server");
const port = Number(process.env.TAPE_SERVER_PORT ?? DEFAULT_PORT);
const publicUrl = (p: number) => (process.env.TAPE_SERVER_URL ?? `http://${hostname()}:${p}`).replace(/\/+$/, "");

function pairing(url: string, secret: string, title: string): string {
  const link = `tape://connect-server?url=${encodeURIComponent(url)}&token=${encodeURIComponent(secret)}`;
  return [
    "",
    `  ${title}`,
    `  Server URL:   ${url}`,
    `  Owner token:  ${secret}`,
    `  Pairing link: ${link}`,
    "",
    "  Paste the URL and token into Tape → Settings → Server on your Mac, or open the link there.",
    "  The token is shown this once; the server keeps only its hash.",
    "",
  ].join("\n");
}

if (process.argv[2] === "owner-token") {
  const tokens = await TokenStore.open(join(data, "tokens.json"));
  const minted = await tokens.mint(process.argv[3] ?? "Owner", "owner");
  console.log(pairing(publicUrl(port), minted.secret, `A new owner token (${minted.id}).`));
  process.exit(0);
}

const server = await startTapeServer({
  data,
  port,
  host: process.env.TAPE_SERVER_HOST,
  retentionDays: parseRetentionDays(process.env.TAPE_SERVER_RETENTION_DAYS),
  allowedOrigins: process.env.TAPE_SERVER_ALLOWED_ORIGINS?.split(",")
    .map((o) => o.trim())
    .filter(Boolean),
});
const url = publicUrl(server.port);
console.log(`[tape-server] listening on port ${server.port} (data: ${JSON.stringify(data)})`);
// First start: no owner yet, so mint one and print how to pair the Mac.
if (!server.tokens.hasOwner()) {
  const owner = await server.tokens.mint("Owner", "owner");
  console.log(pairing(url, owner.secret, "Tape Server is ready. Pair your Mac:"));
}

const shutdown = () => void server.close().finally(() => process.exit(0));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, shutdown);
