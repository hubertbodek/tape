#!/usr/bin/env bash
# Stops what launch.sh started for one run. Evidence always survives.
#
#   .agents/skills/verify-tape/scripts/cleanup.sh <run-dir>              # stop the daemon, keep everything
#   .agents/skills/verify-tape/scripts/cleanup.sh <run-dir> --purge-data # also delete <run>/home, chromium-profile, extension and app copies
#
# Kills only the PID recorded in <run>/run.env, and only if that process is this run's daemon
# (node …/daemon/main.ts, or the release app copy's daemon/main.mjs, listening on the run's port).
# Never touches :47823 or the user's Tape.app.
# <run>/evidence is never deleted.
set -euo pipefail
RUN="${1:?usage: cleanup.sh <run-dir> [--purge-data]}"
RUN="$(cd "$RUN" && pwd)"
# shellcheck disable=SC1091
source "$RUN/run.env"

pid="${TAPE_DAEMON_PID:-}"
if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
  cmd="$(ps -o command= -p "$pid" || true)"
  listens="$(lsof -nP -a -p "$pid" -iTCP:"$TAPE_PORT" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ ("$cmd" == *"daemon/main.ts"* || "$cmd" == "$RUN/app/"*"daemon/main.mjs"*) && -n "$listens" && "$TAPE_PORT" != "47823" ]]; then
    kill -TERM "$pid"
    for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
    echo "stopped daemon $pid on :$TAPE_PORT"
  else
    echo "pid $pid is not this run's daemon ($cmd); left alone" >&2
  fi
else
  echo "daemon already stopped"
fi

# Chromium launched by journey.ts closes with it; this catches a crashed run's leftovers, scoped to this run's profile.
pkill -f -- "--user-data-dir=$RUN/chromium-profile" 2>/dev/null && echo "closed leftover Chromium for this run" || true

# The run's copy of a release app must not end up answering tape:// links.
if [[ -d "$RUN/app/Tape.app" ]]; then
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$RUN/app/Tape.app" 2>/dev/null || true
fi

if [[ "${2:-}" == "--purge-data" ]]; then
  for d in home fake-home chromium-profile extension media app; do
    target="$RUN/$d"
    [[ "$target" == "$RUN/"* && -e "$target" ]] && rm -rf "$target" && echo "removed $target"
  done
fi

if [[ -d "$RUN/evidence" ]]; then
  echo "evidence kept: $RUN/evidence ($(find "$RUN/evidence" -type f | wc -l | tr -d ' ') files)"
fi
