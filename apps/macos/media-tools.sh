#!/bin/zsh
# Builds the media tools the release Tape.app ships: ffmpeg and ffprobe (LGPL build), and whisper-cli and
# whisper-server (whisper.cpp with Metal; the server keeps the model loaded between dictations), arm64,
# from pinned source tarballs checked against pinned SHA-256s.
#
#   media-tools.sh    build, or reuse the cached build, and print its directory:
#                     <dir>/bin/{ffmpeg,ffprobe,whisper-cli,whisper-server}  <dir>/licenses/*
#   media-tools.sh --verify <dir>
#                     only check a built <dir> the way every build is checked (media-tools.test.sh)
#
# The cache is ${TAPE_MEDIA_CACHE:-~/Library/Caches/Tape/media-tools}/<key>, where <key> hashes this
# file and the toolchain (SDK, clang, cmake): changing a version or a flag here, or updating Xcode,
# builds afresh. Build logs go to stderr.
# Needs Apple silicon, the Xcode command line tools and cmake (preinstalled on GitHub's macos-15).
# Versions, sources and flags are listed in RELEASE.md (third-party notices); update both together.
set -euo pipefail

FFMPEG_VERSION=9.1
FFMPEG_URL="https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433

WHISPER_VERSION=1.9.6
WHISPER_URL="https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v$WHISPER_VERSION.tar.gz"
WHISPER_SHA256=7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445

# Tape.app's LSMinimumSystemVersion.
MACOS_MIN=15.0

# LGPL v2.1+: no --enable-gpl, --enable-version3 or --enable-nonfree. Autodetection is off, so
# nothing from Homebrew (or anything else installed on the build machine) gets linked in. The
# daemon only reads videos (probe, JPEG frames, 16 kHz WAV for whisper, small raw grayscale frames for the
# visual-change keyframes); the app encodes them.
FFMPEG_FLAGS=(
  --cc=clang --arch=arm64 --target-os=darwin
  --extra-cflags=-mmacosx-version-min=$MACOS_MIN --extra-ldflags=-mmacosx-version-min=$MACOS_MIN
  --disable-autodetect --pkg-config=false --enable-zlib
  --disable-doc --disable-debug --disable-ffplay
  --disable-network --disable-devices --disable-protocols --enable-protocol=file,pipe
  --disable-encoders --enable-encoder=mjpeg,pcm_s16le,rawvideo
  --disable-muxers --enable-muxer=image2,image2pipe,wav,rawvideo
)

# Static libraries and the Metal shaders embedded, so whisper-cli and whisper-server are one file each. OpenMP off: Apple's
# clang has none and would pick up Homebrew's libomp. GGML_NATIVE off: built for any Apple silicon
# (clang's arm64 macOS default, apple-m1), not just the build machine's CPU. The rest pins options
# that are off by default today but would change what gets linked or licensed.
WHISPER_FLAGS=(
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=$MACOS_MIN
  -DWHISPER_BUILD_IS_DEV=OFF -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF
  -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON -DGGML_ACCELERATE=ON
  -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF -DWHISPER_COREML=OFF
  -DWHISPER_COMMON_FFMPEG=OFF -DGGML_LLAMAFILE=OFF -DGGML_CPU_KLEIDIAI=OFF "-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local"
)

HERE="$(cd "$(dirname "$0")" && pwd)"
CACHE="${${TAPE_MEDIA_CACHE:-$HOME/Library/Caches/Tape/media-tools}:a}" # absolute: the build changes directory
TOOLS=(ffmpeg ffprobe whisper-cli whisper-server)
LICENSES=(ffmpeg-COPYING.LGPLv2.1 ffmpeg-LICENSE.md ffmpeg-NOTICE.txt whisper.cpp-LICENSE media-tools.sh)

