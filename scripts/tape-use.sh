#!/bin/zsh
# Makes one checkout the Tape that runs on this Mac, and stops every other one.
#
#   npm run tape:use                  this worktree
#   npm run tape:use -- main          the main checkout, fast-forwarded to origin first
#   npm run tape:use -- <branch|path> the worktree that has that branch, or that folder
#
#   --rebuild   rebuild Tape.app even when its Swift code is unchanged
#   --force     switch even while a recording is running (it is lost)
#   --yes       run without a terminal (agents, scripts); see below
#
# What stays put between switches, so nothing has to be granted or reloaded by hand:
#   ~/Applications/Tape.app                         one app, signed with a local identity
#   ~/Library/Application Support/Tape/checkout     link to the live checkout (the app's TapeRoot)
#   ~/Library/Application Support/Tape/extension    the extension the browser loads (unpacked, once)
# The library (~/Library/Application Support/Tape/recordings) is shared by every checkout.
#
# Without a terminal on stdin (a coding agent's shell, a script) it refuses unless given --yes:
# it replaces the Tape the user is running, so an agent runs it only when the user asked.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
SUPPORT="$HOME/Library/Application Support/Tape"
LINK="$SUPPORT/checkout"
EXT_DIR="$SUPPORT/extension"
APP="${TAPE_APP_DEST:-$HOME/Applications}/Tape.app"
PORT=47823
BUNDLE_ID=app.tape.recorder
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

TARGET="" REBUILD=0 FORCE=0 YES=0
for arg in "$@"; do
  case "$arg" in
    --rebuild) REBUILD=1 ;;
    --force) FORCE=1 ;;
    --yes) YES=1 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) TARGET="$arg" ;;
  esac
done

step() { print -P "%F{cyan}▸%f $*"; }
note() { print -P "  %F{245}$*%f"; }
die() { print -P "%F{red}✗%f $*" >&2; exit 1; }

if [[ ! -t 0 ]] && (( ! YES )); then
  die "not run from a terminal, so not switching.
  This stops the Tape the user is running (app and daemon on :$PORT) and starts it from $HERE.
  Agents: run it only when the user asked for it, then add --yes (npm run tape:use -- --yes).
  To prove a change without touching the user's Tape, use the verify-tape skill."
fi

# One switch at a time: agents in several worktrees may call this together.
mkdir -p "$SUPPORT"
LOCK="$SUPPORT/.tape-use.lock"
mkdir "$LOCK" 2>/dev/null || die "another tape:use is running (remove $LOCK if it is stale)"
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

# ---------- which checkout ----------
main_worktree() { git -C "$HERE" worktree list --porcelain | awk '/^worktree /{ sub(/^worktree /, ""); print; exit }'; }
if [[ -z "$TARGET" ]]; then
  ROOT="$HERE"
elif [[ "$TARGET" == "main" ]]; then
  ROOT="$(main_worktree)"
  DEFAULT="$(git -C "$ROOT" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')"
  DEFAULT="${DEFAULT:-main}"
  BRANCH="$(git -C "$ROOT" symbolic-ref --short HEAD 2>/dev/null || true)"
  if [[ "$BRANCH" != "$DEFAULT" ]]; then
    note "$ROOT is on '${BRANCH:-detached HEAD}', not $DEFAULT; using it as it is"
  elif [[ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]]; then
    note "$ROOT has uncommitted changes; not pulling"
  else
    step "Updating $ROOT to origin/$DEFAULT"
    git -C "$ROOT" fetch --quiet origin "$DEFAULT"
    git -C "$ROOT" merge --ff-only --quiet "origin/$DEFAULT" || note "cannot fast-forward; using local $DEFAULT"
  fi
elif [[ -d "$TARGET" ]]; then
  ROOT="$(git -C "$TARGET" rev-parse --show-toplevel)"
else
  ROOT="$(git -C "$HERE" worktree list --porcelain | awk -v b="branch refs/heads/$TARGET" '
    /^worktree /{ w = substr($0, 10) } $0 == b { print w; exit }')"
  [[ -n "$ROOT" ]] || die "no worktree has branch '$TARGET' (git worktree list)"
fi
[[ -f "$ROOT/apps/daemon/src/daemon/main.ts" ]] || die "$ROOT is not a Tape checkout"
LABEL="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD) @ $(git -C "$ROOT" rev-parse --short HEAD)"
step "Using $LABEL  ($ROOT)"

# ---------- prepare it before stopping anything ----------
if [[ ! -d "$ROOT/node_modules" || "$ROOT/package-lock.json" -nt "$ROOT/node_modules/.package-lock.json" ]]; then
  step "npm install"
  (cd "$ROOT" && npm install --no-audit --no-fund --loglevel=error)
fi
step "Building the UI"
(cd "$ROOT" && npx turbo run build --filter=@tape/ui --output-logs=errors-only) >/dev/null

