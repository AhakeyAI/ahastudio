#!/usr/bin/env python3
"""Writes the per-part arguments for tools/jlceda/fix.js (one JSON file per board).

Manufacturer part numbers and brands are looked up from the LCSC catalogue.

    python3 hardware/voice-key/tools/jlceda_parts.py /tmp/voicekey-jlceda
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import generate  # noqa: E402


def lcsc_detail(code: str) -> tuple[str, str]:
    req = urllib.request.Request(f"https://wmsc.lcsc.com/ftps/wm/product/detail?productCode={code}",
                                 headers={"User-Agent": "Mozilla/5.0"})
    result = json.load(urllib.request.urlopen(req, timeout=15)).get("result") or {}
    return result.get("productModel") or "", result.get("brandNameEn") or ""


def main() -> None:
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "."
    os.makedirs(out_dir, exist_ok=True)
    for board in (generate.main_board(), generate.key_board()):
        parts = {}
        for part in board.parts:
            code = generate.LCSC.get(board.name, {}).get(part.ref, "")
            mpn, brand = lcsc_detail(code) if code else ("", "")
            parts[part.ref] = {"lcsc": code, "mpn": mpn, "brand": brand, "bom": part.in_bom and not part.dnp}
        path = os.path.join(out_dir, f"{board.name}.json")
        json.dump({"parts": parts}, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        print(path)


if __name__ == "__main__":
    main()
