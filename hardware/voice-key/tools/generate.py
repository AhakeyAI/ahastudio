#!/usr/bin/env python3
"""Generates the initial KiCad 9 projects for the voice-key boards.

This is a one-shot bootstrap: it writes the project libraries, both schematics,
and pre-placed (unrouted) PCBs. Once someone edits the projects in KiCad, edit
them there; re-running this script overwrites those files.

Requires KiCad 9 (`kicad-cli` on PATH and the `pcbnew` Python module) plus the
stock symbol/footprint libraries.

    python3 hardware/voice-key/tools/generate.py
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import uuid
from dataclasses import dataclass, field

import pcbnew

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
LIB_DIR = os.path.join(ROOT, "lib")
SYM_LIB = os.path.join(LIB_DIR, "voicekey.kicad_sym")
FP_LIB = os.path.join(LIB_DIR, "voicekey.pretty")
KICAD_SYM = os.environ.get("KICAD9_SYMBOL_DIR", "/usr/share/kicad/symbols")
KICAD_FP = os.environ.get("KICAD9_FOOTPRINT_DIR", "/usr/share/kicad/footprints")
GEN = "voicekey_generate"
DATE = "2026-12-14"
NS = uuid.UUID("6f1d3c2a-9b7e-4c51-8a0d-5e2f7b9c4a10")


def uid(*parts: str) -> str:
    """Deterministic UUIDs keep re-generated files diff-friendly."""
    return str(uuid.uuid5(NS, "/".join(parts)))


def fmt(v: float) -> str:
    s = f"{v:.4f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


# ---------------------------------------------------------------------------
# S-expression helpers
# ---------------------------------------------------------------------------

def block_at(text: str, start: int) -> str:
    depth = 0
    in_str = False
    i = start
    while i < len(text):
        c = text[i]
        if in_str:
            if c == "\\":
                i += 1
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return text[start:i + 1]
        i += 1
    raise ValueError("unbalanced s-expression")


def parse_sexpr(text: str):
    tokens = re.findall(r'\(|\)|"(?:[^"\\]|\\.)*"|[^\s()]+', text)
    stack: list[list] = [[]]
    for tok in tokens:
        if tok == "(":
            stack.append([])
        elif tok == ")":
            done = stack.pop()
            stack[-1].append(done)
        elif tok.startswith('"'):
            stack[-1].append(bytes(tok[1:-1], "utf-8").decode("unicode_escape"))
        else:
            stack[-1].append(tok)
    return stack[0][0]


def find_all(node, key):
    return [c for c in node if isinstance(c, list) and c and c[0] == key]


def find1(node, key):
    found = find_all(node, key)
    return found[0] if found else None


# ---------------------------------------------------------------------------
# Project symbol library
# ---------------------------------------------------------------------------

def sym_property(name: str, value: str, x: float, y: float, hide: bool = False, size: float = 1.27) -> str:
    hide_s = "\n\t\t\t\t(hide yes)" if hide else ""
    return (
        f'\t\t(property "{name}" "{value}"\n\t\t\t(at {fmt(x)} {fmt(y)} 0)\n'
        f"\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size {fmt(size)} {fmt(size)})\n\t\t\t\t){hide_s}\n\t\t\t)\n\t\t)\n"
    )


def sym_pin(etype: str, x: float, y: float, angle: int, name: str, number: str, length: float = 2.54) -> str:
    return (
        f"\t\t\t(pin {etype} line\n\t\t\t\t(at {fmt(x)} {fmt(y)} {angle})\n\t\t\t\t(length {fmt(length)})\n"
        f'\t\t\t\t(name "{name}"\n\t\t\t\t\t(effects\n\t\t\t\t\t\t(font\n\t\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t\t)\n\t\t\t\t\t)\n\t\t\t\t)\n'
        f'\t\t\t\t(number "{number}"\n\t\t\t\t\t(effects\n\t\t\t\t\t\t(font\n\t\t\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t\t\t)\n\t\t\t\t\t)\n\t\t\t\t)\n\t\t\t)\n'
    )


# CH552T TSSOP-20 pinout per the WCH CH552 datasheet, section 4.
CH552T_PINS = [
    ("1", "P3.2/INT0", "bidirectional"), ("2", "P1.4/AIN1", "bidirectional"),
    ("3", "P1.5/MOSI", "bidirectional"), ("4", "P1.6/MISO", "bidirectional"),
    ("5", "P1.7/SCK", "bidirectional"), ("6", "RST", "input"),
    ("7", "P1.0/T2", "bidirectional"), ("8", "P1.1/AIN0", "bidirectional"),
    ("9", "P3.1/TXD", "bidirectional"), ("10", "P3.0/RXD", "bidirectional"),
    ("11", "P3.3/INT1", "bidirectional"), ("12", "P3.4/T0", "bidirectional"),
    ("13", "P3.5/T1", "bidirectional"), ("14", "P3.6/UDP", "bidirectional"),
    ("15", "P3.7/UDM", "bidirectional"), ("16", "P1.3/XO", "bidirectional"),
    ("17", "P1.2/XI", "bidirectional"), ("18", "GND", "power_in"),
    ("19", "VCC", "power_in"), ("20", "V33", "power_out"),
]


def ch552t_symbol() -> str:
    out = ['\t(symbol "CH552T"\n\t\t(pin_names\n\t\t\t(offset 1.016)\n\t\t)\n'
           "\t\t(exclude_from_sim no)\n\t\t(in_bom yes)\n\t\t(on_board yes)\n"]
    out.append(sym_property("Reference", "U", -12.7, 15.24))
    out.append(sym_property("Value", "CH552T", 5.08, 15.24))
    out.append(sym_property("Footprint", "Package_SO:TSSOP-20_4.4x6.5mm_P0.65mm", 0, -17.78, True))
    out.append(sym_property("Datasheet", "https://www.wch-ic.com/products/CH552.html", 0, -20.32, True))
    out.append(sym_property("Description", "WCH CH552T 8051 MCU with full-speed USB device, 16KB flash, TSSOP-20", 0, 0, True))
    out.append(sym_property("ki_keywords", "WCH CH55x USB MCU 8051", 0, 0, True))
    out.append(sym_property("ki_fp_filters", "TSSOP*4.4x6.5mm*P0.65mm*", 0, 0, True))
    out.append('\t\t(symbol "CH552T_0_1"\n\t\t\t(rectangle\n\t\t\t\t(start -12.7 13.97)\n\t\t\t\t(end 12.7 -13.97)\n'
               "\t\t\t\t(stroke\n\t\t\t\t\t(width 0.254)\n\t\t\t\t\t(type default)\n\t\t\t\t)\n"
               "\t\t\t\t(fill\n\t\t\t\t\t(type background)\n\t\t\t\t)\n\t\t\t)\n\t\t)\n")
    out.append('\t\t(symbol "CH552T_1_1"\n')
    for i, (num, name, etype) in enumerate(CH552T_PINS):
        if i < 10:
            out.append(sym_pin(etype, -15.24, 11.43 - 2.54 * i, 0, name, num))
        else:
            out.append(sym_pin(etype, 15.24, -11.43 + 2.54 * (i - 10), 180, name, num))
    out.append("\t\t)\n\t\t(embedded_fonts no)\n\t)\n")
    return "".join(out)


def flatten_derived(lib: str, child: str) -> str:
    """Inline a stock symbol that `extends` a parent (KiCad caches need flat symbols)."""
    text = open(os.path.join(KICAD_SYM, f"{lib}.kicad_sym"), encoding="utf-8").read()
    child_blk = block_at(text, text.index(f'\n\t(symbol "{child}"') + 2)
    parent = re.search(r'\(extends "([^"]+)"\)', child_blk).group(1)
    parent_blk = block_at(text, text.index(f'\n\t(symbol "{parent}"') + 2)
    flat = parent_blk.replace(f'(symbol "{parent}"', f'(symbol "{child}"', 1)
    flat = flat.replace(f'(symbol "{parent}_', f'(symbol "{child}_')
    for prop in ("Value", "Footprint", "Description", "ki_keywords"):
        m = re.search(rf'\(property "{prop}" "((?:[^"\\]|\\.)*)"', child_blk)
        if m:
            flat = re.sub(rf'(\(property "{prop}" )"(?:[^"\\]|\\.)*"', lambda mm: f'{mm.group(1)}"{m.group(1)}"', flat, count=1)
    return "\t" + flat + "\n"


def write_symbol_library() -> None:
    os.makedirs(LIB_DIR, exist_ok=True)
    body = ch552t_symbol() + flatten_derived("Power_Protection", "USBLC6-2SC6")
    with open(SYM_LIB, "w", encoding="utf-8", newline="\n") as f:
        f.write(f'(kicad_symbol_lib\n\t(version 20241209)\n\t(generator "{GEN}")\n\t(generator_version "9.0")\n{body})\n')


def lib_symbol_text(lib_id: str) -> str:
    lib, name = lib_id.split(":")
    path = SYM_LIB if lib == "voicekey" else os.path.join(KICAD_SYM, f"{lib}.kicad_sym")
    text = open(path, encoding="utf-8").read()
    blk = block_at(text, text.index(f'\n\t(symbol "{name}"') + 2)
    return blk.replace(f'(symbol "{name}"', f'(symbol "{lib_id}"', 1)


@dataclass
class LibPin:
    number: str
    x: float
    y: float
    angle: int


def lib_field_positions(lib_id: str) -> dict[str, tuple[float, float, float]]:
    tree = parse_sexpr(lib_symbol_text(lib_id))
    out = {}
    for prop in find_all(tree, "property"):
        at = find1(prop, "at")
        if at:
            out[prop[1]] = (float(at[1]), float(at[2]), float(at[3]) if len(at) > 3 else 0.0)
    return out


def lib_pins(lib_id: str) -> list[LibPin]:
    tree = parse_sexpr(lib_symbol_text(lib_id))
    pins: list[LibPin] = []

    def walk(node):
        for child in node:
            if isinstance(child, list) and child:
                if child[0] == "pin":
                    at = find1(child, "at")
                    num = find1(child, "number")[1]
                    pins.append(LibPin(num, float(at[1]), float(at[2]), int(float(at[3]))))
                elif child[0] == "symbol":
                    walk(child)

    walk(tree)
    return pins


# ---------------------------------------------------------------------------
# Project footprint library
# ---------------------------------------------------------------------------

def fp_header(name: str, descr: str, tags: str, attr: str, ref_y: float, val_y: float) -> str:
    def prop(pname, value, y, layer, hide=False, size=0.8):
        h = "\n\t\t(hide yes)" if hide else ""
        return (f'\t(property "{pname}" "{value}"\n\t\t(at 0 {fmt(y)} 0)\n\t\t(layer "{layer}"){h}\n'
                f'\t\t(uuid "{uid(name, "prop", pname)}")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size {size} {size})\n'
                f"\t\t\t\t(thickness 0.12)\n\t\t\t)\n\t\t)\n\t)\n")
    return (f'(footprint "{name}"\n\t(version 20241229)\n\t(generator "{GEN}")\n\t(generator_version "9.0")\n'
            f'\t(layer "F.Cu")\n\t(descr "{descr}")\n\t(tags "{tags}")\n'
            + prop("Reference", "REF**", ref_y, "F.SilkS")
            + prop("Value", name, val_y, "F.Fab")
            + prop("Datasheet", "", 0, "F.Fab", True)
            + prop("Description", descr, 0, "F.Fab", True)
            + f"\t(attr {attr})\n")


def fp_circle(name: str, tag: str, r: float, layer: str, width: float) -> str:
    return (f"\t(fp_circle\n\t\t(center 0 0)\n\t\t(end {fmt(r)} 0)\n\t\t(stroke\n\t\t\t(width {fmt(width)})\n\t\t\t(type solid)\n\t\t)\n"
            f'\t\t(fill no)\n\t\t(layer "{layer}")\n\t\t(uuid "{uid(name, tag)}")\n\t)\n')


def fp_rect(name: str, tag: str, x1: float, y1: float, x2: float, y2: float, layer: str, width: float) -> str:
    return (f"\t(fp_rect\n\t\t(start {fmt(x1)} {fmt(y1)})\n\t\t(end {fmt(x2)} {fmt(y2)})\n\t\t(stroke\n\t\t\t(width {fmt(width)})\n"
            f'\t\t\t(type solid)\n\t\t)\n\t\t(fill no)\n\t\t(layer "{layer}")\n\t\t(uuid "{uid(name, tag)}")\n\t)\n')


def fp_line(name: str, tag: str, x1: float, y1: float, x2: float, y2: float, layer: str, width: float) -> str:
    return (f"\t(fp_line\n\t\t(start {fmt(x1)} {fmt(y1)})\n\t\t(end {fmt(x2)} {fmt(y2)})\n\t\t(stroke\n\t\t\t(width {fmt(width)})\n"
            f'\t\t\t(type solid)\n\t\t)\n\t\t(layer "{layer}")\n\t\t(uuid "{uid(name, tag)}")\n\t)\n')


def write_dome_footprint() -> None:
    name = "Dome_4mm_Pads"
    s = fp_header(name, "Contact pads for a 4mm four-leg metal snap dome; centre pad = signal, ring = GND with a 70 deg gap "
                  "at +X for the centre-pad escape trace (align the gap between two dome legs). ENIG finish, no paste.",
                  "metal dome snap tactile", "smd", -3.4, 3.4)
    s += fp_circle(name, "crtyd", 2.6, "F.CrtYd", 0.05)
    s += fp_circle(name, "fab", 2.0, "F.Fab", 0.1)
    s += fp_circle(name, "silk", 2.8, "F.SilkS", 0.12)
    s += (f'\t(pad "1" smd circle\n\t\t(at 0 0)\n\t\t(size 1.6 1.6)\n\t\t(layers "F.Cu" "F.Mask")\n'
          f'\t\t(uuid "{uid(name, "pad1")}")\n\t)\n')
    r, half_gap = 1.75, 35.0
    gx, gy = r * math.cos(math.radians(half_gap)), r * math.sin(math.radians(half_gap))
    # Ring anchor sits at 180 deg; primitive coordinates are relative to the anchor.
    s += (f'\t(pad "2" smd custom\n\t\t(at {fmt(-r)} 0)\n\t\t(size 0.5 0.5)\n\t\t(layers "F.Cu" "F.Mask")\n'
          f"\t\t(options\n\t\t\t(clearance outline)\n\t\t\t(anchor circle)\n\t\t)\n\t\t(primitives\n"
          f"\t\t\t(gr_arc\n\t\t\t\t(start {fmt(gx + r)} {fmt(gy)})\n\t\t\t\t(mid 0 0)\n\t\t\t\t(end {fmt(gx + r)} {fmt(-gy)})\n"
          f"\t\t\t\t(width 0.9)\n\t\t\t)\n\t\t)\n"
          f'\t\t(uuid "{uid(name, "pad2")}")\n\t)\n')
    s += "\t(embedded_fonts no)\n)\n"
    open(os.path.join(FP_LIB, f"{name}.kicad_mod"), "w", encoding="utf-8", newline="\n").write(s)


def write_mounting_hole_m16() -> None:
    name = "MountingHole_1.7mm_M1.6"
    s = fp_header(name, "Non-plated mounting hole for M1.6 screw", "mounting hole M1.6", "exclude_from_pos_files exclude_from_bom", -2.4, 2.4)
    s += fp_circle(name, "crtyd", 1.8, "F.CrtYd", 0.05)
    s += fp_circle(name, "cmts", 1.6, "Cmts.User", 0.15)
    s += (f'\t(pad "" np_thru_hole circle\n\t\t(at 0 0)\n\t\t(size 1.7 1.7)\n\t\t(drill 1.7)\n\t\t(layers "*.Cu" "*.Mask")\n'
          f'\t\t(uuid "{uid(name, "pad")}")\n\t)\n')
    s += "\t(embedded_fonts no)\n)\n"
    open(os.path.join(FP_LIB, f"{name}.kicad_mod"), "w", encoding="utf-8", newline="\n").write(s)


def write_wire_pads(n: int, pitch: float, w: float, h: float) -> str:
    """Pads stacked along Y; pad 1 at the top. Long axis along X for wire soldering."""
    name = f"SolderWirePads_1x{n:02d}_P{fmt(pitch)}mm"
    span = (n - 1) * pitch
    s = fp_header(name, f"{n} hand-solder wire pads, {fmt(pitch)}mm pitch", "wire solder pads", "smd", -h / 2 - 1.2, span + h / 2 + 1.2)
    cx, cy = w / 2 + 0.25, h / 2 + 0.25
    s += fp_rect(name, "crtyd", -cx, -cy, cx, span + cy, "F.CrtYd", 0.05)
    s += fp_rect(name, "fab", -w / 2, -h / 2, w / 2, span + h / 2, "F.Fab", 0.1)
    s += fp_line(name, "pin1", -cx - 0.25, -h / 2, -cx - 0.25, h / 2, "F.SilkS", 0.12)
    for i in range(n):
        s += (f'\t(pad "{i + 1}" smd roundrect\n\t\t(at 0 {fmt(i * pitch)})\n\t\t(size {fmt(w)} {fmt(h)})\n'
              f'\t\t(layers "F.Cu" "F.Mask" "F.Paste")\n\t\t(roundrect_rratio 0.25)\n\t\t(uuid "{uid(name, "pad", str(i))}")\n\t)\n')
    s += "\t(embedded_fonts no)\n)\n"
    open(os.path.join(FP_LIB, f"{name}.kicad_mod"), "w", encoding="utf-8", newline="\n").write(s)
    return name


def write_footprint_library() -> None:
    os.makedirs(FP_LIB, exist_ok=True)
    write_dome_footprint()
    write_mounting_hole_m16()
    write_wire_pads(4, 2.0, 2.0, 1.2)
    write_wire_pads(2, 2.0, 2.0, 1.2)
    write_wire_pads(6, 1.5, 1.6, 0.9)


# ---------------------------------------------------------------------------
# Board descriptions
# ---------------------------------------------------------------------------

@dataclass
class Part:
    ref: str
    lib_id: str
    value: str
    footprint: str
    sch: tuple[float, float]
    pins: dict[str, str | None]  # pin number -> net (None = no-connect)
    pcb: tuple[float, float, float] | None = None  # x, y, rotation (board-relative mm)
    side: str = "F"
    dnp: bool = False
    mpn: str = ""
    note: str = ""
    in_bom: bool = True
    lcsc: str = ""


# LCSC / JLCPCB part numbers, checked against the LCSC catalogue on 2026-12-14.
LCSC = {
    "voicekey-main": {
        "U1": "C111367", "U2": "C7519", "J1": "C160404", "J3": "C160402", "J5": "C160402",
        "D1": "C2936981", "D2": "C2936981", "R1": "C25744", "R2": "C25076", "R3": "C25076",
        "C1": "C19666", "C2": "C1525", "C3": "C1525", "C4": "C15195", "C5": "C15195", "C6": "C52923",
        "FB1": "C21189", "SW1": "C99271",
    },
    "voicekey-key": {"J1": "C160402"},
}


@dataclass
class Board:
    name: str
    title: str
    rev: str
    size: tuple[float, float]
    thickness: float
    parts: list[Part]
    notes: list[tuple[float, float, str]] = field(default_factory=list)
    silk: list[tuple[float, float, str, str, float, float]] = field(default_factory=list)  # x, y, text, layer, size, angle
    envelope: tuple[float, float, float, float] | None = None
    fab_notes: list[str] = field(default_factory=list)
    zones: bool = True


R0402 = "Resistor_SMD:R_0402_1005Metric"
C0402 = "Capacitor_SMD:C_0402_1005Metric"
C0603 = "Capacitor_SMD:C_0603_1608Metric"
TP = "TestPoint:TestPoint_Pad_D1.0mm"


def main_board() -> Board:
    p = [
        # USB input and protection
        Part("J1", "Connector_Generic:Conn_01x04", "USB_TO_HOST", "Connector_JST:JST_SH_SM04B-SRSS-TB_1x04-1MP_P1.00mm_Horizontal",
             (30.48, 50.8), {"1": "VBUS", "2": "USB_DM", "3": "USB_DP", "4": "GND"}, (37.5, 10.7, 0),
             mpn="JST SM04B-SRSS-TB(LF)(SN)", note="To mainboard USB 2.0 pins (VBUS/D-/D+/GND)"),
        Part("J2", "Connector_Generic:Conn_01x04", "USB_WIRE_PADS", "voicekey:SolderWirePads_1x04_P2mm",
             (30.48, 76.2), {"1": "VBUS", "2": "USB_DM", "3": "USB_DP", "4": "GND"}, (45.5, 6.8, 0), in_bom=False,
             note="Alternative to J1: solder the 4 wires directly"),
        Part("C6", "Device:C_Small", "1u", C0402, (53.34, 55.88), {"1": "VBUS", "2": "GND"}, (34.5, 1.8, 0), mpn="1uF 16V X5R 0402"),
        Part("FB1", "Device:FerriteBead_Small", "0R", "Inductor_SMD:L_0603_1608Metric", (66.04, 40.64),
             {"1": "VBUS", "2": "+5V"}, (34.5, 5.5, 0), mpn="0R 0603 (or 600R@100MHz bead)"),
        Part("C1", "Device:C_Small", "4.7u", C0603, (81.28, 55.88), {"1": "+5V", "2": "GND"}, (34.5, 3.6, 0), mpn="4.7uF 10V X5R 0603"),
        Part("U2", "voicekey:USBLC6-2SC6", "USBLC6-2SC6", "Package_TO_SOT_SMD:SOT-23-6", (66.04, 76.2),
             {"1": "USB_DM", "6": "USB_DM", "3": "USB_DP", "4": "USB_DP", "5": "VBUS", "2": "GND"}, (30.8, 10.6, 0),
             mpn="ST USBLC6-2SC6"),
        # MCU
        Part("U1", "voicekey:CH552T", "CH552T", "Package_SO:TSSOP-20_4.4x6.5mm_P0.65mm", (149.86, 76.2),
             {"1": None, "2": "KEY2", "3": "SPARE_P15", "4": "SPARE_P16", "5": "SPARE_P17", "6": "RST",
              "7": None, "8": "SPARE_P11", "9": "UART_TX", "10": "UART_RX", "11": "KEY1", "12": None,
              "13": None, "14": "USB_DP", "15": "USB_DM", "16": None, "17": None, "18": "GND",
              "19": "+5V", "20": "V33"}, (21.5, 7.0, 270), mpn="WCH CH552T"),
        Part("C2", "Device:C_Small", "100n", C0402, (114.3, 40.64), {"1": "+5V", "2": "GND"}, (23.4, 12.4, 90), mpn="100nF 16V X7R 0402",
             note="Within 1mm of U1 pin 19"),
        Part("C3", "Device:C_Small", "100n", C0402, (127.0, 40.64), {"1": "V33", "2": "GND"}, (24.75, 12.4, 90), mpn="100nF 16V X7R 0402",
             note="Within 1mm of U1 pin 20"),
        Part("R1", "Device:R_Small", "10k", R0402, (190.5, 40.64), {"1": "V33", "2": "BOOT"}, (21.9, 12.4, 90), mpn="10k 1% 0402"),
        Part("SJ1", "Jumper:SolderJumper_2_Open", "BOOT", "Jumper:SolderJumper-2_P1.3mm_Open_RoundedPad1.0x1.5mm",
             (203.2, 55.88), {"1": "USB_DP", "2": "BOOT"}, (19.3, 12.5, 0), in_bom=False,
             note="Short, then power up: D+ pulled to V33 via 10k -> ROM bootloader"),
        # Key inputs
        Part("J3", "Connector_Generic:Conn_01x02", "KEY1", "Connector_JST:JST_SH_SM02B-SRSS-TB_1x02-1MP_P1.00mm_Horizontal",
             (30.48, 137.16), {"1": "KEY1_RAW", "2": "GND"}, (9.5, 10.7, 0), mpn="JST SM02B-SRSS-TB(LF)(SN)",
             note="Cable to the front key board"),
        Part("J4", "Connector_Generic:Conn_01x02", "KEY1_MEMBRANE", "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
             (30.48, 157.48), {"1": "KEY1_RAW", "2": "GND"}, (2.6, 3.0, 90), dnp=True,
             note="Solder a membrane switch tail (2.54mm crimp pins) here instead of J3"),
        Part("SW1", "Switch:SW_Push", "BENCH_KEY", "Button_Switch_SMD:SW_Push_1P1T_NO_CK_KMR2", (30.48, 180.34),
             {"1": "KEY1_RAW", "2": "GND"}, (11.0, 3.2, 0), dnp=True, mpn="C&K KMR231GLFS",
             note="Bring-up button; not assembled by default (KMR2 parts are scarce), hand-solder if needed"),
        Part("D1", "Device:D_TVS_Small", "PESD5V0S1BB", "Diode_SMD:D_SOD-523", (68.58, 157.48), {"1": "KEY1_RAW", "2": "GND"},
             (14.8, 7.0, 0), mpn="PESD5V0S1BB (bidirectional, SOD-523)"),
        Part("R2", "Device:R_Small", "100R", R0402, (81.28, 142.24), {"1": "KEY1_RAW", "2": "KEY1"}, (14.8, 8.6, 0), mpn="100R 0402"),
        Part("C4", "Device:C_Small", "10n", C0402, (93.98, 157.48), {"1": "KEY1", "2": "GND"}, (14.8, 10.0, 0), dnp=True, mpn="10nF 0402"),
        Part("J5", "Connector_Generic:Conn_01x02", "KEY2_SPARE", "Connector_JST:JST_SH_SM02B-SRSS-TB_1x02-1MP_P1.00mm_Horizontal",
             (127.0, 157.48), {"1": "KEY2_RAW", "2": "GND"}, (29.0, 3.3, 180), dnp=True, mpn="JST SM02B-SRSS-TB(LF)(SN)",
             note="Spare second key input"),
        Part("D2", "Device:D_TVS_Small", "PESD5V0S1BB", "Diode_SMD:D_SOD-523", (149.86, 172.72), {"1": "KEY2_RAW", "2": "GND"},
             (27.2, 7.6, 0), dnp=True, mpn="PESD5V0S1BB (bidirectional, SOD-523)"),
        Part("R3", "Device:R_Small", "100R", R0402, (165.1, 157.48), {"1": "KEY2_RAW", "2": "KEY2"}, (27.2, 9.2, 0), dnp=True, mpn="100R 0402"),
        Part("C5", "Device:C_Small", "10n", C0402, (190.5, 142.24), {"1": "KEY2", "2": "GND"}, (27.2, 10.6, 0), dnp=True, mpn="10nF 0402"),
        # Test points and spare I/O (bottom side, copper only)
        Part("TP1", "Connector:TestPoint", "VBUS", TP, (233.68, 30.48), {"1": "VBUS"}, (39.0, 12.0, 0), side="B", in_bom=False),
        Part("TP2", "Connector:TestPoint", "GND", TP, (233.68, 45.72), {"1": "GND"}, (41.5, 12.0, 0), side="B", in_bom=False),
        Part("TP3", "Connector:TestPoint", "D+", TP, (233.68, 60.96), {"1": "USB_DP"}, (36.5, 2.0, 0), side="B", in_bom=False),
        Part("TP4", "Connector:TestPoint", "D-", TP, (233.68, 76.2), {"1": "USB_DM"}, (39.0, 2.0, 0), side="B", in_bom=False),
        Part("TP5", "Connector:TestPoint", "KEY1", TP, (259.08, 30.48), {"1": "KEY1"}, (23.0, 2.0, 0), side="B", in_bom=False),
        Part("TP6", "Connector:TestPoint", "RST", TP, (259.08, 45.72), {"1": "RST"}, (20.5, 2.0, 0), side="B", in_bom=False),
        Part("TP7", "Connector:TestPoint", "TXD", TP, (259.08, 60.96), {"1": "UART_TX"}, (15.5, 2.0, 0), side="B", in_bom=False),
        Part("TP8", "Connector:TestPoint", "RXD", TP, (259.08, 76.2), {"1": "UART_RX"}, (18.0, 2.0, 0), side="B", in_bom=False),
        Part("J6", "Connector_Generic:Conn_01x06", "SPARE_IO", "voicekey:SolderWirePads_1x06_P1.5mm", (241.3, 116.84),
             {"1": "+5V", "2": "SPARE_P15", "3": "SPARE_P16", "4": "SPARE_P17", "5": "SPARE_P11", "6": "GND"},
             (20.25, 12.0, 270), side="B", in_bom=False, note="Spare GPIO breakout, bottom side"),
        Part("H1", "Mechanical:MountingHole", "M2", "MountingHole:MountingHole_2.2mm_M2", (233.68, 142.24), {}, (3.0, 11.0, 0), in_bom=False),
        Part("H2", "Mechanical:MountingHole", "M2", "MountingHole:MountingHole_2.2mm_M2", (254.0, 142.24), {}, (44.5, 3.0, 0), in_bom=False),
    ]
    notes = [
        (20.32, 20.32, "USB 2.0 from mainboard + ESD"),
        (101.6, 20.32, "MCU: CH552T, powered from VBUS, internal 1.5k D+ pull-up, no crystal"),
        (101.6, 25.4, "UDP/UDM must not have series resistors (datasheet section 4)"),
        (20.32, 124.46, "KEY1 = P3.3 (low level wakes the chip, enables USB remote wake). KEY2 = P1.4 spare"),
        (220.98, 20.32, "Test points and spare I/O (bottom side)"),
        (101.6, 116.84, "BOOT recovery: short SJ1 and power up. Normal update: firmware LJMP 0x3800"),
    ]
    silk = [
        (9.0, 6.6, "VOICEKEY MAIN EVT-A", "B.SilkS", 0.8, 0),
        (9.5, 6.6, "KEY1", "F.SilkS", 0.8, 0),
        (31.2, 7.5, "KEY2", "F.SilkS", 0.8, 0),
        (37.5, 6.6, "USB", "F.SilkS", 0.8, 0),
        (16.0, 12.6, "BOOT", "F.SilkS", 0.8, 0),
        (43.3, 6.8, "V", "F.SilkS", 0.8, 0), (43.3, 8.8, "D-", "F.SilkS", 0.8, 0),
        (43.3, 10.8, "D+", "F.SilkS", 0.8, 0), (43.3, 12.8, "G", "F.SilkS", 0.8, 0),
    ]
    fab = [
        "2 layers, 0.8 mm FR4, 1 oz, ENIG, matte black mask",
        "Min track/space 0.15/0.15 mm, via 0.32/0.6 mm",
        "Top side assembly only; bottom = test pads",
        "Envelope (measured): 75 x 18 mm strip next to battery; board 48 x 14 leaves margin",
        "Component height <= 3.0 mm (J1/J3 are the tallest at ~2.95 mm)",
    ]
    return Board("voicekey-main", "Voice Key - Main Board (CH552T USB HID)", "EVT-A", (48.0, 14.0), 0.8, p,
                 notes, silk, envelope=(-3.0, -2.0, 72.0, 16.0), fab_notes=fab)


def key_board() -> Board:
    p = [
        Part("SW1", "Switch:SW_Push", "DOME_4MM", "voicekey:Dome_4mm_Pads", (50.8, 50.8), {"1": "KEY_RAW", "2": "GND"},
             (10.0, 3.25, 0), dnp=True, mpn="4mm 4-leg metal dome ~1.8N + PET retainer",
             note="Not SMT-assembled: apply the dome by hand after assembly; pads ENIG, no paste"),
        Part("J1", "Connector_Generic:Conn_01x02", "KEY_CABLE", "Connector_JST:JST_SH_SM02B-SRSS-TB_1x02-1MP_P1.00mm_Horizontal",
             (91.44, 50.8), {"1": "KEY_RAW", "2": "GND"}, (9.5, 3.25, 90), side="B", mpn="JST SM02B-SRSS-TB(LF)(SN)",
             note="Bottom side; cable to main board J3"),
        Part("J2", "Connector_Generic:Conn_01x02", "KEY_WIRE_PADS", "voicekey:SolderWirePads_1x02_P2mm", (91.44, 71.12),
             {"1": "KEY_RAW", "2": "GND"}, (15.0, 4.25, 0), side="B", in_bom=False, note="Alternative to J1: solder wires"),
        Part("H1", "Mechanical:MountingHole", "M1.6", "voicekey:MountingHole_1.7mm_M1.6", (50.8, 76.2), {}, (2.0, 3.25, 0), in_bom=False),
        Part("H2", "Mechanical:MountingHole", "M1.6", "voicekey:MountingHole_1.7mm_M1.6", (66.04, 76.2), {}, (18.0, 3.25, 0), in_bom=False),
    ]
    notes = [
        (30.48, 30.48, "Front key board: sits behind the front-bezel pill slot and backs the keycap"),
        (30.48, 35.56, "Dome ring = GND, centre = KEY_RAW. Board height follows the bezel's inner height"),
    ]
    silk = [(5.4, 3.25, "KEY", "F.SilkS", 0.8, 90), (14.6, 3.25, "EVT-A", "F.SilkS", 0.8, 90)]
    fab = [
        "2 layers, 1.0 mm FR4 (stiffer backer), 1 oz, ENIG mandatory (dome contact)",
        "No silkscreen or vias inside the dome pad area",
        "Final height = bezel inner height - 1.0 mm; hole pitch follows the bezel bosses",
    ]
    return Board("voicekey-key", "Voice Key - Front Key Board (4mm dome)", "EVT-A", (20.0, 6.5), 1.0, p, notes, silk, fab_notes=fab, zones=True)


# ---------------------------------------------------------------------------
# Schematic writer
# ---------------------------------------------------------------------------

def write_schematic(board: Board, out_dir: str) -> str:
    root = uid(board.name, "sheet")
    lib_ids = sorted({part.lib_id for part in board.parts})
    items: list[str] = []
    for part in board.parts:
        sx, sy = part.sch
        sym_uuid = uid(board.name, "sym", part.ref)
        is_power = part.lib_id.startswith("power:")
        lib_at = lib_field_positions(part.lib_id)
        rx, ry, ra = lib_at.get("Reference", (2.54, 3.81, 0.0))
        vx, vy, va = lib_at.get("Value", (2.54, -3.81, 0.0))
        fields = [
            ("Reference", part.ref, sx + rx, sy - ry, ra, is_power),
            ("Value", part.value, sx + vx, sy - vy, va, is_power),
            ("Footprint", part.footprint, sx, sy, 0.0, True),
            ("Datasheet", "~", sx, sy, 0.0, True),
            ("Description", part.note, sx, sy, 0.0, True),
        ]
        if part.mpn:
            fields.append(("MPN", part.mpn, sx, sy, 0.0, True))
        lcsc = part.lcsc or LCSC.get(board.name, {}).get(part.ref, "")
        if lcsc:
            fields.append(("LCSC", lcsc, sx, sy, 0.0, True))
        props = ""
        for name, value, x, y, angle, hidden in fields:
            h = "\n\t\t\t\t(hide yes)" if hidden else ""
            props += (f'\t\t(property "{name}" "{value}"\n\t\t\t(at {fmt(x)} {fmt(y)} {fmt(angle)})\n\t\t\t(effects\n\t\t\t\t(font\n'
                      f"\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t){h}\n\t\t\t)\n\t\t)\n")
        pins = lib_pins(part.lib_id)
        pin_entries = "".join(f'\t\t(pin "{pin.number}"\n\t\t\t(uuid "{uid(board.name, "pin", part.ref, pin.number)}")\n\t\t)\n'
                              for pin in pins)
        on_board = "yes" if part.footprint else "no"
        items.append(
            f'\t(symbol\n\t\t(lib_id "{part.lib_id}")\n\t\t(at {fmt(sx)} {fmt(sy)} 0)\n\t\t(unit 1)\n\t\t(exclude_from_sim no)\n'
            f'\t\t(in_bom {"yes" if part.in_bom else "no"})\n\t\t(on_board {on_board})\n\t\t(dnp {"yes" if part.dnp else "no"})\n'
            f'\t\t(uuid "{sym_uuid}")\n{props}{pin_entries}\t\t(instances\n\t\t\t(project "{board.name}"\n'
            f'\t\t\t\t(path "/{root}"\n\t\t\t\t\t(reference "{part.ref}")\n\t\t\t\t\t(unit 1)\n\t\t\t\t)\n\t\t\t)\n\t\t)\n\t)\n')
        for pin in pins:
            ex, ey = sx + pin.x, sy - pin.y
            net = part.pins.get(pin.number, "__unlisted__")
            if net == "__unlisted__":
                raise SystemExit(f"{board.name}: {part.ref} pin {pin.number} has no net assignment")
            if net is None:
                items.append(f'\t(no_connect\n\t\t(at {fmt(ex)} {fmt(ey)})\n\t\t(uuid "{uid(board.name, "nc", part.ref, pin.number)}")\n\t)\n')
                continue
            rad = {0: (1, 0), 90: (0, 1), 180: (-1, 0), 270: (0, -1)}[pin.angle % 360]
            ox, oy = -rad[0], rad[1]  # outward, schematic coordinates (y down)
            lx, ly = ex + 2.54 * ox, ey + 2.54 * oy
            angle = {(1, 0): 0, (-1, 0): 180, (0, -1): 90, (0, 1): 270}[(ox, oy)]
            items.append(f"\t(wire\n\t\t(pts\n\t\t\t(xy {fmt(ex)} {fmt(ey)}) (xy {fmt(lx)} {fmt(ly)})\n\t\t)\n"
                         f'\t\t(stroke\n\t\t\t(width 0)\n\t\t\t(type default)\n\t\t)\n\t\t(uuid "{uid(board.name, "wire", part.ref, pin.number)}")\n\t)\n')
            # Global labels keep net names free of the "/" sheet prefix, which JLCEDA keeps verbatim.
            just = "right" if angle in (180, 270) else "left"
            items.append(f'\t(global_label "{net}"\n\t\t(shape passive)\n\t\t(at {fmt(lx)} {fmt(ly)} {angle})\n'
                         f'\t\t(fields_autoplaced yes)\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 1.27 1.27)\n\t\t\t)\n'
                         f'\t\t\t(justify {just})\n\t\t)\n\t\t(uuid "{uid(board.name, "label", part.ref, pin.number)}")\n'
                         f'\t\t(property "Intersheetrefs" "${{INTERSHEET_REFS}}"\n\t\t\t(at {fmt(lx)} {fmt(ly)} 0)\n'
                         f'\t\t\t(effects\n\t\t\t\t(font\n\t\t\t\t\t(size 1.27 1.27)\n\t\t\t\t)\n\t\t\t\t(hide yes)\n\t\t\t)\n\t\t)\n\t)\n')
    for i, (x, y, text) in enumerate(board.notes):
        items.append(f'\t(text "{text}"\n\t\t(exclude_from_sim no)\n\t\t(at {fmt(x)} {fmt(y)} 0)\n\t\t(effects\n\t\t\t(font\n'
                     f'\t\t\t\t(size 1.524 1.524)\n\t\t\t)\n\t\t\t(justify left bottom)\n\t\t)\n\t\t(uuid "{uid(board.name, "note", str(i))}")\n\t)\n')
    lib_block = "".join("\t\t" + lib_symbol_text(lid).replace("\n", "\n\t") + "\n" for lid in lib_ids)
    sch = (f'(kicad_sch\n\t(version 20250114)\n\t(generator "{GEN}")\n\t(generator_version "9.0")\n\t(uuid "{root}")\n'
           f'\t(paper "A4")\n\t(title_block\n\t\t(title "{board.title}")\n\t\t(date "{DATE}")\n\t\t(rev "{board.rev}")\n'
           f'\t\t(company "AhaStudio")\n\t\t(comment 1 "Generated by hardware/voice-key/tools/generate.py; edit in KiCad from here on")\n\t)\n'
           f"\t(lib_symbols\n{lib_block}\t)\n{''.join(items)}"
           f'\t(sheet_instances\n\t\t(path "/"\n\t\t\t(page "1")\n\t\t)\n\t)\n\t(embedded_fonts no)\n)\n')
    path = os.path.join(out_dir, f"{board.name}.kicad_sch")
    open(path, "w", encoding="utf-8", newline="\n").write(sch)
    return path


# ---------------------------------------------------------------------------
# Netlist -> PCB
# ---------------------------------------------------------------------------

@dataclass
class NetComp:
    ref: str
    footprint: str
    value: str
    tstamp: str


def read_netlist(sch_path: str, out_dir: str):
    net_path = os.path.join(out_dir, ".generate.net")
    subprocess.run(["kicad-cli", "sch", "export", "netlist", "--format", "kicadsexpr", "-o", net_path, sch_path],
                   check=True, capture_output=True)
    tree = parse_sexpr(open(net_path, encoding="utf-8").read())
    os.remove(net_path)
    comps: dict[str, NetComp] = {}
    for comp in find_all(find1(tree, "components"), "comp"):
        ref = find1(comp, "ref")[1]
        fp = find1(comp, "footprint")
        ts = find1(comp, "tstamps")
        comps[ref] = NetComp(ref, fp[1] if fp else "", find1(comp, "value")[1], ts[1] if ts else "")
    pin_nets: dict[tuple[str, str], str] = {}
    for net in find_all(find1(tree, "nets"), "net"):
        name = find1(net, "name")[1]
        for node in find_all(net, "node"):
            pin_nets[(find1(node, "ref")[1], find1(node, "pin")[1])] = name
    return comps, pin_nets


def footprint_dir(nick: str) -> str:
    return FP_LIB if nick == "voicekey" else os.path.join(KICAD_FP, f"{nick}.pretty")


def mm(x: float, y: float) -> pcbnew.VECTOR2I:
    return pcbnew.VECTOR2I_MM(x, y)


def add_text(board_obj, text: str, x: float, y: float, layer: int, size: float, mirrored: bool = False,
             angle: float = 0.0) -> None:
    t = pcbnew.PCB_TEXT(board_obj)
    t.SetText(text)
    t.SetPosition(mm(x, y))
    t.SetLayer(layer)
    t.SetTextAngleDegrees(angle)
    t.SetTextSize(pcbnew.VECTOR2I_MM(size, size))
    t.SetTextThickness(pcbnew.FromMM(max(0.1, size * 0.15)))
    t.SetMirrored(mirrored)
    board_obj.Add(t)


def add_rounded_outline(board_obj, ox: float, oy: float, w: float, h: float, r: float, layer: int, width: float) -> None:
    def seg(x1, y1, x2, y2):
        s = pcbnew.PCB_SHAPE(board_obj, pcbnew.SHAPE_T_SEGMENT)
        s.SetStart(mm(x1, y1))
        s.SetEnd(mm(x2, y2))
        s.SetLayer(layer)
        s.SetWidth(pcbnew.FromMM(width))
        board_obj.Add(s)

    def arc(cx, cy, sx, sy, ex, ey):
        s = pcbnew.PCB_SHAPE(board_obj, pcbnew.SHAPE_T_ARC)
        k = 0.70710678
        mx = cx + (sx - cx + ex - cx) * k
        my = cy + (sy - cy + ey - cy) * k
        s.SetArcGeometry(mm(sx, sy), mm(mx, my), mm(ex, ey))
        s.SetLayer(layer)
        s.SetWidth(pcbnew.FromMM(width))
        board_obj.Add(s)

    x0, y0, x1, y1 = ox, oy, ox + w, oy + h
    seg(x0 + r, y0, x1 - r, y0)
    seg(x1, y0 + r, x1, y1 - r)
    seg(x1 - r, y1, x0 + r, y1)
    seg(x0, y1 - r, x0, y0 + r)
    arc(x1 - r, y0 + r, x1 - r, y0, x1, y0 + r)
    arc(x1 - r, y1 - r, x1, y1 - r, x1 - r, y1)
    arc(x0 + r, y1 - r, x0 + r, y1, x0, y1 - r)
    arc(x0 + r, y0 + r, x0, y0 + r, x0 + r, y0)


def write_pcb(board: Board, sch_path: str, out_dir: str) -> str:
    comps, pin_nets = read_netlist(sch_path, out_dir)
    pcb_path = os.path.join(out_dir, f"{board.name}.kicad_pcb")
    for stale in (pcb_path, pcb_path.replace(".kicad_pcb", ".kicad_pro"), pcb_path.replace(".kicad_pcb", ".kicad_prl")):
        if os.path.exists(stale):
            os.remove(stale)
    b = pcbnew.NewBoard(pcb_path)
    ds = b.GetDesignSettings()
    ds.SetBoardThickness(pcbnew.FromMM(board.thickness))
    ds.m_TrackMinWidth = pcbnew.FromMM(0.15)
    ds.m_MinClearance = pcbnew.FromMM(0.15)
    ds.m_ViasMinSize = pcbnew.FromMM(0.6)
    ds.m_MinThroughDrill = pcbnew.FromMM(0.3)
    ds.m_ViasMinAnnularWidth = pcbnew.FromMM(0.13)
    ds.m_CopperEdgeClearance = pcbnew.FromMM(0.3)
    ds.m_HoleClearance = pcbnew.FromMM(0.25)
    ds.m_SilkClearance = pcbnew.FromMM(0.0)
    # 0.32 mm drill keeps vias clear of JLCEDA's default 0.3 mm minimum after its mil rounding.
    default_class = ds.m_NetSettings.GetDefaultNetclass()
    default_class.SetViaDiameter(pcbnew.FromMM(0.6))
    default_class.SetViaDrill(pcbnew.FromMM(0.32))
    ox, oy = 100.0, 80.0
    w, h = board.size

    nets: dict[str, pcbnew.NETINFO_ITEM] = {}
    # KiCad names the nets of unconnected pins "unconnected-(...)"; JLCEDA's schematic has no such
    # nets, so leaving those pads net-less keeps the two netlists comparable after import.
    for name in sorted(n for n in set(pin_nets.values()) if not n.startswith("unconnected-")):
        ni = pcbnew.NETINFO_ITEM(b, name)
        b.Add(ni)
        nets[name] = ni

    parts = {p.ref: p for p in board.parts}
    for ref, comp in sorted(comps.items()):
        part = parts[ref]
        if not comp.footprint or part.pcb is None:
            continue
        nick, fp_name = comp.footprint.split(":")
        fp = pcbnew.FootprintLoad(footprint_dir(nick), fp_name)
        if fp is None:
            raise SystemExit(f"footprint not found: {comp.footprint}")
        fp.SetFPID(pcbnew.LIB_ID(nick, fp_name))
        fp.SetReference(ref)
        fp.SetValue(comp.value)
        fp.SetPath(pcbnew.KIID_PATH(f"/{comp.tstamp}"))
        fp.SetSheetname("/")
        fp.SetSheetfile(os.path.basename(sch_path))
        fp.SetDNP(part.dnp)
        fp.SetExcludedFromBOM(not part.in_bom)
        b.Add(fp)
        x, y, rot = part.pcb
        fp.SetPosition(mm(ox + x, oy + y))
        fp.SetOrientationDegrees(rot)
        if part.side == "B":
            fp.Flip(fp.GetPosition(), pcbnew.FLIP_DIRECTION_TOP_BOTTOM)
        for pad in fp.Pads():
            net = pin_nets.get((ref, pad.GetNumber()))
            if net in nets:
                pad.SetNet(nets[net])
        ref_text = fp.Reference()
        ref_text.SetTextSize(pcbnew.VECTOR2I_MM(0.6, 0.6))
        ref_text.SetTextThickness(pcbnew.FromMM(0.1))
        ref_text.SetVisible(False)
        fp.Value().SetVisible(False)

    add_rounded_outline(b, ox, oy, w, h, 1.0, pcbnew.Edge_Cuts, 0.05)
    if board.envelope:
        ex0, ey0, ex1, ey1 = board.envelope
        add_rounded_outline(b, ox + ex0, oy + ey0, ex1 - ex0, ey1 - ey0, 0.5, pcbnew.Dwgs_User, 0.1)
        add_text(b, f"Available envelope {fmt(ex1 - ex0)} x {fmt(ey1 - ey0)} mm (measured)",
                 ox + (ex0 + ex1) / 2, oy + ey0 - 1.2, pcbnew.Dwgs_User, 1.0)
    for x, y, text, layer, size, angle in board.silk:
        add_text(b, text, ox + x, oy + y, {"F.SilkS": pcbnew.F_SilkS, "B.SilkS": pcbnew.B_SilkS}[layer], size,
                 mirrored=layer.startswith("B."), angle=angle)
    for i, note in enumerate(board.fab_notes):
        add_text(b, note, ox + w / 2, oy + h + 4.0 + 1.6 * i, pcbnew.Cmts_User, 1.0)

    gnd = nets.get("/GND") or nets.get("GND")
    if board.zones and gnd:
        for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
            z = pcbnew.ZONE(b)
            layers = pcbnew.LSET()
            layers.AddLayer(layer)
            z.SetLayerSet(layers)
            z.SetNet(gnd)
            z.SetLocalClearance(pcbnew.FromMM(0.2))
            z.SetMinThickness(pcbnew.FromMM(0.2))
            z.SetPadConnection(pcbnew.ZONE_CONNECTION_THT_THERMAL)
            z.SetIsFilled(False)
            outline = z.Outline()
            outline.NewOutline()
            for px, py in ((0, 0), (w, 0), (w, h), (0, h)):
                outline.Append(pcbnew.FromMM(ox + px), pcbnew.FromMM(oy + py))
            b.Add(z)

    pcbnew.SaveBoard(pcb_path, b)
    # Filling the freshly built in-memory board misses NPTH knock-outs; a reloaded board fills correctly.
    b = pcbnew.LoadBoard(pcb_path)
    if b.Zones():
        pcbnew.ZONE_FILLER(b).Fill(b.Zones())
        pcbnew.SaveBoard(pcb_path, b)
    return pcb_path


# ---------------------------------------------------------------------------
# Project glue
# ---------------------------------------------------------------------------

def write_lib_tables(out_dir: str) -> None:
    open(os.path.join(out_dir, "sym-lib-table"), "w", encoding="utf-8", newline="\n").write(
        '(sym_lib_table\n\t(version 7)\n\t(lib (name "voicekey")(type "KiCad")(uri "${KIPRJMOD}/../lib/voicekey.kicad_sym")'
        '(options "")(descr "Voice key project symbols"))\n)\n')
    open(os.path.join(out_dir, "fp-lib-table"), "w", encoding="utf-8", newline="\n").write(
        '(fp_lib_table\n\t(version 7)\n\t(lib (name "voicekey")(type "KiCad")(uri "${KIPRJMOD}/../lib/voicekey.pretty")'
        '(options "")(descr "Voice key project footprints"))\n)\n')


def write_dru(out_dir: str, name: str) -> None:
    rules = """(version 1)