[[ "$(uname -m)" == arm64 ]] || { echo "error: the media tools are built for arm64; build them on Apple silicon" >&2; exit 1; }
CMAKE="$(command -v cmake)" || { echo "error: cmake is missing (brew install cmake)" >&2; exit 1; }
# Builds, and the toolchain probes below, see only system tools (and cmake, by its path) and none of
# the caller's environment: no Homebrew pkg-config, libraries, compilers, SDKROOT or flags.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# DEVELOPER_DIR passes through: it is how a CI job picks its Xcode. SDKROOT is set to the macOS
# SDK: without it Apple's clang also searches /usr/local/include and /usr/local/lib.
CLEAN=(env -i HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" PATH="$PATH" ${DEVELOPER_DIR:+DEVELOPER_DIR=$DEVELOPER_DIR})
CLEAN+=(SDKROOT="$("${CLEAN[@]}" xcrun --sdk macosx --show-sdk-path)")
# The recipe and the toolchain that builds it: a new Xcode, SDK or cmake builds afresh too.
OUT="$CACHE/$({
  cat "$HERE/media-tools.sh"
  "${CLEAN[@]}" xcrun --show-sdk-version
  "${CLEAN[@]}" clang --version | head -1
  "${CLEAN[@]}" "$CMAKE" --version | head -1
} | shasum -a 256 | cut -c1-16)"

# verify <dir>: complete, arm64, system libraries and frameworks only (it must run on a Mac with
# nothing installed), an LGPL ffmpeg, a whisper-cli with --vad and a whisper-server that listens on a unix socket
# under a request path (how the daemon runs it). Run on fresh and cached builds.
# Every probe's exit status is checked: callers run it in a condition, where set -e does not apply.
verify() {
  local f t libs foreign text
  for f in $LICENSES; do [[ -s "$1/licenses/$f" ]] || { echo "missing licenses/$f"; return 1; }; done
  for t in $TOOLS; do
    [[ -x "$1/bin/$t" && "$(lipo -archs "$1/bin/$t" 2>/dev/null)" == arm64 ]] || { echo "bin/$t is not an arm64 executable"; return 1; }
    libs="$(otool -L "$1/bin/$t")" || { echo "otool -L failed on bin/$t"; return 1; }
    foreign="$(print -r -- "$libs" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/Library/)' || true)"
    [[ -z "$foreign" ]] || { echo "$t links non-system libraries: $foreign"; return 1; }
    text="$(vtool -show-build "$1/bin/$t")" || { echo "vtool failed on bin/$t"; return 1; }
    [[ "$text" == *"minos $MACOS_MIN"* ]] || { echo "bin/$t does not target macOS $MACOS_MIN"; return 1; }
  done
  text="$("$1/bin/ffmpeg" -hide_banner -L)" || { echo "ffmpeg -L failed"; return 1; }
  [[ "$text" == *"Lesser General Public License"* && "$text" == *"version 2.1"* ]] || { echo "ffmpeg is not an LGPL 2.1 build"; return 1; }
  # The keyframe sampler (apps/daemon/src/core/media.ts visualChanges) encodes raw grayscale frames
  # and pipes them out: it needs the rawvideo encoder and muxer, which --disable-encoders/-muxers drop.
  text="$("$1/bin/ffmpeg" -hide_banner -encoders)" || { echo "ffmpeg -encoders failed"; return 1; }
  [[ "$text" == *" rawvideo "* ]] || { echo "ffmpeg has no rawvideo encoder"; return 1; }
  text="$("$1/bin/ffmpeg" -hide_banner -muxers)" || { echo "ffmpeg -muxers failed"; return 1; }
  [[ "$text" == *" rawvideo "* ]] || { echo "ffmpeg has no rawvideo muxer"; return 1; }
  text="$("$1/bin/whisper-cli" --help 2>&1)" || { echo "whisper-cli --help failed"; return 1; }
  [[ "$text" == *--vad* ]] || { echo "whisper-cli has no --vad"; return 1; }
  text="$("$1/bin/whisper-server" --help 2>&1)" || { echo "whisper-server --help failed"; return 1; }
  [[ "$text" == *--vad* && "$text" == *--request-path* && "$text" == *"unix socket"* ]] ||
    { echo "whisper-server lacks --vad, --request-path or unix sockets"; return 1; }
  grep -q "Yuji Hirose" "$1/licenses/whisper.cpp-LICENSE" || { echo "whisper.cpp-LICENSE lacks the cpp-httplib notice"; return 1; }
}

