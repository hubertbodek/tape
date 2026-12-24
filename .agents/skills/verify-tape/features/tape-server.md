# Tape Server: an agent on another machine reads a recording

## Sub-features

- **The server** (`apps/server`): `node apps/server/src/main.ts`, or the Docker image (`apps/server/Dockerfile`, `compose.yaml`). Flat files under `TAPE_SERVER_DATA`. It reuses the daemon's `RecordingStore` and MCP tools.
- **Tokens**: on first start the server mints an owner token and prints it once, with `tape://connect-server?url=…&token=…`. `tokens.json` (0600) holds only sha256 hashes. Read tokens (one per machine) can call MCP and read recordings. Only the owner token can upload, delete or manage tokens. A read token on an owner route gets 403, a missing or revoked token gets 401, and a foreign `Origin` gets 403.
- **Connecting** (Settings → Server, `PUT /api/server {url, token}`): the daemon checks the token with `GET /api/info` and refuses read tokens. It keeps the token in `<TAPE_HOME>/server/config.json` (0600). The token never appears in `GET /api/server` or in Copy Diagnostics.
- **Modes**: Manual (the default) sends only on **Send & copy ref**. Auto sends each item made after Auto was switched on. Connecting sends nothing. An item made in Auto is named `tape://r/<id>` from its start (`upload.waiting`). At Stop the daemon sends the server a placeholder `meta.json` (status `processing`), so an agent given the ref straight away gets "the owner's Mac is still processing this recording", not "not found". **Keep on this Mac** on a waiting item, or switching to Manual, takes it out of the queue and removes the placeholder.
- **Upload queue** (`apps/daemon/src/daemon/remote.ts`, `<TAPE_HOME>/server/queue.json`): chunked and resumable, sha256-checked, small files first and the video last. It survives a lost network (`Offline · will resume`, backoff up to 60 s) and a daemon restart. A failure never blocks stopping a recording.
- **Retention**: the server deletes a copy 14 days after its last file arrived (`TAPE_SERVER_RETENTION_DAYS`, days or `never`; `apps/server/src/retention.ts`), at its start and hourly. The daemon asks hourly, at its start and before it updates a sent item (`remote.reconcile`) what the server still has. A cleared item is only on this Mac again: numbered ref, **Send & copy ref**.
- **What is sent**: a recording sends meta (without `number`), events, transcript, keyframes, OCR, poster and video. A screenshot sends events, `image.png`, `poster.jpg` and meta, and never `original.png` or the annotations. An edited `image.png` replaces the server's copy. Events go unchanged, so `#N` names the same event on both sides.
- **Remote MCP** (`POST /mcp`, Streamable HTTP, stateless, bearer token): the same tools as locally minus `save_frames`. Refs are `tape://r/<id>`, `/@0:09`, ranges, `#N` and `tape://latest`. `tape://42` is refused with a message. `get_frames` waits for the video (`meta.delivery.video: "pending"`) and says plainly when it has not arrived.
- **Viewer**: the recording and screenshot pages show the state in words (`Saved on this Mac`, `Agent can read events · Video 38%`, `On your server`, `Offline · will resume`, `Upload failed: …`) with Send & copy ref, Retry and Cancel. Library cards carry a mark. Copy ref gives `tape://r/<id>` once readable. Connect agent → **Remote machine** mints a read token and shows each agent's command. The state arrives on the existing stream (`STREAM.upload`, `STREAM.server`).

## How to get to it (user POV)

1. Start the server on another machine and copy the URL and owner token it prints.
2. In Tape: Settings → Server → paste both → **Test & save**.
3. Open a recording → **Send & copy ref**. The ref `tape://r/<id>` is on the clipboard.
4. Connect agent → **Remote machine** → name the machine → **Create token** → run the command shown on that machine.
5. Paste the ref to the agent there. It calls `get_recording`, then `get_network` and `get_frames`.

## Driving it with journey.ts (step 13d) and the automated tests

- `journey.ts` step 13d starts `apps/server/src/main.ts` on a free port with `TAPE_SERVER_DATA=$RUN/tape-server`. It reads the owner token from the first-start output, connects the run's daemon (`PUT /api/server`), clicks **Send & copy ref** on `/r/<id>` in the browser, and waits for `On your server`. It then compares the files byte for byte, mints a read token via `POST /api/server/tokens`, and connects a `StreamableHTTPClientTransport` to `<server>/mcp`. Next it checks `get_recording tape://r/<id>#N` (the same text as the local stdio MCP), `get_network`, `get_frames`, the `tape://42` refusal and `list_recordings`/`tape://latest`. It switches to Auto, records once more and reads the new ref over remote MCP right after Stop and again once it arrived. It sends a screenshot, checks the library mark and revokes the token. It then ages the screenshot on the server by 15 days, restarts the server and checks that only that copy is gone, and disconnects. Evidence: `evidence/server/` (first-start output and diagnostics with tokens redacted, file lists, the agent setup), `evidence/mcp/server-*.txt`, `evidence/frames/server-frame.jpg`, `evidence/ui/server-*.png`.
- `bun run --cwd apps/server test` (`apps/server/test/remote.test.ts`): two stores in one process. It covers reading before the video arrives and `get_frames` after, missing/revoked/read-on-owner tokens, an upload cut mid-video resuming byte-identical, a daemon restarted mid-queue, a screenshot without original or annotations, `tape://42`, `save_frames` absent, Auto only for new items, the Auto ref from the start with the server's "still processing" answer, keeping a waiting item on the Mac, the "not sent yet" message for an unknown id, Cancel and Disconnect.
- `e2e/viewer/server.e2e.ts` on `?data=server`: the marks, the words, Retry/Cancel/Send, the Settings card and Connect agent → Remote machine.

Single calls:

```sh
TOKEN=… ; SERVER=http://127.0.0.1:<port>
curl -s $SERVER/api/health
curl -s -X POST $SERVER/mcp -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_recordings","arguments":{}}}'
```

## Gotchas

- `/mcp` answers POST only (stateless, `enableJsonResponse`). A client must send `accept: application/json, text/event-stream`.
- The server prints its URL from `TAPE_SERVER_URL`, or `http://<hostname>:<port>`. Behind Docker or a proxy, set it to the address the Mac reaches.
- The local daemon makes only outbound requests. Nothing on the server ever calls the Mac.
- A server token never lands in a recording: `sanitize.ts` replaces `tape-<64 hex>` with `tape-[redacted]` in captured events, wherever the page put it. Pairing or minting a token while recording is safe.
- The `tape://connect-server` pairing link and Auto's clipboard copy after Stop need Tape.app (Swift). They are human steps until the app handles them.
