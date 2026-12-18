# Feature map

The user-facing features of Tape, one file each. Every file has the same four sections:

- **Sub-features**: what the feature promises, as checkable behaviours.
- **How to get to it (user POV)**: the path a person takes, in the product's own words.
- **Driving it with \<harness\>**: the commands, endpoints and selectors that drive that path in an isolated run (`RUN=$(.agents/skills/verify-tape/scripts/launch.sh)`).
- **Gotchas**: what makes a journey pass for the wrong reason or fail for a reason outside the product.

| Feature                                           | File                                     | Automated?                                                                                                                    |
| ------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Browser capture: network, console, clicks, typing | [browser-capture.md](browser-capture.md) | Yes: `journey.ts` (the proven default)                                                                                        |
| Agent reads a recording over MCP                  | [mcp-tools.md](mcp-tools.md)             | Yes: `journey.ts`, `mcp.sh`                                                                                                   |
| Local voiceover transcription                     | [transcription.md](transcription.md)     | Yes: `journey.ts` (synthetic voice)                                                                                           |
| Library and recording viewer                      | [viewer-ui.md](viewer-ui.md)             | Yes: `e2e/` suites (Chromium, WebKit); `journey.ts` for the captured recording, live updates and CLS; `ui-screenshots.ts`     |
| Recording from the menu bar app                   | [recording.md](recording.md)             | Daemon side yes; app capture is a human step                                                                                  |
| First-run setup and doctor                        | [setup.md](setup.md)                     | Yes: `journey.ts` (fixture model server); TCC and System Settings are human steps                                             |
| Data retention and Settings                       | [retention.md](retention.md)             | Yes: `journey.ts` (seeded older library); the app's ⌘, and menu item are human steps                                          |
| Screenshots with browser context                  | [screenshots.md](screenshots.md)         | Daemon, extension, MCP and viewer yes: `journey.ts`, `e2e/`; capture, thumbnail and the editor in Tape.app are human steps    |
| Tape Server: remote MCP from another machine      | [tape-server.md](tape-server.md)         | Yes: `journey.ts` step 13d, `apps/server` tests, `e2e/viewer/server.e2e.ts`; the pairing link and the Docker image are manual |

A journey proves a feature only through the user's path, with its side effects checked (see SKILL.md → Evidence). When a journey fails, fix the product or the setup; keep the check as strict as the user's expectation.

Adding a feature: copy the four headings, name the harness in the third one, and add a row above.