# media-tools.sh --verify <dir>: only run verify on a built folder (media-tools.test.sh).
if [[ "${1:-}" == --verify ]]; then
  problem="$(verify "$2")" || { echo "error: $problem" >&2; exit 1; }
  exit 0
fi

if [[ -e "$OUT" ]]; then
  if problem="$(verify "$OUT")"; then
    print -r -- "$OUT"
    exit 0
  fi
  echo "media-tools: rebuilding $OUT ($problem)" >&2
  rm -rf "$OUT"
fi

mkdir -p "$CACHE/src"
WORK="$(mktemp -d "$CACHE/build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM HUP # zsh skips the EXIT trap when a signal kills it; exiting runs it
JOBS="$(sysctl -n hw.ncpu)"

# fetch <url> <sha256> <file>: a private copy in $WORK, checked against the pinned SHA-256. The
# cache in $CACHE/src only saves the download; a copy enters it only once checked.
fetch() {
  local url=$1 sum=$2 file="$CACHE/src/$3" copy="$WORK/$3" got
  [[ ! -f "$file" ]] || cp "$file" "$copy"
  if [[ ! -f "$copy" || "$(shasum -a 256 "$copy" | cut -d' ' -f1)" != "$sum" ]]; then
    echo "downloading $url" >&2
    curl -fsSL -o "$copy" "$url"
    got="$(shasum -a 256 "$copy" | cut -d' ' -f1)"
    [[ "$got" == "$sum" ]] || { echo "error: $url has checksum $got, expected $sum" >&2; exit 1; }
    # Kept for the release workflow, which attaches the FFmpeg source to each release (RELEASE.md).
    cp "$copy" "$WORK/$3.cached" || exit 1
    mv -f "$WORK/$3.cached" "$file" || exit 1
  fi
  print -r -- "$copy"
}

# step <name> <command…>: runs quietly into $WORK/<name>.log, shows its tail on failure.
step() {
  local name=$1; shift
  echo "media-tools: $name" >&2
  "${CLEAN[@]}" "$@" >"$WORK/$name.log" 2>&1 || { tail -40 "$WORK/$name.log" >&2; echo "error: $name failed (log above)" >&2; exit 1; }
}

STAGE="$WORK/out"
mkdir -p "$STAGE/bin" "$STAGE/licenses"

FFMPEG_SRC="$(fetch "$FFMPEG_URL" "$FFMPEG_SHA256" "ffmpeg-$FFMPEG_VERSION.tar.xz")"
WHISPER_SRC="$(fetch "$WHISPER_URL" "$WHISPER_SHA256" "whisper.cpp-$WHISPER_VERSION.tar.gz")"
tar -xJf "$FFMPEG_SRC" -C "$WORK"
(
  cd "$WORK/ffmpeg-$FFMPEG_VERSION"
  step ffmpeg-configure ./configure "${FFMPEG_FLAGS[@]}"
  step ffmpeg-build make -j"$JOBS"
)
cp "$WORK/ffmpeg-$FFMPEG_VERSION/ffmpeg" "$WORK/ffmpeg-$FFMPEG_VERSION/ffprobe" "$STAGE/bin/"
cp "$WORK/ffmpeg-$FFMPEG_VERSION/COPYING.LGPLv2.1" "$STAGE/licenses/ffmpeg-COPYING.LGPLv2.1"
cp "$WORK/ffmpeg-$FFMPEG_VERSION/LICENSE.md" "$STAGE/licenses/ffmpeg-LICENSE.md"
# The exact recipe ships with the binaries, next to where to get the source it was built from.
cp "$HERE/media-tools.sh" "$STAGE/licenses/media-tools.sh"
cat >"$STAGE/licenses/ffmpeg-NOTICE.txt" <<NOTICE
FFmpeg $FFMPEG_VERSION (ffmpeg, ffprobe), licensed under the GNU LGPL version 2.1 or later
(ffmpeg-COPYING.LGPLv2.1, ffmpeg-LICENSE.md).

