# Viewer e2e

End-to-end tests of the viewer (`apps/ui`), written with [e2e](https://github.com/e2e-inc/e2e). Every test runs in Chromium and WebKit with fixed locators and no model.

| Suite    | Config             | App under test                                                                                                                        | Tests                                                                                                                                        |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer` | `viewer.config.ts` | A production build of the UI that keeps its fixtures (`?data=demo`, `worst`, `empty`, `huge`), served by `viewer.serve.ts`; no daemon | `viewer/`: library, recording, 320px worst case, light and dark screenshots                                                                  |
| `daemon` | `daemon.config.ts` | The built UI served by an isolated daemon from this checkout, one per browser, each with its own temp library                         | `daemon/`: player, view modes, renames, live updates, one stream, Copy ref and tape:// deep links, Local AI titles, 320px, the window header |

Every app starts on a free port. Tests run four at a time, any test beside any other (`fullyParallel`), in CI too, where the runner would otherwise use one worker. There are no retries (a test that needs one is flaky) and no traces by default: recording one after every step cost more than the steps, so rerun a failing test with `--trace` to see its steps. The daemon suite never touches the Tape on :47823 or its library: `library.ts` makes a temp `TAPE_HOME` and `HOME` per browser, with stand-ins for the models and tools, and `fixtures/recording` holds a ready 30 s recording that tests copy in.

## Run

```sh
npm run build -w @tape/ui                 # the daemon suite tests the build
npm run test:e2e -w @tape/e2e             # both suites
npm run daemon -w @tape/e2e -- daemon/player.e2e.ts --target chromium   # one file, one browser
npm run viewer -w @tape/e2e -- --headed
```

The root `npm run test:e2e` builds first and runs these suites and the extension's. `viewer.serve.ts` builds the viewer suite's own copy of the UI each run (a few seconds), so it never tests a stale build. A suite splits across machines with `--target` and `--shard <i>/<n>`. Browsers come from Playwright's cache; on a fresh machine run `npx e2e-web install chromium webkit`. Results, traces and logs land in `e2e/.e2e/`.

## Screenshots

`viewer/visual.e2e.ts` compares against images committed next to it, one per browser and OS (`*-darwin.png`, `*-linux.png`). A change that alters the look fails until the images are updated:

- macOS: `npm run viewer -w @tape/e2e -- viewer/visual.e2e.ts --update-snapshots`, then look at each changed image before committing it.
- Linux (CI's images): run the **Screenshots** workflow (`.github/workflows/screenshots.yml`) on the branch and commit the `*-linux.png` files from its `screenshots` artifact. GitHub offers the workflow only once it is on `main`; until then, run the same `docker run` command as that workflow in the CI image (`CI_IMAGE` in `.github/workflows/ci.yml`, pinned by digest), and copy the `*-linux.png` files out.

The screenshot tests pin the clock, locale and time zone, so dates do not change the image.

## Agents

- **MCP**: `.mcp.json` registers `e2e mcp` on `agent.config.ts`, an isolated daemon with three recordings in its library. A coding agent opens a session, walks the viewer, and gets the test line for each action it takes.
- **Explore**: `npm run explore -w @tape/e2e -- "<goal>" --max-steps 8` lets an agent walk the same viewer toward a goal and report each defect it has evidence of, with screenshots, in `.e2e/explore/`. `--agent skeptic` cross-checks every number on screen; `--agent fuzzer` runs the input matrix the goal names. The agent is Claude Code on your own `claude` login, not an API key. Its adapter is not a dependency because it brings Claude Code's binary for every platform, so install it first without saving: `npm i --no-save -w @tape/e2e @e2e-dev/acp@0.1.5 @agentclientprotocol/claude-agent-acp@0.115.0`. Findings are leads: confirm each in the product, then add a test for the real ones.

## Bug bash

Run one before a release, or after a large viewer change. It needs the Explore adapter above.

```sh
npm run bugbash -w @tape/e2e                      # every charter
npm run bugbash -w @tape/e2e -- changed rename    # some of them
```

`bugbash.ts` builds the UI, then runs its charters four at a time, each an `e2e explore` on its own daemon and library: `changed` (what the branch changed since `origin/main`; its planner may end it early when no user can see the change), `library`, `player`, `rename` and `requests`. A charter takes up to 15 minutes of your Claude Code usage (`rename` took 6). Logs, `summary.md`, screenshots and videos land in `.e2e/bugbash/`; a full bash clears the previous one's first. Stopping the script stops its charters.

Findings are leads, not bugs. Prove each one as the e2e skill's `references/bug-bash.md` says (steps 4 to 7):

1. Merge duplicates. Drop the findings the screenshot contradicts, the fixture explains, or the code says are intended.
2. Write a repro for each one left in `bugbash/<slug>.e2e.ts`, tagged `bugbash`: the steps as `agent.act`, the expected behaviour as a closing `agent.assert`. Run it from `e2e/` with `npx e2e run bugbash/<slug>.e2e.ts --config explore.config.ts --output .e2e/bugbash/verify-<slug>`. It must fail on the reported defect. One that passes twice did not reproduce: delete it.
3. Fix the bug. Once the repro passes, rewrite it with locators and `expect` (below) into `viewer/` or `daemon/`, where CI runs it, and delete the repro. The merge suites never select `bugbash/`.

## Writing a test

- Viewer behaviour that needs no daemon (layout, empty or worst-case data) goes in `viewer/` on a fixture dataset; anything that reads or writes the daemon (renames, the stream, the clipboard link, the player's video) goes in `daemon/`. Use the `recording` fixture from `daemon/test.ts`: it adds a fresh recording to the browser's library, so tests never share state. Other tests add and rename recordings in that library while yours runs, and the library page shows them live: a test that depends on where cards sit (a scroll position, a drag) asks for `own` instead, a daemon with a library of its own (`daemon/own.ts`).
- Find elements by role and name (`screen.getByRole("button", "Play")`). Read what no role shows (the video's state, data attributes) with the helpers in `daemon/player.ts` and `daemon/page.ts`, and wait on them with `expect.poll`.
- Never read a value once where the page sets it a moment later (an observer, a stream event, a clipboard write): poll it. A check on how long something takes runs on the page's clock (`browser.clock`), never the machine's, which a loaded CI runner slows.
- `verify-tape`'s `journey.ts` keeps what these suites cannot drive: the real extension's capture, MCP over stdio, transcription, first-run setup, a daemon restart, CLS on Slow 4G, retention and diagnostics.

`E2E_TELEMETRY_DISABLED=1` is set by every script here and in CI.
