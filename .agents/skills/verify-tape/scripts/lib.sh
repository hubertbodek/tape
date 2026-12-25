# Shared by launch.sh, move-app.sh and cleanup.sh. Source it; it defines functions only.

# start_app_daemon <run> <Tape.app> <port> <whisper-model> <vad-model>
# Starts a release app's daemon the way Daemon.swift does: the bundled Node running
# Contents/Resources/daemon/main.mjs from Contents/Resources, with a launchd-like environment whose
# PATH has no checkout and no Homebrew, and a fake HOME. It runs under sandbox-exec with
# <run>/no-homebrew.sb (written by launch.sh), as on a Mac without Homebrew. Writes <run>/daemon.pid;
# appends to daemon.log.
# Like Daemon.swift it passes TAPE_APP_BINARY, the app's own binary for `Tape --ocr`, here through a
# probe (<run>/bin/Tape) that logs each call to <run>/ocr-calls.log and then runs that binary, so the
# journey sees the daemon used it. Tailscale is the run's stand-in (fake-tailscale.mjs, written by launch.sh), its port
# read from run.env. TAPE_VERIFY_OCR=0 in the caller's environment gives the daemon TAPE_OCR=0.
start_app_daemon() {
  local run="$1" app="$2" port="$3" model="$4" vad="$5"
  mkdir -p "$run/bin"
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>%q\nexec %q "$@"\n' "$run/ocr-calls.log" "$app/Contents/MacOS/Tape" >"$run/bin/Tape"
  chmod +x "$run/bin/Tape"
  local machines_port
  machines_port="$(sed -n "s/^TAPE_MACHINES_PORT='\(.*\)'$/\1/p" "$run/run.env")"
  (
    local res="$app/Contents/Resources" helpers="$app/Contents/Helpers"
    cd "$res"
    env -i HOME="$run/fake-home" USER="${USER:-}" TMPDIR="${TMPDIR:-/tmp}" PATH="$helpers:/usr/bin:/bin:/usr/sbin:/sbin" \
      TAPE_HOME="$run/home" TAPE_PORT="$port" TAPE_URL="http://localhost:$port" \
      TAPE_WHISPER_MODEL="$model" TAPE_VAD_MODEL="$vad" TAPE_APP_BINARY="$run/bin/Tape" \
      TAPE_TAILSCALE="$run/bin/tailscale.mjs" TAPE_MACHINES_PORT="$machines_port" \
      ${TAPE_VERIFY_OCR:+TAPE_OCR="$TAPE_VERIFY_OCR"} \
      nohup /usr/bin/sandbox-exec -f "$run/no-homebrew.sb" "$helpers/node" "$res/daemon/main.mjs" >>"$run/daemon.log" 2>&1 &
    echo $! >"$run/daemon.pid"
  )
}

# wait_healthy <run> <port>: up to 10 s for GET /api/health → {"ok":true}; prints the log and fails otherwise.
wait_healthy() {
  local run="$1" port="$2"
  for _ in $(seq 1 100); do
    curl -fsS "http://127.0.0.1:$port/api/health" 2>/dev/null | grep -q '"ok":true' && return 0
    if ! kill -0 "$(cat "$run/daemon.pid")" 2>/dev/null; then
      echo "daemon exited; see $run/daemon.log" >&2
      cat "$run/daemon.log" >&2
      return 1
    fi
    sleep 0.1
  done
  echo "daemon not healthy after 10 s; see $run/daemon.log" >&2
  return 1
}

# stop_run_daemon <run>: kills TAPE_DAEMON_PID from run.env, only if it is this run's daemon
# (node …/daemon/main.ts, or the run's release app copy's daemon/main.mjs, listening on the run's port).
stop_run_daemon() {
  local run="$1" pid cmd listens
  # shellcheck disable=SC1091
  source "$run/run.env"
  pid="${TAPE_DAEMON_PID:-}"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    cmd="$(ps -o command= -p "$pid" || true)"
    listens="$(lsof -nP -a -p "$pid" -iTCP:"$TAPE_PORT" -sTCP:LISTEN 2>/dev/null || true)"
    if [[ ("$cmd" == *"daemon/main.ts"* || "$cmd" == "$run/app/"*"daemon/main.mjs"*) && -n "$listens" && "$TAPE_PORT" != "47823" ]]; then
      kill -TERM "$pid"
      for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
      echo "stopped daemon $pid on :$TAPE_PORT"
    else
      echo "pid $pid is not this run's daemon ($cmd); left alone" >&2
      return 1
    fi
  else
    echo "daemon already stopped"
  fi
}
