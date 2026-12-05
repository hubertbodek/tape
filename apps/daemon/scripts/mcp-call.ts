// Calls one Tape MCP tool over stdio, like an agent would.
//   node scripts/mcp-call.ts get_recording '{"recording":"http://localhost:47823/r/<id>"}' [imageDir]
// Images are written to imageDir (default: current dir) and printed as paths.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [tool, json = "{}", imageDir = "."] = process.argv.slice(2);
if (!tool) {
  console.error("usage: node scripts/mcp-call.ts <tool> '<json args>' [imageDir]");
  process.exit(2);
}
const client = new Client({ name: "mcp-call", version: "1" });
// The SDK passes only HOME/PATH/USER-style variables to the child by default; forward TAPE_* so
// TAPE_HOME=<dir> reads that data root instead of the default library.
const tapeEnv = Object.fromEntries(
  Object.entries(process.env).filter((e): e is [string, string] => e[0].startsWith("TAPE_") && e[1] !== undefined),
);
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "..", "src", "mcp", "main.ts")], env: tapeEnv }),
);
const res = (await client.callTool({ name: tool, arguments: JSON.parse(json) })) as {
  content: Array<{ type: string; text?: string; data?: string }>;
  isError?: boolean;
};
mkdirSync(imageDir, { recursive: true });
let n = 0;
for (const c of res.content) {
  if (c.type === "text") console.log(c.text);
  else if (c.type === "image") {
    const p = join(imageDir, `${tool}-${++n}.jpg`);
    writeFileSync(p, Buffer.from(c.data!, "base64"));
    console.log(`[image → ${p}]`);
  }
}
await client.close();
process.exit(res.isError ? 1 : 0);
