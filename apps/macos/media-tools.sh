#!/bin/zsh
# Builds the media tools the release Tape.app ships: ffmpeg and ffprobe (LGPL build) and whisper-cli
# (whisper.cpp with Metal), arm64, from pinned source tarballs checked against pinned SHA-256s.
#
#   media-tools.sh    build, or reuse the cached build, and print its directory:
#                     <dir>/bin/{ffmpeg,ffprobe,whisper-cli}  <dir>/licenses/*
#
# The cache is ${TAPE_MEDIA_CACHE:-~/Library/Caches/Tape/media-tools}/<recipe>, where <recipe> is a
# hash of this file: changing a version or a flag here builds afresh. Build logs go to stderr.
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
# daemon only reads videos (probe, JPEG frames, 16 kHz WAV for whisper); the app encodes them.
FFMPEG_FLAGS=(
  --cc=clang --arch=arm64 --target-os=darwin
  --extra-cflags=-mmacosx-version-min=$MACOS_MIN --extra-ldflags=-mmacosx-version-min=$MACOS_MIN
  --disable-autodetect --pkg-config=false --enable-zlib
  --disable-doc --disable-debug --disable-ffplay
  --disable-network --disable-devices --disable-protocols --enable-protocol=file,pipe
  --disable-encoders --enable-encoder=mjpeg,pcm_s16le
  --disable-muxers --enable-muxer=image2,image2pipe,wav
)

# Static libraries and the Metal shaders embedded, so whisper-cli is one file. OpenMP off: Apple's
# clang has none and would pick up Homebrew's libomp. GGML_NATIVE off: built for any Apple silicon
# (clang's arm64 macOS default, apple-m1), not just the build machine's CPU.
WHISPER_FLAGS=(
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=$MACOS_MIN
  -DWHISPER_BUILD_IS_DEV=OFF -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF
  -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON -DGGML_ACCELERATE=ON
  -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF -DWHISPER_COREML=OFF
)

HERE="$(cd "$(dirname "$0")" && pwd)"
CACHE="${TAPE_MEDIA_CACHE:-$HOME/Library/Caches/Tape/media-tools}"
OUT="$CACHE/$(shasum -a 256 "$HERE/media-tools.sh" | cut -c1-16)"
TOOLS=(ffmpeg ffprobe whisper-cli)

complete() { for t in $TOOLS; do [[ -x "$1/bin/$t" ]] || return 1; done; [[ -f "$1/licenses/ffmpeg-COPYING.LGPLv2.1" ]]; }
if complete "$OUT"; then
  print -r -- "$OUT"
  exit 0
fi

[[ "$(uname -m)" == arm64 ]] || { echo "error: the media tools are built for arm64; build them on Apple silicon" >&2; exit 1; }
CMAKE="$(command -v cmake)" || { echo "error: cmake is missing (brew install cmake)" >&2; exit 1; }

[[ ! -e "$OUT" ]] || rm -rf "$OUT" # an incomplete copy
mkdir -p "$CACHE/src"
WORK="$(mktemp -d "$CACHE/build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
JOBS="$(sysctl -n hw.ncpu)"
# Builds see only system tools (and cmake, by its path): no Homebrew pkg-config, libraries or compilers.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

# fetch <url> <sha256> <file>: downloads into the cache once; checked before every use.
fetch() {
  local url=$1 sum=$2 file="$CACHE/src/$3"
  if [[ ! -f "$file" || "$(shasum -a 256 "$file" | cut -d' ' -f1)" != "$sum" ]]; then
    echo "downloading $url" >&2
    curl -fsSL -o "$WORK/$3" "$url"
    mv -f "$WORK/$3" "$file"
  fi
  local got="$(shasum -a 256 "$file" | cut -d' ' -f1)"
  [[ "$got" == "$sum" ]] || { echo "error: $url has checksum $got, expected $sum" >&2; exit 1; }
  print -r -- "$file"
}

# step <name> <command…>: runs quietly into $WORK/<name>.log, shows its tail on failure.
step() {
  local name=$1; shift
  echo "media-tools: $name" >&2
  "$@" >"$WORK/$name.log" 2>&1 || { tail -40 "$WORK/$name.log" >&2; echo "error: $name failed (log above)" >&2; exit 1; }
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
# The LGPL asks for the source; this says where it is and how this build was configured.
cat >"$STAGE/licenses/ffmpeg-SOURCE.txt" <<EOF
FFmpeg $FFMPEG_VERSION (ffmpeg, ffprobe), licensed under the GNU LGPL version 2.1 or later.
Built unmodified from $FFMPEG_URL
(SHA-256 $FFMPEG_SHA256) with:
./configure ${FFMPEG_FLAGS[*]}
Build script: https://github.com/hubertbodek/tape/blob/main/apps/macos/media-tools.sh
EOF

tar -xzf "$WHISPER_SRC" -C "$WORK"
step whisper-configure "$CMAKE" -S "$WORK/whisper.cpp-$WHISPER_VERSION" -B "$WORK/whisper-build" "${WHISPER_FLAGS[@]}"
step whisper-build "$CMAKE" --build "$WORK/whisper-build" --config Release -j "$JOBS" --target whisper-cli
cp "$WORK/whisper-build/bin/whisper-cli" "$STAGE/bin/"
strip -x "$STAGE/bin/whisper-cli"
cp "$WORK/whisper.cpp-$WHISPER_VERSION/LICENSE" "$STAGE/licenses/whisper.cpp-LICENSE"

# What ships must run on a Mac with nothing installed: system libraries and frameworks only.
for t in $TOOLS; do
  foreign="$(otool -L "$STAGE/bin/$t" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/Library/)' || true)"
  [[ -z "$foreign" ]] || { echo "error: $t links non-system libraries: $foreign" >&2; exit 1; }
done
LICENSE_TEXT="$("$STAGE/bin/ffmpeg" -hide_banner -L)"
[[ "$LICENSE_TEXT" == *"Lesser General Public License"* && "$LICENSE_TEXT" == *"version 2.1"* ]] ||
  { echo "error: ffmpeg is not an LGPL build" >&2; exit 1; }
[[ "$("$STAGE/bin/whisper-cli" --help 2>&1)" == *--vad* ]] || { echo "error: whisper-cli has no --vad" >&2; exit 1; }

# Another build may have finished first; its copy is the same recipe.
[[ -e "$OUT" ]] || mv "$STAGE" "$OUT"
complete "$OUT" || { echo "error: could not write $OUT" >&2; exit 1; }
print -r -- "$OUT"
