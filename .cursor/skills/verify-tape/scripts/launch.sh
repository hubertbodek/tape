#!/usr/bin/env bash
# Starts an isolated Tape daemon for verification and prints the run directory.
#
#   .cursor/skills/verify-tape/scripts/launch.sh            # new run under $TAPE_VERIFY_ROOT
#   TAPE_VERIFY_PORT=47901 .cursor/skills/verify-tape/scripts/launch.sh
#
# Isolation: its own port (never 47823), its own TAPE_HOME, and a fake HOME for the daemon process,
# so "Connect agent → Add" and trash moves stay inside the run. Whisper models are read (only read)
# from the user's models folder through TAPE_WHISPER_MODEL / TAPE_VAD_MODEL.
#
# Writes <run>/run.env (sourceable) and <run>/daemon.log. Ready signal: GET /api/health → {"ok":true}.
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
ROOT="${TAPE_VERIFY_ROOT:-${TMPDIR:-/tmp}/tape-verify}"
mkdir -p "$ROOT"
ROOT="$(cd "$ROOT" && pwd)" # normalised: no trailing or doubled slashes, so paths compare exactly
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"
RUN="$ROOT/$RUN_ID"
REAL_HOME_DATA="$HOME/Library/Application Support/Tape"

free_port() {
  node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'
}
PORT="${TAPE_VERIFY_PORT:-$(free_port)}"
if [[ "$PORT" == "47823" ]]; then
  echo "refusing: 47823 belongs to the user's Tape.app daemon" >&2
  exit 2
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "refusing: port $PORT is already taken" >&2
  exit 2
fi

mkdir -p "$RUN/home" "$RUN/fake-home" "$RUN/evidence"
case "$RUN/home" in "$REAL_HOME_DATA"*) echo "refusing: TAPE_HOME would be the real library" >&2; exit 2 ;; esac

MODEL="${TAPE_WHISPER_MODEL:-$REAL_HOME_DATA/models/ggml-large-v3-turbo.bin}"
VAD="${TAPE_VAD_MODEL:-$REAL_HOME_DATA/models/ggml-silero-v5.1.2.bin}"

if [[ ! -f "$REPO/apps/ui/dist/index.html" ]]; then
  echo "building apps/ui (dist missing)…" >&2
  (cd "$REPO" && npm run build >"$RUN/ui-build.log" 2>&1)
fi

cat >"$RUN/run.env" <<ENV
TAPE_VERIFY_RUN='$RUN'
TAPE_VERIFY_REPO='$REPO'
TAPE_HOME='$RUN/home'
TAPE_PORT='$PORT'
TAPE_URL='http://localhost:$PORT'
TAPE_WHISPER_MODEL='$MODEL'
TAPE_VAD_MODEL='$VAD'
ENV

# The daemon gets a fake HOME so nothing it does can reach the user's real home directory.
(
  cd "$REPO"
  env HOME="$RUN/fake-home" TAPE_HOME="$RUN/home" TAPE_PORT="$PORT" TAPE_URL="http://localhost:$PORT" \
    TAPE_WHISPER_MODEL="$MODEL" TAPE_VAD_MODEL="$VAD" \
    PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" \
    nohup node apps/daemon/src/daemon/main.ts >"$RUN/daemon.log" 2>&1 &
  echo $! >"$RUN/daemon.pid"
)
echo "TAPE_DAEMON_PID='$(cat "$RUN/daemon.pid")'" >>"$RUN/run.env"

for _ in $(seq 1 100); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q '"ok":true'; then
    echo "$RUN"
    exit 0
  fi
  if ! kill -0 "$(cat "$RUN/daemon.pid")" 2>/dev/null; then
    echo "daemon exited; see $RUN/daemon.log" >&2
    cat "$RUN/daemon.log" >&2
    exit 1
  fi
  sleep 0.1
done
echo "daemon not healthy after 10 s; see $RUN/daemon.log" >&2
exit 1