(rule "USB full-speed pair"
\t(condition "A.NetName == 'USB_DP' || A.NetName == 'USB_DM'")
\t(constraint track_width (min 0.2mm) (opt 0.25mm))
\t(constraint via_count (max 4)))
(rule "No vias in dome pads"
\t(condition "A.Type == 'Via' && B.Type == 'Pad' && B.Parent.Library_Link == 'voicekey:Dome_4mm_Pads'")
\t(constraint clearance (min 0.5mm)))
(rule "Board edge"
\t(constraint edge_clearance (min 0.3mm)))
"""
    open(os.path.join(out_dir, f"{name}.kicad_dru"), "w", encoding="utf-8", newline="\n").write(rules)


def tidy_project_file(out_dir: str, name: str) -> None:
    path = os.path.join(out_dir, f"{name}.kicad_pro")
    data = json.load(open(path, encoding="utf-8"))
    data.setdefault("meta", {})["filename"] = f"{name}.kicad_pro"
    # No PWR_FLAG symbols: JLCEDA imports them as one global net and shorts VBUS/+5V/GND together.
    # Power only enters through passive connector pins, so this ERC check has nothing to satisfy it.
    data.setdefault("erc", {}).setdefault("rule_severities", {})["power_pin_not_driven"] = "ignore"
    json.dump(data, open(path, "w", encoding="utf-8", newline="\n"), indent=2)
    prl = os.path.join(out_dir, f"{name}.kicad_prl")
    if os.path.exists(prl):
        os.remove(prl)


def generate(board: Board, subdir: str) -> None:
    out_dir = os.path.join(ROOT, subdir)
    os.makedirs(out_dir, exist_ok=True)
    write_lib_tables(out_dir)
    sch = write_schematic(board, out_dir)
    write_pcb(board, sch, out_dir)
    write_dru(out_dir, board.name)
    tidy_project_file(out_dir, board.name)
    print(f"generated {subdir}/{board.name}")


def main() -> None:
    write_symbol_library()
    write_footprint_library()
    generate(main_board(), "main")
    generate(key_board(), "key")


if __name__ == "__main__":
    main()
