# Remote machines: an agent on another machine reads the library

## Sub-features

- **Adding a machine** (Connect agent → **Remote machine**): Tape lists the computers in the user's Tailscale network, without phones and tablets, online ones first. **Add** (or a typed name) makes a token and shows each agent's setup once. The name is a label: the token works from any machine in the network that has it.
- **The address**: a listener of its own on `127.0.0.1:47824` (`apps/daemon/src/daemon/machines.ts`), which `tailscale serve` gives an address inside the user's network, HTTPS when the network has certificates. It exists only while a machine is on the list and the daemon runs. A port that forwards to anything else is never touched: Tape takes the next free one the first time, and says so later.
- **What answers there**: `POST /mcp` with a machine's token (Streamable HTTP, stateless). No token, a wrong or a removed one gets 401, any `Origin` 403, everything else 404 or 405. None of the daemon's own API is behind it.
- **What an agent reads**: every recording and screenshot, by the same refs as on this Mac, except a recording still running ("still being recorded"). Every tool but `save_frames`. At most four calls run at a time; the rest wait.
- **Tokens**: `machines.json` (0600) in `TAPE_HOME` holds SHA-256 hashes only. The secret is in neither `GET /api/machines` nor Copy Diagnostics, and `sanitize.ts` takes it out of captured events. **Remove** stops it at once.
- **When it cannot work**, the dialog says why: Tailscale not installed, not running, or a refusal with the link where the user allows it.

## How to get to it (user POV)

1. Tape window → **Connect agent** → **Remote machine**.
2. **Add** next to the machine → copy the command for the agent → run it on that machine.
3. Paste a `tape://` ref to the agent there.

## Driving it with journey.ts (step 13d) and the automated tests

- `launch.sh` gives the daemon `TAPE_TAILSCALE=$RUN/bin/tailscale.mjs` (`scripts/fake-tailscale.mjs`: a network with `linux-box`, `old-laptop` and a phone) and a free `TAPE_MACHINES_PORT`. What it "serves" is in `$RUN/bin/serve.json`.
- `journey.ts` step 13d clicks **Add linux-box**, takes the address and token out of the command shown, reads the recording with a `StreamableHTTPClientTransport` against the served target, checks the refusals, the file, the diagnostics and the open list's **Last read**, then clicks **Remove**. Evidence: `evidence/mcp/remote-*.txt`, `evidence/frames/remote-overview.jpg`, `evidence/ui/remote-machine.png`.
- `apps/daemon/test/machines.test.ts`: a restart, a taken port, Tailscale stopped, missing or refusing, a running recording, two machines.
- `e2e/viewer/machines.e2e.ts`: the dialog on fixtures (`?data=demo`, `empty`, `one`, `worst`).

## Over the real Tailscale

Ask the user first: it adds a `tailscale serve` port to their Mac while the daemon runs.

```sh
tailscale serve status --json > /tmp/serve-before.json
TAPE_HOME=$(mktemp -d) TAPE_PORT=47911 TAPE_URL=http://localhost:47911 \
  TAPE_TAILSCALE=$(which tailscale) TAPE_MACHINES_PORT=47844 node apps/daemon/src/daemon/main.ts
```

Add the machine at `http://localhost:47911/connect`, run the command there, ask the agent for `tape://latest`. Stop the daemon with SIGTERM, and compare `tailscale serve status --json` with the saved one: they must be the same.

## Gotchas

- A daemon with `TAPE_HOME` set uses no Tailscale at all unless `TAPE_TAILSCALE` names a CLI, so an isolated run cannot change the user's.
- `tailscale serve` keeps its configuration after the process that set it is killed with SIGKILL. The address then answers 502 until Tape starts again.
- `claude mcp add` refuses a second `tape`. A Mac that has Tape itself already has one.
