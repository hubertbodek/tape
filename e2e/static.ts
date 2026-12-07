// A static file server for a built site, as GitHub Pages serves it: node static.ts <dir> <port>.
// The landing page's targets start one each (astro preview refuses a second server for the same project).
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

const [dir, port] = process.argv.slice(2);
if (!dir || !port) throw new Error("usage: node static.ts <dir> <port>");
const root = resolve(dir);
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".xml": "application/xml",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname));
  let file = join(root, path);
  if (!file.startsWith(root)) return void res.writeHead(403).end();
  if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, "index.html");
  if (!(await stat(file).catch(() => null))?.isFile()) return void res.writeHead(404).end("Not found");
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}).listen(Number(port), "127.0.0.1");
