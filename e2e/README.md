# Viewer and landing page e2e

End-to-end tests of the viewer (`apps/ui`) and the landing page (`apps/site`), written with [e2e](https://github.com/e2e-inc/e2e). Every test runs in Chromium and WebKit with fixed locators and no model.

| Suite    | Config             | App under test                                                                                                | Tests                                                                                                                  |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `viewer` | `viewer.config.ts` | Vite dev server in fixture mode (`?data=demo`, `worst`, `empty`, `huge`); no daemon                           | `viewer/`: library, recording, 320px worst case, light and dark screenshots                                            |
| `daemon` | `daemon.config.ts` | The built UI served by an isolated daemon from this checkout, one per browser, each with its own temp library | `daemon/`: player, view modes, renames, live updates, one stream, Copy link, Local AI titles, 320px, the window header |
| `site`   | `site.config.ts`   | The built landing page (`apps/site/dist`) on a static server                                                  | `site/`: content, links, reduced motion, share image, 320px, screenshot                                                |

Every app starts on a free port. The daemon suite never touches the Tape on :47823 or its library: `library.ts` makes a temp `TAPE_HOME` and `HOME` per browser, with stand-ins for the models and tools, and `fixtures/recording` holds a ready 30 s recording that tests copy in.

## Run

```sh
npm run build -w @tape/ui -w @tape/site   # the daemon and site suites test the build
npm run test:e2e -w @tape/e2e             # all three suites
npm run daemon -w @tape/e2e -- daemon/player.e2e.ts --target chromium   # one file, one browser
npm run viewer -w @tape/e2e -- --headed
```

The root `npm run test:e2e` builds first and runs these suites and the extension's. Browsers come from Playwright's cache; on a fresh machine run `npx e2e-web install chromium webkit`. Results, traces and logs land in `e2e/.e2e/`.

## Screenshots

`viewer/visual.e2e.ts` and `site/landing.e2e.ts` compare against images committed next to them, one per browser and OS (`*-darwin.png`, `*-linux.png`). A change that alters the look fails until the images are updated:

- macOS: `npm run viewer -w @tape/e2e -- viewer/visual.e2e.ts --update-snapshots` (and `npm run site -w @tape/e2e -- --update-snapshots`), then look at each changed image before committing it.
- Linux (CI's images): run the **Screenshots** workflow (`.github/workflows/screenshots.yml`) on the branch and commit the `*-linux.png` files from its `screenshots` artifact. GitHub offers the workflow only once it is on `main`; until then, run the same commands in the Playwright image CI matches, `mcr.microsoft.com/playwright:v1.65.1-noble`, and copy the `*-linux.png` files out.

The screenshot tests pin the clock, locale and time zone, so dates do not change the image.

## Agents

- **MCP**: `.mcp.json` registers `e2e mcp` on `agent.config.ts`, an isolated daemon with three recordings in its library. A coding agent opens a session, walks the viewer, and gets the test line for each action it takes.
- **Explore**: `npm run explore -w @tape/e2e -- "<goal>" --max-steps 8` lets an agent walk the same viewer toward a goal and report each defect it has evidence of, with screenshots, in `.e2e/explore/`. The agent is Claude Code on your own `claude` login, not an API key. Its adapter is not a dependency because it brings Claude Code's binary for every platform, so install it first without saving: `npm i --no-save -w @tape/e2e @e2e-dev/acp@0.1.5 @agentclientprotocol/claude-agent-acp@0.115.0`. Findings are leads: confirm each in the product, then add a test for the real ones.

## Writing a test

- Viewer behaviour that needs no daemon (layout, empty or worst-case data) goes in `viewer/` on a fixture dataset; anything that reads or writes the daemon (renames, the stream, the clipboard link, the player's video) goes in `daemon/`. Use the `recording` fixture from `daemon/test.ts`: it adds a fresh recording to the browser's library, so tests never share state.
- Find elements by role and name (`screen.getByRole("button", "Play")`). Read what no role shows (the video's state, data attributes) with the helpers in `daemon/player.ts` and `daemon/page.ts`, and wait on them with `expect.poll`.
- `verify-tape`'s `journey.ts` keeps what these suites cannot drive: the real extension's capture, MCP over stdio, transcription, first-run setup, a daemon restart, CLS on Slow 4G, retention and diagnostics.

`E2E_TELEMETRY_DISABLED=1` is set by every script here and in CI.
