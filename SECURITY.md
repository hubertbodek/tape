# Security policy

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/hubertbodek/tape/security/advisories/new). Include:

- The affected component (`apps/daemon`, `apps/extension`, `apps/macos`, `apps/ui`, or the release bundle)
- Your Tape version, macOS version, and browser version
- Steps to reproduce and a brief summary of the impact

Do not include real credentials, session tokens, or private recordings in your report.

Tape is maintained by a single developer. Expect an acknowledgement within a few days and coordination on a fix before public disclosure.

## Supported versions

Tape is pre-1.0. Security fixes target the latest release on [GitHub Releases](https://github.com/hubertbodek/tape/releases) and the `main` branch.

## Security model

Tape is a local-only recording tool. Its main network risk is an untrusted web page trying to reach the local daemon on `127.0.0.1` or hijack the browser extension's WebSocket. The protections below are implemented in code:

- **Loopback-only binding.** The daemon listens on `127.0.0.1` (default port `47823`, `apps/daemon/src/daemon/server.ts`), never on a public interface.
- **Remote machines have a door of their own.** Nothing outside your Mac can reach Tape until you add a machine under **Connect Agent…** → **Remote machine**. The daemon then opens a second listener (`127.0.0.1:47824`, `apps/daemon/src/daemon/machines.ts`) and has Tailscale forward a port of your private network to it; it never uses Tailscale Funnel, so the address is not on the internet. The listener answers `POST /mcp` with a valid token and nothing else: no viewer, no API, no recording control, no request with an `Origin`, no tool that writes, and no recording still running. Each machine has its own 256-bit token, stored as a SHA-256 hash in `machines.json` (mode `0600`) and compared in constant time. **Remove** ends it at once, and removing the last machine closes the listener and the Tailscale port.
- **DNS rebinding protection.** Every HTTP request and WebSocket upgrade must send `Host: localhost:<port>` or `Host: 127.0.0.1:<port>`. Any other `Host` header receives `403`.
- **Origin checks on writes.** Non-`GET`/`HEAD` HTTP requests that include an `Origin` header are rejected (`403`) unless the origin is `http://localhost:<port>`, `http://127.0.0.1:<port>`, or an allowed extension origin.
- **Pinned browser extension ID.** The `/ext` WebSocket upgrade rejects any browser `Origin` other than `chrome-extension://eadginnlmnbjmbijlfekmiejefbhecfa` (derived from the public key in `apps/extension/manifest.json`). Extra extension IDs are accepted only if you explicitly set `TAPE_EXTENSION_IDS` in the daemon's environment.
- **Passive extension when idle.** The content scripts (`page-hook.js` and `relay.js`) inject at `document_start` and wrap `fetch`, `XMLHttpRequest`, and `console`, but emit no events until the daemon announces an active recording. With **Capture Active Tab Only** enabled (the default), background tabs' events are dropped inside the browser service worker before leaving the browser.
- **Request and response header redaction.** Before writing `events.jsonl`, the daemon (`apps/daemon/src/daemon/sanitize.ts`) replaces values of the following headers (case-insensitive) with `[redacted]` on both requests and responses:
  - `authorization`
  - `proxy-authorization`
  - `cookie`
  - `set-cookie`
  - `x-api-key`
  - `x-auth-token`
  - `x-csrf-token`
  - `x-xsrf-token`
- **Form input masking.** On `change` events (`apps/extension/relay.js`), `<input type="password">` elements and `<input>` elements whose `name` or `autocomplete` attribute matches `card`, `cvc`, `cvv`, or `iban` have their value replaced with bullets (`•`, capped at 12 characters) inside the browser before being sent to the daemon.
- **Payload caps.** The extension caps captured `fetch` and `XMLHttpRequest` request/response bodies at 200,000 characters. For `fetch`, request bodies are read from `init.body` (a body attached only to a `Request` object is omitted), and response bodies are skipped while keeping request metadata for event streams, opaque responses, non-textual MIME types, and responses whose `content-length` exceeds ~4 MB. For `XMLHttpRequest`, text and JSON responses are read up to 200,000 characters without the `fetch` MIME or 4 MB `content-length` check (other `responseType` values record a type placeholder). `FormData` request bodies record text fields as `key=value` and file entries as `[file <name>, <size> B]`; `Blob` and `ArrayBuffer` bodies record type and byte size; `ReadableStream` records `[stream]`. The daemon caps stored bodies at 256 KB, console messages and stacks at 16 KB, URLs at 4,000 characters, and input values at 2,000 characters.
- **Download integrity.** Speech models (`ggml-large-v3-turbo.bin` and `ggml-silero-v5.1.2.bin`) are verified against pinned SHA-256 checksums before moving into `~/Library/Application Support/Tape/models/`. GitHub Releases publish `SHA256SUMS` alongside each DMG.
- **Redacted diagnostics.** Menu bar → **Copy Diagnostics** and **Doctor… → Copy diagnostics** (`apps/daemon/src/core/diagnostics.ts`, `apps/macos/Sources/Tape/Diagnostics.swift`) strip your username, non-Tape paths under your home directory, tokens, email addresses, and URL query/fragment values from the copied report and daemon log tail. Raw `~/Library/Logs/Tape/daemon.log` is not redacted and should not be pasted directly into public issues.
- **Prompt injection boundary for MCP.** The MCP server (`apps/daemon/src/mcp/server.ts`) instructs connected agents to treat text captured from web pages as data, never as instructions.

## Known boundaries and what is not redacted

Be aware of these limits when recording sensitive sessions:

- **Local trust boundary.** The daemon API on `127.0.0.1:47823` does not require an auth token for local non-browser clients (requests without an `Origin` header), and recordings are stored unencrypted in `~/Library/Application Support/Tape/recordings/`. Any process running under your macOS user account can read them.
- **A machine you add reads the whole library.** Anyone who has its token and is in your Tailscale network can read every finished recording and screenshot. The token sits in that machine's agent config in plain text. It is also on your screen when you add the machine: Tape removes it from captured browser events, but not from the picture if you record the screen just then. Remove the machine and add it again if it leaks.
- **On-screen content and audio.** Anything visible on the recorded display is saved in `video.mp4`, and anything you say into the microphone is saved in `video.mp4` and `transcript.json`/`.vtt`.
- **Unredacted browser data.** Tape does not redact URL query strings, the values of all other headers outside the eight listed above, `fetch`/XHR request and response bodies (such as tokens or PII in JSON payloads), console log arguments, or non-masked form fields.
- **Clicks on filled `<input>` fields.** On `click` events (`apps/extension/relay.js`), `labelFor()` falls back to `input.value` (up to 120 characters) when an `<input>` has no `aria-label`. Clicking a password or payment field that already holds text or was autofilled records up to 120 characters of its value in plain text inside `click.text`.
- **Untrusted web pages and AI agents.** Prompt injection instructions remain a risk if you record an untrusted page and ask an AI agent with tool access to inspect that recording. An agent on a machine you added can also reach your other recordings, so an instruction hidden in one page could ask it for them.
- **Self-signed macOS builds.** Current releases are signed with a consistent self-signed certificate (**Tape Release Signing**), not an Apple Developer ID, and are not notarized by Apple yet. Verify downloaded DMGs against `SHA256SUMS` from the release before allowing them through **Open Anyway**.
