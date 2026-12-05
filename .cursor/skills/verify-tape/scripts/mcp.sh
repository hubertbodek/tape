#!/usr/bin/env bash
# Calls one Tape MCP tool over stdio against a run's isolated library, like an agent would.
#
#   .cursor/skills/verify-tape/scripts/mcp.sh <run-dir> get_recording '{"recording":"<id>"}' [imageDir]
#
# Wraps apps/daemon/scripts/mcp-call.ts with the run's TAPE_HOME / TAPE_PORT / TAPE_URL, so links
# point at the run's port and the user's library is never read.
set -euo pipefail
RUN="${1:?usage: mcp.sh <run-dir> <tool> '<json>' [imageDir]}"
shift
# shellcheck disable=SC1091
source "$RUN/run.env"
export TAPE_HOME TAPE_PORT TAPE_URL
exec node "$TAPE_VERIFY_REPO/apps/daemon/scripts/mcp-call.ts" "$@"
