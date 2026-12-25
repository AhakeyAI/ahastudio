#!/usr/bin/env bash
# Runs ERC on both schematics and DRC (with schematic parity) on both boards.
# Unrouted connections are expected until the boards are routed.
set -euo pipefail
cd "$(dirname "$0")/.."
out="${TMPDIR:-/tmp}/voicekey-check"
mkdir -p "$out"
for b in main/voicekey-main key/voicekey-key; do
  n=$(basename "$b")
  kicad-cli sch erc --severity-all -o "$out/$n-erc.rpt" "$b.kicad_sch" >/dev/null
  kicad-cli pcb drc --schematic-parity --severity-all -o "$out/$n-drc.rpt" "$b.kicad_pcb" >/dev/null
  echo "== $n"
  grep 'ERC messages' "$out/$n-erc.rpt"
  grep '^\*\* Found' "$out/$n-drc.rpt"
done
echo "reports: $out"
