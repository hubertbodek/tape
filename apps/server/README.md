# Tape Server

Your own server for Tape recordings. You record on your Mac and send recordings here. An agent on another machine (a Linux box, a CI runner, a cloud VM) reads them over remote MCP, using the `tape://r/<id>` ref you paste. Your Mac can be asleep.

There is one owner and no accounts. All data lives in one directory as flat files. ffmpeg cuts the frames `get_frames` returns. The server does no transcoding, transcription or OCR, because your Mac has already done that and sends the results.

## Run it

### Docker

Build from the repository root, because the server reuses the daemon's store and MCP tools:

```sh
docker compose -f apps/server/compose.yaml up -d
docker compose -f apps/server/compose.yaml logs tape-server   # the owner token and pairing link
```

Before you start the server, set `TAPE_SERVER_URL` in `compose.yaml` to the address your Mac reaches it at. Recordings and tokens live in the `tape-data` volume, mounted at `/data`.

To run the image without compose:

```sh
docker build -f apps/server/Dockerfile -t tape-server .
docker run -d --name tape-server -p 47830:47830 -v tape-data:/data -e TAPE_SERVER_URL=http://my-server:47830 tape-server
```

### Node

You need Node 22.23.4 or later (the repository's `engines`) and `ffmpeg`/`ffprobe` on `PATH`. From the repository root:

```sh
bun install
TAPE_SERVER_URL=http://my-server:47830 node apps/server/src/main.ts
```

| Variable                      | Default                    | Meaning                                                    |
| ----------------------------- | -------------------------- | ---------------------------------------------------------- |
| `TAPE_SERVER_DATA`            | `~/.tape-server` (`/data`) | Where recordings and `tokens.json` live                    |
| `TAPE_SERVER_PORT`            | `47830`                    | Port to listen on                                          |
| `TAPE_SERVER_HOST`            | `0.0.0.0`                  | Address to bind                                            |
| `TAPE_SERVER_URL`             | `http://<hostname>:<port>` | The address printed in the pairing link                    |
| `TAPE_SERVER_RETENTION_DAYS`  | `14`                       | Days a recording stays after it was last sent, or `never`  |
| `TAPE_SERVER_ALLOWED_ORIGINS` | none                       | Comma-separated browser origins allowed to call the server |

The server speaks plain HTTP. Put it on a network you trust, or behind your own TLS proxy. It does not set up TLS, Tailscale or a public listener for you.

## Pair your Mac

On first start, the server creates an owner token and prints it once, with a pairing link:

```
  Tape Server is ready. Pair your Mac:
  Server URL:   http://my-server:47830
  Owner token:  tape-…
  Pairing link: tape://connect-server?url=…&token=…
```

In Tape, open **Settings → Server**, paste the URL and the token, and choose **Test & save**. The Mac keeps the token in `~/Library/Application Support/Tape/server/config.json` (under `TAPE_HOME`), which only you can read. It never shows the token again, and Copy Diagnostics leaves it out.

The server keeps only a hash of each token. If you lose the owner token, mint a new one on the server:

```sh
node apps/server/src/main.ts owner-token "MacBook"                                         # Node
docker compose -f apps/server/compose.yaml exec tape-server node apps/server/src/main.ts owner-token "MacBook"
```

## Send recordings

The Mac sends nothing until you ask it to.

- **Manual** (the default): on a recording or screenshot, choose **Send & copy ref**. The ref goes on the clipboard right away: `tape://r/<id>`, followed by the title when the item has one (`tape://r/<id>/coupon-returns-422`).
- **Auto**: every recording and screenshot made after you switch Auto on is sent when it is ready. Items made before that stay on the Mac. A recording made in Auto is named `tape://r/<id>` from its start, so the ref Tape copies at Stop already works on the other machine. Until the Mac has processed it, the server answers that the recording is still processing. To hold one item back, choose **Keep on this Mac** while it waits.

The upload is chunked and resumes where it stopped. It survives a lost network and a restart of the Mac's daemon. The small files go first (meta, events, transcript, OCR, keyframes, poster), so an agent can read the events and the transcript while the video is still uploading. `get_frames` waits for the video and says so plainly when the video has not arrived. A screenshot sends its picture (`image.png`, `poster.jpg`) with its page context (events and meta). The original capture and its annotations never leave the Mac. When you edit a screenshot again, the server's copy is replaced.

## How long recordings stay

The server deletes a recording 14 days after your Mac last sent something of it. There is no Trash on the server. Set `TAPE_SERVER_RETENTION_DAYS` to another number of days, or to `never`. The recording on your Mac follows the Mac's own **Data retention** setting. While it is still there, Tape offers **Send & copy ref** again, and the ref stays the same.

## Connect an agent on another machine

In Tape, open **Connect agent → Remote machine** and name the machine. This creates a read token for that machine and shows a ready command or config for each agent, for example:

```sh
claude mcp add -s user --transport http tape http://my-server:47830/mcp --header 'Authorization: Bearer tape-…'
```

A read token can call MCP and read every recording on the server, not only the one whose ref you pasted. It cannot send, delete or manage tokens. Revoke a machine's token there and only that machine loses access.

The server's MCP tools are the same as on the Mac, except `save_frames`, which writes to the agent's own disk. Refs name recordings by id: `tape://r/<id>`, `tape://r/<id>/@0:09`, `tape://r/<id>/@0:05-0:12`, `tape://r/<id>#12`, and `tape://latest`. A numbered ref like `tape://42` belongs to one Mac's library, so the server refuses it and asks for the `tape://r/<id>` ref. A `tape://r/<id>` the server does not have gets an answer that says the recording was not sent yet or was deleted there.

## HTTP API

| Route                                                | Who       | What                                                                   |
| ---------------------------------------------------- | --------- | ---------------------------------------------------------------------- |
| `GET /api/health`                                    | anyone    | `{ ok, name, version }`                                                |
| `POST /mcp`                                          | any token | Streamable HTTP MCP, stateless, one server per request                 |
| `GET /api/info`                                      | any token | Version, free space, recording count, which token this is              |
| `GET /api/recordings`, `GET /api/recordings/:id[/…]` | any token | Metadata, events, transcript, poster, image, video                     |
| `GET`/`PUT /api/uploads/:id/:file`                   | owner     | Upload status and chunks (`x-tape-total`, `x-tape-sha256`, `?offset=`) |
| `DELETE /api/recordings/:id`                         | owner     | Remove a recording from the server                                     |
| `GET`/`POST /api/tokens`, `DELETE /api/tokens/:id`   | owner     | List, mint and revoke tokens                                           |

Send tokens as `Authorization: Bearer <token>`. A request that carries an `Origin` header the server does not allow gets 403, which blocks a web page in your browser from calling the server.

## Develop

```sh
bun run --cwd apps/server test        # the daemon and a server, two stores, uploading to each other
bun run --cwd apps/server typecheck
```
