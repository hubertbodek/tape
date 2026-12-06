#!/usr/bin/env bash
# Moves a release run's app copy to another folder and starts its daemon again from there, as a
# person does who drags Tape.app from Downloads into Applications and opens it.
#
#   .agents/skills/verify-tape/scripts/move-app.sh <run-dir>
#
# Only for runs launched with TAPE_VERIFY_APP. Stops the run's daemon (the same checks as
# cleanup.sh), moves the app to <run>/app/Applications/Tape.app, starts it like launch.sh, updates
# TAPE_VERIFY_APP and TAPE_DAEMON_PID in run.env and prints the new app path after the ready signal.
set -euo pipefail
RUN="${1:?usage: move-app.sh <run-dir>}"
RUN="$(cd "$RUN" && pwd)"
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
# shellcheck disable=SC1091
source "$RUN/run.env"
[[ -n "${TAPE_VERIFY_APP:-}" && -d "$TAPE_VERIFY_APP" ]] || { echo "refusing: $RUN has no release app copy" >&2; exit 2; }
NEW="$RUN/app/Applications/Tape.app"
[[ "$TAPE_VERIFY_APP" != "$NEW" ]] || { echo "refusing: the app is already at $NEW" >&2; exit 2; }

stop_run_daemon "$RUN" >&2
mkdir -p "$(dirname "$NEW")"
mv "$TAPE_VERIFY_APP" "$NEW"
start_app_daemon "$RUN" "$NEW" "$TAPE_PORT" "$TAPE_WHISPER_MODEL" "$TAPE_VAD_MODEL"
sed -i '' -e "s|^TAPE_VERIFY_APP=.*|TAPE_VERIFY_APP='$NEW'|" -e "s|^TAPE_DAEMON_PID=.*|TAPE_DAEMON_PID='$(cat "$RUN/daemon.pid")'|" "$RUN/run.env"
wait_healthy "$RUN" "$TAPE_PORT"
echo "$NEW"
