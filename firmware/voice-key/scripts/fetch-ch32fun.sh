#!/usr/bin/env bash
# Fetch the pinned ch32fun revision (MIT) used to build the firmware.
set -euo pipefail
cd "$(dirname "$0")/.."

REPO=https://github.com/cnlohr/ch32fun.git
REV=63a99bd407bb51a5a2e85b45a86ba0e3ea867eca
DEST=.deps/ch32fun

if [[ -d "$DEST/.git" ]] && [[ "$(git -C "$DEST" rev-parse HEAD)" == "$REV" ]]; then
  echo "ch32fun already at $REV"
  exit 0
fi

rm -rf "$DEST"
mkdir -p "$DEST"
git -C "$DEST" init -q
git -C "$DEST" remote add origin "$REPO"
git -C "$DEST" fetch -q --depth 1 origin "$REV"
git -C "$DEST" checkout -q FETCH_HEAD
echo "ch32fun checked out at $REV"