Built unmodified from $FFMPEG_URL
(SHA-256 $FFMPEG_SHA256) by media-tools.sh in this folder, which configures it with:
./configure ${FFMPEG_FLAGS[*]}
The same source archive is attached to each Tape release: https://github.com/hubertbodek/tape/releases

This software is based in part on the work of the Independent JPEG Group.
NOTICE

tar -xzf "$WHISPER_SRC" -C "$WORK"
step whisper-configure "$CMAKE" -G "Unix Makefiles" -S "$WORK/whisper.cpp-$WHISPER_VERSION" -B "$WORK/whisper-build" "${WHISPER_FLAGS[@]}"
step whisper-build "$CMAKE" --build "$WORK/whisper-build" --config Release -j "$JOBS" --target whisper-cli whisper-server
for t in whisper-cli whisper-server; do
  cp "$WORK/whisper-build/bin/$t" "$STAGE/bin/"
  strip -x "$STAGE/bin/$t"
done
cp "$WORK/whisper.cpp-$WHISPER_VERSION/LICENSE" "$STAGE/licenses/whisper.cpp-LICENSE"
# YaRN code (ggml/src/ggml-cpu/ops.cpp, ggml/src/ggml-metal/kernels/rope.metal) carries a notice of its own.
YARN="$(grep -h "Quesnelle" "$WORK/whisper.cpp-$WHISPER_VERSION/ggml/src/ggml-metal/kernels/rope.metal" | sed 's|^// *||')" ||
  { echo "error: the YaRN notice is no longer in rope.metal; update media-tools.sh" >&2; exit 1; }
print "\nYaRN (ggml/src/ggml-cpu/ops.cpp, ggml/src/ggml-metal/kernels/rope.metal):\n$YARN" >>"$STAGE/licenses/whisper.cpp-LICENSE"
# whisper-server compiles in cpp-httplib and nlohmann/json, both MIT, whose notices travel with it.
HTTPLIB="$(sed -n '2,6p' "$WORK/whisper.cpp-$WHISPER_VERSION/examples/server/httplib.h" | sed 's|^// *||')"
[[ "$HTTPLIB" == *"Yuji Hirose"* && "$HTTPLIB" == *"MIT License"* ]] ||
  { echo "error: the cpp-httplib notice moved in httplib.h; update media-tools.sh" >&2; exit 1; }
JSON="$(grep -m1 "SPDX-FileCopyrightText" "$WORK/whisper.cpp-$WHISPER_VERSION/examples/json.hpp" | sed 's|^// *SPDX-FileCopyrightText: *||')"
[[ "$JSON" == *"Niels Lohmann"* ]] || { echo "error: the nlohmann/json notice moved in json.hpp; update media-tools.sh" >&2; exit 1; }
print "\ncpp-httplib (examples/server/httplib.h, in whisper-server):\n$HTTPLIB\n\nnlohmann/json (examples/json.hpp, in whisper-server): MIT License, Copyright (c) $JSON" >>"$STAGE/licenses/whisper.cpp-LICENSE"

problem="$(verify "$STAGE")" || { echo "error: $problem" >&2; exit 1; }
# rename(2) publishes the whole folder at once and fails when another build published first; that
# copy has the same key, so it is used if it verifies.
perl -e 'rename $ARGV[0], $ARGV[1] or exit 1' "$STAGE" "$OUT" || verify "$OUT" >/dev/null ||
  { echo "error: could not write $OUT" >&2; exit 1; }
print -r -- "$OUT"
