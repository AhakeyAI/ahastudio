"""Load KiCad library symbols (flattening `extends`) and build the custom MCU symbol."""

import copy
import os

from sexpr import Q, find, first, parse

KICAD_SYMBOLS = os.environ.get("KICAD9_SYMBOL_DIR", "/usr/share/kicad/symbols")
HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT_DIR = os.path.dirname(HERE)

_lib_cache = {}


def _load_lib(lib):
    if lib not in _lib_cache:
        if lib == "voice-key":
            path = os.path.join(PROJECT_DIR, "voice-key.kicad_sym")
        else:
            path = os.path.join(KICAD_SYMBOLS, lib + ".kicad_sym")
        tree = parse(open(path, encoding="utf-8").read())
        _lib_cache[lib] = {s[1]: s for s in find(tree, "symbol")}
    return _lib_cache[lib]


def _rename_units(sym, old, new):
    for unit in find(sym, "symbol"):
        name = str(unit[1])
        if name.startswith(old + "_"):
            unit[1] = Q(new + name[len(old):])


def load_symbol(lib_id):
    """Return a self-contained symbol tree named `lib_id`, ready for a schematic's lib_symbols."""
    lib, name = lib_id.split(":", 1)
    syms = _load_lib(lib)
    sym = copy.deepcopy(syms[name])
    ext = first(sym, "extends")
    if ext is not None:
        parent_name = str(ext[1])
        parent = copy.deepcopy(syms[parent_name])
        child_props = {str(p[1]): p for p in find(sym, "property")}
        flat = [parent[0], Q(name)]
        for item in parent[2:]:
            if isinstance(item, list) and item and item[0] == "property" and str(item[1]) in child_props:
                flat.append(child_props.pop(str(item[1])))
            else:
                flat.append(item)
        flat.extend(child_props.values())
        _rename_units(flat, parent_name, name)
        sym = flat
    sym[1] = Q(lib_id)
    return sym


def pins(sym):
    """Map pin number -> (x, y, angle) of the electrical end point, in library coordinates (Y up)."""
    out = {}

    def walk(node):
        for c in node:
            if isinstance(c, list) and c:
                if c[0] == "pin":
                    at = first(c, "at")
                    num = first(c, "number")
                    out[str(num[1])] = (float(at[1]), float(at[2]), float(at[3]) if len(at) > 3 else 0.0)
                elif c[0] == "symbol":
                    walk(c)

    walk(sym)
    return out


def _prop(name, value, x, y, hide=False):
    eff = ["effects", ["font", ["size", 1.27, 1.27]]]
    if hide:
        eff.append(["hide", "yes"])
    return ["property", Q(name), Q(value), ["at", x, y, 0], eff]


def build_ch32x035f8u6():
    """CH32X035F8U6 (QFN-20, exposed pad = GND) symbol; pin numbers from the CH32X035 datasheet V2.3."""
    left = [
        ("1", "VDD", "power_in", 15.24),
        ("18", "PC17/UDP", "bidirectional", 10.16),
        ("17", "PC16/UDM", "bidirectional", 7.62),
        ("14", "PC18/SWDIO", "bidirectional", 2.54),
        ("16", "PC19/SWCLK", "bidirectional", 0.0),
        ("19", "PC14/CC1", "bidirectional", -5.08),
        ("20", "PC15/CC2", "bidirectional", -7.62),
        ("21", "GND", "power_in", -15.24),
    ]
    right = [
        ("2", "PA0", 15.24), ("3", "PA1", 12.7), ("4", "PA2/TX2", 10.16), ("5", "PA3/RX2", 7.62),
        ("6", "PA4", 5.08), ("7", "PA5", 2.54), ("8", "PA6", 0.0), ("9", "PA7", -2.54),
        ("10", "PB0", -5.08), ("11", "PB1", -7.62), ("12", "PB3", -10.16), ("13", "PB11", -12.7),
        ("15", "PB12", -15.24),
    ]

    def pin(num, name, kind, x, y, ang):
        return [
            "pin", kind, "line", ["at", x, y, ang], ["length", 2.54],
            ["name", Q(name), ["effects", ["font", ["size", 1.27, 1.27]]]],
            ["number", Q(num), ["effects", ["font", ["size", 1.27, 1.27]]]],
        ]

    body = ["symbol", Q("CH32X035F8U6_0_1"),
            ["rectangle", ["start", -12.7, 17.78], ["end", 12.7, -17.78],
             ["stroke", ["width", 0.254], ["type", "default"]], ["fill", ["type", "background"]]]]
    unit = ["symbol", Q("CH32X035F8U6_1_1")]
    for num, name, kind, y in left:
        unit.append(pin(num, name, kind, -15.24, y, 0))
    for num, name, y in right:
        unit.append(pin(num, name, "bidirectional", 15.24, y, 180))

    return [
        "symbol", Q("CH32X035F8U6"),
        ["pin_names", ["offset", 1.016]],
        ["exclude_from_sim", "no"], ["in_bom", "yes"], ["on_board", "yes"],
        _prop("Reference", "U", -12.7, 20.32),
        _prop("Value", "CH32X035F8U6", 0, 20.32),
        _prop("Footprint", "Package_DFN_QFN:WQFN-20-1EP_3x3mm_P0.4mm_EP1.7x1.7mm", 0, -20.32, hide=True),
        _prop("Datasheet", "https://www.wch.cn/downloads/CH32X035DS0_PDF.html", 0, -22.86, hide=True),
        _prop("Description", "WCH CH32X035 RISC-V MCU, 62K flash, 20K RAM, USB FS device, QFN-20 3x3", 0, -25.4, hide=True),
        body, unit,
    ]


def write_custom_library(path):
    from sexpr import dump
    lib = ["kicad_symbol_lib", ["version", 20241209], ["generator", Q("voice_key_gen")],
           ["generator_version", Q("9.0")], build_ch32x035f8u6()]
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(dump(lib) + "\n")
