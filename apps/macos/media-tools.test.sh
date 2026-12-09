#!/bin/zsh
# Checks that media-tools.sh's verify() fails a build whose ffmpeg cannot do what the daemon needs.
# It runs `media-tools.sh --verify` on folders of stand-in tools: tiny arm64 programs, built here
# with the system clang, that answer -L, -encoders, -muxers and --help like the real ones.
# No download, no ffmpeg build: seconds on any Apple silicon Mac with the Xcode command line tools.
#
#   apps/macos/media-tools.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cat >"$WORK/tool.c" <<'C'
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-L")) puts("GNU Lesser General Public License as published by the Free Software Foundation; either\nversion 2.1 of the License");
#ifndef NO_ENCODER
    if (!strcmp(argv[i], "-encoders")) puts(" V....D mjpeg                MJPEG\n V....D rawvideo             raw video");
#else
    if (!strcmp(argv[i], "-encoders")) puts(" V....D mjpeg                MJPEG");
#endif
#ifndef NO_MUXER
    if (!strcmp(argv[i], "-muxers")) puts("  E  image2          image2 sequence\n  E  rawvideo        raw video");
#else
    if (!strcmp(argv[i], "-muxers")) puts("  E  image2          image2 sequence");
#endif
    if (!strcmp(argv[i], "--help")) puts("  --vad  enable voice activity detection");
  }
  return 0;
}
C

# make <dir> [clang flags…]: a complete tools folder whose binaries are the stand-in.
make() {
  local dir="$WORK/$1"; shift
  mkdir -p "$dir/bin" "$dir/licenses"
  for t in ffmpeg ffprobe whisper-cli; do
    clang -arch arm64 -mmacosx-version-min=15.0 "$@" -o "$dir/bin/$t" "$WORK/tool.c"
  done
  for f in ffmpeg-COPYING.LGPLv2.1 ffmpeg-LICENSE.md ffmpeg-NOTICE.txt whisper.cpp-LICENSE media-tools.sh; do
    echo stand-in >"$dir/licenses/$f"
  done
}

failed=0
# expect <dir> <ok|error text>
expect() {
  local out=""
  if out="$("$HERE/media-tools.sh" --verify "$WORK/$1" 2>&1)"; then out=ok; fi
  if [[ "$2" == ok && "$out" == ok || "$2" != ok && "$out" == *"$2"* ]]; then
    echo "ok    $1: ${out}"
  else
    echo "FAIL  $1: expected '$2', got '$out'"
    failed=1
  fi
}

make complete
make no-encoder -DNO_ENCODER
make no-muxer -DNO_MUXER

expect complete ok
expect no-encoder "ffmpeg has no rawvideo encoder"
expect no-muxer "ffmpeg has no rawvideo muxer"
exit $failed
