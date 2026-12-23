#!/bin/zsh
# Offscreen test run: drives the app's JobStore against the fake CLI and saves PNGs of every screen.
# Never opens a window or takes focus. Usage: dev/snapshots.sh [outdir]
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-dev/screens}"
swift build -c release 2>&1 | grep -E "error|warning: " || true
export SERMON_FAKE_ROOT="${SERMON_FAKE_ROOT:-$HOME/Library/Caches/SermonDropFake}"
rm -rf "$SERMON_FAKE_ROOT/2026-12-20"   # fresh job each run (the proxy cache is kept)
RAW="$SERMON_FAKE_ROOT/raw"; mkdir -p "$RAW"
touch "$RAW/Untitled CAM 1 02.mp4" "$RAW/Untitled CAM 2 02.mp4" "$RAW/Untitled MIC 1 02.wav"
.build/release/SermonDrop --snapshot "$RAW/Untitled CAM 1 02.mp4" "$RAW/Untitled CAM 2 02.mp4" "$RAW/Untitled MIC 1 02.wav" \
  --out "$OUT" \
  -cliScript "$PWD/dev/fake-run.py" \
  -python "$(cd .. && pwd)/.venv/bin/python"
