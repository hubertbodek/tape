// A daemon of the test's own, on a library no other test writes to. For the checks that depend on where the cards sit
// (a scroll position, a drag): on the shared daemon, every other test's recording and rename reaches the library page
// and moves its cards. Starting one costs about half a second, so only those tests ask for it (`own` in test.ts).
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { daemonMain, node, repo } from "../apps.ts";
import { makeLibrary, type Library } from "../library.ts";

export interface OwnDaemon {
  /** The daemon's origin, as http://127.0.0.1:<port>. */
  readonly url: string;
  readonly library: Library;
}

/** A port free right now. The daemon may still lose it to another process before it listens: `start` then tries again. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/**
 * Waits until the spawned daemon says it listens, or exits. Its own log line, not a health check: another process that
 * took the port first would answer one. No budget of its own: the test's timeout ends a start that hangs.
 */
async function listening(port: number, output: () => string, exited: () => boolean): Promise<boolean> {
  while (!exited()) {
    if (output().includes(`listening on http://localhost:${port} `)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

/** Starts a daemon from this checkout on a library seeded with `seed` recordings, runs `use`, then stops it. */
export async function withOwnDaemon(seed: number, use: (daemon: OwnDaemon) => Promise<void>): Promise<void> {
  const library = await makeLibrary(Array.from({ length: seed }, () => undefined));
  try {
    for (let attempt = 1; ; attempt++) {
      const port = await freePort();
      const url = `http://127.0.0.1:${port}`;
      const daemon = spawn(node, [daemonMain], {
        cwd: repo,
        env: { PATH: process.env.PATH, ...library.env, TAPE_PORT: String(port), TAPE_URL: url },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      daemon.stdout.on("data", (d) => (output += d));
      daemon.stderr.on("data", (d) => (output += d));
      const exit = once(daemon, "exit");
      let exited = false;
      void exit.then(
        () => (exited = true),
        (err: Error) => {
          output += String(err); // a spawn error: no daemon to wait for
          exited = true;
        },
      );
      try {
        if (
          await listening(
            port,
            () => output,
            () => exited,
          )
        ) {
          await use({ url, library });
          return;
        }
        // It exits at once when another process took the port first (main.ts), which a new port gets past.
        if (attempt === 3) throw new Error(`the test's own daemon did not start on ${url}:\n${output}`);
      } finally {
        // SIGKILL, not SIGTERM: a graceful stop waits for the page's open requests (the video, the stream), and the
        // page closes only after this fixture, so the two would wait on each other. Its library is deleted next.
        if (!exited) {
          daemon.kill("SIGKILL");
          await exit;
        }
      }
    }
  } finally {
    await library.dispose();
  }
}