WANT_HASH="$(TAPE_ROOT_LINK="$LINK" "$HERE/apps/macos/build.sh" --hash "$ROOT/apps/macos")"
HAVE_HASH="$(/usr/libexec/PlistBuddy -c 'Print :TapeBuildHash' "$APP/Contents/Info.plist" 2>/dev/null || true)"
if (( REBUILD )) || [[ "$WANT_HASH" != "$HAVE_HASH" ]]; then
  step "Building Tape.app (Swift code differs from the installed app)"
  TAPE_ROOT_LINK="$LINK" "$HERE/apps/macos/build.sh" "$ROOT/apps/macos" 2>&1 | grep -E '^(Installed|warning|error)|error:' || true
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :TapeBuildHash' "$APP/Contents/Info.plist" 2>/dev/null)" == "$WANT_HASH" ]] ||
    die "Tape.app build failed; run: $HERE/apps/macos/build.sh $ROOT/apps/macos"
else
  note "Tape.app is up to date (build $HAVE_HASH)"
fi

# ---------- stop every running Tape ----------
HEALTH="$(curl -sf --max-time 2 "http://127.0.0.1:$PORT/api/health" || true)"
if [[ -n "$HEALTH" ]] && ! print -r -- "$HEALTH" | grep -q '"recording":null'; then
  (( FORCE )) || die "a recording is running; stop it first (or pass --force)"
fi

step "Stopping running Tape apps and daemons"
wait_gone() { for _ in {1..30}; do kill -0 "$@" 2>/dev/null || return 0; sleep 0.1; done; kill -KILL "$@" 2>/dev/null || true; }
APP_PIDS=(${(f)"$(pgrep -f '/Tape\.app/Contents/MacOS/Tape$' || true)"})
if (( ${#APP_PIDS} )); then
  for pid in $APP_PIDS; do note "app   $pid  $(ps -o command= -p "$pid" | sed 's#/Contents/MacOS/Tape$##')"; done
  kill -TERM $APP_PIDS 2>/dev/null || true
  wait_gone $APP_PIDS
fi
DAEMON_PID="$(lsof -tiTCP:$PORT -sTCP:LISTEN 2>/dev/null | head -1 || true)"
if [[ -n "$DAEMON_PID" ]]; then
  CMD="$(ps -o command= -p "$DAEMON_PID")"
  # A checkout's daemon, or a release Tape.app's bundled one (it can outlive its app, which may be renamed).
  [[ "$CMD" == *daemon/main.ts* ||
     "$CMD" == *.app/Contents/Resources/bin/node\ *.app/Contents/Resources/daemon/main.mjs ||
     "$CMD" == *.app/Contents/Helpers/node\ *.app/Contents/Resources/daemon/main.mjs ]] ||
    die "port $PORT is held by something else: $CMD"
  note "daemon $DAEMON_PID  ${CMD#* }"
  KILL=("$DAEMON_PID")
  # `npm run dev` runs it under `node --watch`, which would start it again on the next file change.
  PARENT="$(ps -o ppid= -p "$DAEMON_PID" | tr -d ' ')"
  [[ "$(ps -o command= -p "$PARENT" 2>/dev/null)" == *--watch*daemon/main.ts* ]] && KILL+=("$PARENT")
  kill -TERM $KILL 2>/dev/null || true
  wait_gone $KILL
fi

# ---------- point everything at the checkout ----------
ln -sfn "$ROOT" "$LINK"
EXT_HASH="$(node "$HERE/apps/daemon/scripts/sync-extension.ts" "$ROOT/apps/extension" "$EXT_DIR")"

# Old copies of Tape.app (in worktrees, scratch folders) stay registered for tape:// links.
"$LSREGISTER" -dump 2>/dev/null | sed -n 's/^path: *\(.*Tape\.app\) (0x[0-9a-f]*)$/\1/p' | sort -u | while read -r p; do
  [[ "$p" == "$APP" ]] || "$LSREGISTER" -u "$p" 2>/dev/null || true
done
"$LSREGISTER" -f "$APP" 2>/dev/null || true

if UI_URL="$(defaults read "$BUNDLE_ID" uiURL 2>/dev/null)"; then
  defaults delete "$BUNDLE_ID" uiURL
  note "cleared uiURL ($UI_URL); the window shows the daemon's build again"
fi

# ---------- start it ----------
step "Starting Tape"
open "$APP"
HEALTH=""
for _ in {1..100}; do
  HEALTH="$(curl -sf --max-time 1 "http://127.0.0.1:$PORT/api/health" || true)"
  [[ -n "$HEALTH" ]] && break
  sleep 0.1
done
[[ -n "$HEALTH" ]] || die "daemon did not answer on :$PORT; see ~/Library/Logs/Tape/daemon.log"
RUNNING="$(print -r -- "$HEALTH" | node -e 'const h = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(h.checkout?.path ?? "")')"
[[ -z "$RUNNING" || "$(realpath "$RUNNING")" == "$(realpath "$ROOT")" ]] ||
  die "the daemon on :$PORT runs $RUNNING, not $ROOT"

print -P "%F{green}✓%f Tape runs $LABEL"
note "app        $APP"
note "checkout   $LINK → $ROOT"
note "extension  $EXT_DIR  (version $EXT_HASH)"
note "           loaded unpacked from this folder, it reconnects and reloads itself within 30 s"
