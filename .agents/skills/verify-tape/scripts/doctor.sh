#!/usr/bin/env bash
# Read-only health check. Changes nothing, starts nothing, kills nothing.
#
#   .agents/skills/verify-tape/scripts/doctor.sh            # machine + repo prerequisites
#   .agents/skills/verify-tape/scripts/doctor.sh <run-dir>  # plus the isolated daemon of that run
#
# Exit 0 when everything the automated journey needs is present; 1 otherwise. Lines start with
# ok / WARN / FAIL. WARN items only block the parts that need them.
set -uo pipefail

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
REAL="$HOME/Library/Application Support/Tape"
fail=0
ok() { echo "ok    $*"; }
warn() { echo "WARN  $*"; }
bad() { echo "FAIL  $*"; fail=1; }

v="$(node -v 2>/dev/null || true)"
if [[ -z "$v" ]]; then bad "node not found"; else
  node -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&(b>23||(b===23&&c>=4)))?0:1)' \
    && ok "node $v (>=22.23.4, runs .ts directly)" || bad "node $v is older than 22.23.4"
fi
for t in ffmpeg ffprobe; do
  p="$(command -v $t || ls /opt/homebrew/bin/$t 2>/dev/null || true)"
  [[ -n "$p" ]] && ok "$t $p" || bad "$t missing (brew install ffmpeg)"
done
p="$(command -v whisper-cli || ls /opt/homebrew/bin/whisper-cli 2>/dev/null || true)"
[[ -n "$p" ]] && ok "whisper-cli $p" || warn "whisper-cli missing: transcription will fail (brew install whisper-cpp)"
[[ -f "${TAPE_WHISPER_MODEL:-$REAL/models/ggml-large-v3-turbo.bin}" ]] && ok "whisper model present" || warn "whisper model missing: transcript status will be 'failed'"
[[ -f "${TAPE_VAD_MODEL:-$REAL/models/ggml-silero-v5.1.2.bin}" ]] && ok "VAD model present" || warn "VAD model missing (optional)"
command -v say >/dev/null && ok "say (synthetic voiceover)" || warn "say missing: journey runs with --no-speech only"

[[ -d "$REPO/node_modules/playwright" && -d "$REPO/node_modules/@modelcontextprotocol/sdk" ]] && ok "node_modules installed" || bad "node_modules missing (bun install)"
[[ -f "$REPO/apps/ui/dist/index.html" ]] && ok "apps/ui/dist built" || warn "apps/ui/dist missing: launch.sh builds it; the daemon serves a 'UI is not built' page otherwise"
ls "$HOME/Library/Caches/ms-playwright" 2>/dev/null | grep -q '^chromium-' && ok "Playwright Chromium installed" || bad "Playwright Chromium missing (bunx playwright install chromium)"

# The user's own Tape: report only.
if lsof -nP -iTCP:47823 -sTCP:LISTEN >/dev/null 2>&1; then
  ok "user's daemon is on :47823 (leave it alone; the journey uses its own port)"
else
  ok ":47823 free (user's Tape.app not running; still never use that port)"
fi
pgrep -f 'Tape.app/Contents/MacOS/Tape' >/dev/null && ok "Tape.app running (user's)" || echo "info  Tape.app not running"
[[ -d "$REAL/recordings" ]] && echo "info  user's library exists at $REAL/recordings — never read or write it"

if [[ $# -ge 1 ]]; then
  RUN="$1"
  if [[ ! -f "$RUN/run.env" ]]; then bad "$RUN/run.env not found"; else
    # shellcheck disable=SC1091
    source "$RUN/run.env"
    if kill -0 "$TAPE_DAEMON_PID" 2>/dev/null; then ok "isolated daemon pid $TAPE_DAEMON_PID alive"; else bad "isolated daemon pid $TAPE_DAEMON_PID not running"; fi
    if [[ -n "${TAPE_VERIFY_APP:-}" ]]; then
      cmd="$(ps -o command= -p "$TAPE_DAEMON_PID" 2>/dev/null || true)"
      [[ "$cmd" == "$TAPE_VERIFY_APP/Contents/Helpers/node $TAPE_VERIFY_APP/Contents/Resources/daemon/main.mjs" ]] &&
        ok "daemon runs the release app's bundled Node and daemon ($TAPE_VERIFY_APP)" || bad "daemon is not the release app's: $cmd"
      for t in ffmpeg ffprobe whisper-cli; do
        [[ -x "$TAPE_VERIFY_APP/Contents/Helpers/$t" ]] && ok "release app ships Helpers/$t" || bad "release app has no Helpers/$t"
      done
    fi
    h="$(curl -fsS "http://127.0.0.1:$TAPE_PORT/api/health" 2>/dev/null || true)"
    if echo "$h" | grep -q '"ok":true'; then ok "health :$TAPE_PORT $h"; else bad "no health on :$TAPE_PORT"; fi
    grep -qF "data: \"$TAPE_HOME/recordings\")" "$RUN/daemon.log" && ok "daemon data root is $TAPE_HOME/recordings" || bad "daemon log does not show the isolated data root"
    curl -fsS "http://127.0.0.1:$TAPE_PORT/" 2>/dev/null | grep -q 'not built' && warn "daemon serves the 'UI is not built' page" || ok "viewer UI served"
  fi
fi
exit $fail
