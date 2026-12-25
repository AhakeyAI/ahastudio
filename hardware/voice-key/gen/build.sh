#!/usr/bin/env bash
# Regenerate the whole Voice Key board from design.py.
# Requires KiCad 9 (kicad-cli + pcbnew Python module), Java 21 and Freerouting 2.1.0.
set -euo pipefail
cd "$(dirname "$0")"

FREEROUTING_JAR="${FREEROUTING_JAR:-/tmp/tools/freerouting.jar}"
if [[ ! -f "$FREEROUTING_JAR" ]]; then
  mkdir -p "$(dirname "$FREEROUTING_JAR")"
  curl -sL -o "$FREEROUTING_JAR" \
    https://github.com/freerouting/freerouting/releases/download/v2.1.0/freerouting-2.1.0.jar
fi

python3 make_project.py
python3 make_sch.py
python3 make_pcb.py --freerouting "$FREEROUTING_JAR"
python3 make_fab.py
