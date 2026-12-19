"""Write voice-key.kicad_pro (JLCPCB 2-layer rules, net classes) and sym-lib-table."""

import json
import os

import design as D
from symlib import PROJECT_DIR


def main():
    pro = {
        "meta": {"filename": D.PROJECT + ".kicad_pro", "version": 3},
        "board": {
            "design_settings": {
                "defaults": {
                    "board_outline_line_width": 0.1,
                    "copper_line_width": 0.2,
                    "silk_line_width": 0.12,
                    "silk_text_size_h": 0.6,
                    "silk_text_size_v": 0.6,
                    "silk_text_thickness": 0.1,
                },
                "rules": {
                    "min_clearance": 0.15,
                    "min_track_width": 0.15,
                    "min_via_diameter": 0.5,
                    "min_via_annular_width": 0.1,
                    "min_through_hole_diameter": 0.3,
                    "min_hole_to_hole": 0.25,
                    "min_hole_clearance": 0.25,
                    "min_copper_edge_clearance": 0.25,
                    "min_silk_clearance": 0.0,
                    "min_text_height": 0.5,
                    "min_text_thickness": 0.08,
                    "solder_mask_to_copper_clearance": 0.0,
                },
                "track_widths": [0.0, 0.15, 0.2, 0.3],
                "via_dimensions": [{"diameter": 0.0, "drill": 0.0}, {"diameter": 0.6, "drill": 0.3}],
                "rule_severities": {
                    "silk_overlap": "ignore",
                    "silk_over_copper": "ignore",
                    "silk_edge_clearance": "ignore",
                    "text_height": "ignore",
                    "lib_footprint_issues": "ignore",
                    "lib_footprint_mismatch": "ignore",
                },
            }
        },
        "net_settings": {
            "classes": [
                {"name": "Default", "clearance": 0.15, "track_width": 0.15, "via_diameter": 0.6,
                 "via_drill": 0.3, "diff_pair_width": 0.25, "diff_pair_gap": 0.15, "priority": 2147483647,
                 "wire_width": 6, "bus_width": 12, "line_style": 0, "pcb_color": "rgba(0, 0, 0, 0.000)",
                 "schematic_color": "rgba(0, 0, 0, 0.000)", "microvia_diameter": 0.3, "microvia_drill": 0.1},
                {"name": "Power", "clearance": 0.15, "track_width": 0.2, "via_diameter": 0.6,
                 "via_drill": 0.3, "diff_pair_width": 0.25, "diff_pair_gap": 0.15, "priority": 1},
                {"name": "USB", "clearance": 0.15, "track_width": 0.2, "via_diameter": 0.6,
                 "via_drill": 0.3, "diff_pair_width": 0.25, "diff_pair_gap": 0.15, "priority": 0},
            ],
            "meta": {"version": 4},
            "netclass_patterns": (
                [{"netclass": "USB", "pattern": n} for n in sorted(D.USB_NETS)]
                + [{"netclass": "Power", "pattern": n} for n in sorted(D.POWER_NETS)]
            ),
        },
        "schematic": {"legacy_lib_dir": "", "legacy_lib_list": []},
        "sheets": [],
        "text_variables": {},
    }
    with open(os.path.join(PROJECT_DIR, D.PROJECT + ".kicad_pro"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(pro, f, indent=2)
        f.write("\n")
    with open(os.path.join(PROJECT_DIR, "sym-lib-table"), "w", encoding="utf-8", newline="\n") as f:
        f.write('(sym_lib_table\n\t(version 7)\n\t(lib (name "voice-key")(type "KiCad")'
                '(uri "${KIPRJMOD}/voice-key.kicad_sym")(options "")(descr "Voice Key project symbols"))\n)\n')
    print("wrote project files")


if __name__ == "__main__":
    main()
