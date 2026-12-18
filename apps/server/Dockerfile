# Tape Server in a container. Build from the repository root, since the server reuses the daemon's store and MCP tools:
#   docker build -f apps/server/Dockerfile -t tape-server .
# or `docker compose -f apps/server/compose.yaml up -d`. See apps/server/README.md.
# Bun only installs: Node runs the server (AGENTS.md → Bun and Node).
FROM docker.io/oven/bun:1.4.5 AS bun

FROM docker.io/library/node:24-slim

# ffprobe reads a video's length and ffmpeg cuts the frames get_frames returns. Nothing else is installed: the server
# does no transcoding, transcription or OCR (the Mac sends those results).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# The versions bun.lock pins, for the server and the daemon code it reuses. A frozen lockfile needs every workspace's
# package.json, so they all come along; only those two are installed.
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY package.json bun.lock bunfig.toml ./
COPY apps/daemon/package.json apps/daemon/
COPY apps/extension/package.json apps/extension/
COPY apps/macos/package.json apps/macos/
COPY apps/server/package.json apps/server/
COPY apps/site/package.json apps/site/
COPY apps/ui/package.json apps/ui/
COPY e2e/package.json e2e/
RUN bun install --production --frozen-lockfile --filter @tape/server --filter @tape/daemon \
  && bun pm cache rm

# Node runs the TypeScript sources directly. Only the daemon's store, refs and MCP tools come along: no capture,
# no transcription, no viewer.
COPY apps/daemon/src/core apps/daemon/src/core
COPY apps/daemon/src/mcp apps/daemon/src/mcp
COPY apps/server/src apps/server/src

ENV NODE_ENV=production \
  TAPE_SERVER_DATA=/data \
  TAPE_SERVER_HOST=0.0.0.0 \
  TAPE_SERVER_PORT=47830
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 47830
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.TAPE_SERVER_PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/server/src/main.ts"]
