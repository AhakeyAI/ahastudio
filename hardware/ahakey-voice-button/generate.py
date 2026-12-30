#!/usr/bin/env python3
"""Generates the AhaKey voice-button board: KiCad schematic + PCB, autorouted, plus JLCPCB fab files.

Everything comes from the single netlist below, so the schematic, the board and the BOM cannot drift.
Requires KiCad 9 (pcbnew Python module + kicad-cli), Java 21 and Freerouting 2.1, and KiKit for the
assembly panel.

    python3 generate.py --freerouting /path/to/freerouting-2.1.0.jar
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import re
import shutil
import subprocess
import sys
import uuid
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = 'ahakey'
KICAD_SYMBOLS = Path('/usr/share/kicad/symbols')
KICAD_FOOTPRINTS = Path('/usr/share/kicad/footprints')
REV = 'v0.1'
DATE = '2026-12-14'

# Board: 28 x 7.5 mm, 1.0 mm FR4, stands parallel to the side wall with its component side facing
# the wall. All SMD parts sit on that side (one JLC Economic placement pass); wires and the BOOT
# jumper are bare pads on the back. Both ends (2.1 mm each) stay clear for the spacer blocks.
OX, OY = 100.0, 100.0
BOARD_W, BOARD_H = 28.0, 7.5
CY = OY + BOARD_H / 2


@dataclass
class Part:
    ref: str
    value: str
    symbol: str
    footprint: str
    pins: dict[str, str]
    sch: tuple[float, float]
    pcb: tuple[float, float, float]  # x, y (mm, board coords), rotation (deg)
    side: str = 'F'
    lcsc: str = ''
    mpn: str = ''
    jlc: bool = True  # placed by JLC SMT
    description: str = ''


PARTS: list[Part] = [
    Part('U1', 'CH552E', 'ahakey:CH552E', 'Package_SO:MSOP-10_3x3mm_P0.5mm',
         {'1': '', '2': 'KEY', '3': '', '4': '', '5': '', '6': 'D+', '7': 'D-', '8': 'GND', '9': '+5V', '10': 'V33'},
         (139.7, 81.28), (109.3, CY, 0), lcsc='C967938', mpn='CH552E',
         description='WCH 8-bit USB MCU, MSOP-10'),
    Part('U2', 'USBLC6-2SC6', 'ahakey:USBLC6-2SC6', 'Package_TO_SOT_SMD:SOT-23-6',
         {'1': 'D+', '6': 'D+', '3': 'D-', '4': 'D-', '5': '+5V', '2': 'GND'},
         (83.82, 66.04), (123.5, CY, 0), lcsc='C7519', mpn='USBLC6-2SC6',
         description='USB ESD protection'),
    Part('C1', '100nF', 'Device:C', 'Capacitor_SMD:C_0603_1608Metric', {'1': '+5V', '2': 'GND'},
         (96.52, 111.76), (114.2, CY, 0), lcsc='C14663', mpn='CC0603KRX7R9BB104', description='VCC decoupling'),
    Part('C3', '10uF', 'Device:C', 'Capacitor_SMD:C_0603_1608Metric', {'1': '+5V', '2': 'GND'},
         (106.68, 111.76), (114.2, CY + 2.05, 0), lcsc='C19702', mpn='CL10A106KP8NNNC', description='VCC bulk'),
    Part('C2', '100nF', 'Device:C', 'Capacitor_SMD:C_0603_1608Metric', {'1': 'V33', '2': 'GND'},
         (116.84, 111.76), (114.2, CY - 2.05, 0), lcsc='C14663', mpn='CC0603KRX7R9BB104', description='V33 decoupling'),
    Part('R1', '10k', 'Device:R', 'Resistor_SMD:R_0603_1608Metric', {'1': 'V33', '2': 'BOOT'},
         (190.5, 58.42), (118.6, OY + 0.95, 0), lcsc='C25804', mpn='0603WAF1002T5E', description='BOOT pull-up'),
    Part('JP1', 'BOOT', 'Jumper:SolderJumper_2_Open',
         'Jumper:SolderJumper-2_P1.3mm_Open_RoundedPad1.0x1.5mm', {'1': 'BOOT', '2': 'D+'},
         (203.2, 71.12), (123.5, CY, 0), side='B', jlc=False, description='Short while plugging in = USB bootloader'),
    Part('R2', '1k', 'Device:R', 'Resistor_SMD:R_0603_1608Metric', {'1': 'KEY_SW', '2': 'KEY'},
         (215.9, 104.14), (104.0, CY - 2.05, 0), lcsc='C21190', mpn='0603WAF1001T5E', description='Key series'),
    Part('R3', '10k', 'Device:R', 'Resistor_SMD:R_0603_1608Metric', {'1': '+5V', '2': 'KEY'},
         (190.5, 104.14), (104.0, CY, 0), lcsc='C25804', mpn='0603WAF1002T5E', description='Key pull-up'),
    Part('C4', '10nF', 'Device:C', 'Capacitor_SMD:C_0603_1608Metric', {'1': 'KEY', '2': 'GND'},
         (203.2, 109.22), (104.0, CY + 2.05, 0), lcsc='C57112', mpn='0603B103K500NT', description='Key RC filter'),
    Part('SW1', 'SKRPACE010', 'Switch:SW_Push', 'ahakey:SW_Alps_SKRPACE010', {'1': 'KEY_SW', '2': 'GND'},
         (241.3, 132.08), (118.6, CY, 0), lcsc='C139797', mpn='SKRPACE010',
         description='Tactile switch pressed by the case plunger'),
    Part('J1', 'MAINBOARD', 'Connector_Generic:Conn_01x04', 'ahakey:WirePads_1x04_P1.8mm',
         {'1': '+5V', '2': 'D-', '3': 'D+', '4': 'GND'}, (45.72, 66.04), (116.0, CY, 0), side='B', jlc=False,
         description='Wires to the mainboard USB2 pads (VBUS, D-, D+, GND)'),
    Part('J2', 'MEMBRANE', 'Connector_Generic:Conn_01x02', 'ahakey:WirePads_1x02_P1.8mm',
         {'1': 'KEY_SW', '2': 'GND'}, (254.0, 104.14), (106.0, CY, 0), side='B', jlc=False,
         description='Optional membrane switch instead of SW1'),
]

POWER_NETS = {'GND': 'power:GND', '+5V': 'power:+5V'}


# --------------------------------------------------------------------------------------------
# S-expression helpers
# --------------------------------------------------------------------------------------------

class Q(str):
    """A quoted string token."""


def parse_sexpr(text: str):
    tokens = re.findall(r'\(|\)|"(?:\\.|[^"\\])*"|[^\s()"]+', text)
    stack: list[list] = [[]]
    for tok in tokens:
        if tok == '(':
            stack.append([])
        elif tok == ')':
            item = stack.pop()
            stack[-1].append(item)
        elif tok.startswith('"'):
            stack[-1].append(Q(bytes(tok[1:-1], 'utf-8').decode('unicode_escape') if '\\' in tok else tok[1:-1]))
        else:
            stack[-1].append(tok)
    return stack[0]


def dump_sexpr(node, indent=0) -> str:
    if isinstance(node, Q):
        return '"' + node.replace('\\', '\\\\').replace('"', '\\"') + '"'
    if isinstance(node, str):
        return node
    if isinstance(node, (int, float)):
        return fmt(node)
    simple = all(not isinstance(c, list) for c in node)
    if simple:
        return '(' + ' '.join(dump_sexpr(c) for c in node) + ')'
    pad = '\t' * (indent + 1)
    head = [dump_sexpr(c) for c in node if not isinstance(c, list)]
    body = [pad + dump_sexpr(c, indent + 1) for c in node if isinstance(c, list)]
    return '(' + ' '.join(head) + '\n' + '\n'.join(body) + '\n' + '\t' * indent + ')'


def fmt(v: float) -> str:
    s = f'{v:.4f}'.rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


def uid(*parts: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, 'ahakey/' + '/'.join(parts)))


def find_symbol(lib: str, name: str):
    tree = parse_sexpr((KICAD_SYMBOLS / f'{lib}.kicad_sym').read_text())[0]
    for node in tree:
        if isinstance(node, list) and node[:2] == ['symbol', name]:
            return node
    raise KeyError(f'{lib}:{name}')


def pins_of(symbol) -> dict[str, tuple[float, float, float, str]]:
    found: dict[str, tuple[float, float, float, str]] = {}

    def walk(node):
        if not isinstance(node, list):
            return
        if node and node[0] == 'pin':
            at = next(c for c in node if isinstance(c, list) and c[0] == 'at')
            number = next(c for c in node if isinstance(c, list) and c[0] == 'number')[1]
            found[str(number)] = (float(at[1]), float(at[2]), float(at[3]) if len(at) > 3 else 0.0, node[1])
            return
        for child in node:
            walk(child)

    walk(symbol)
    return found


# --------------------------------------------------------------------------------------------
# Custom library: CH552E, USBLC6-2SC6 symbols; SKRPACE010 and wire-pad footprints
# --------------------------------------------------------------------------------------------

def pin_sexpr(kind, x, y, angle, name, number, length=2.54):
    return (f'(pin {kind} line (at {fmt(x)} {fmt(y)} {fmt(angle)}) (length {fmt(length)}) '
            f'(name "{name}" (effects (font (size 1.27 1.27)))) (number "{number}" (effects (font (size 1.27 1.27)))))')


def prop(name, value, x, y, hide=False, justify=''):
    eff = '(font (size 1.27 1.27))' + (f' (justify {justify})' if justify else '') + (' (hide yes)' if hide else '')
    return f'(property "{name}" "{value}" (at {fmt(x)} {fmt(y)} 0) (effects {eff}))'


def custom_symbols() -> str:
    ch552 = [
        '(symbol "CH552E" (pin_names (offset 1.016)) (exclude_from_sim no) (in_bom yes) (on_board yes)',
        prop('Reference', 'U', -12.7, 8.89, justify='left'),
        prop('Value', 'CH552E', -12.7, -8.89, justify='left'),
        prop('Footprint', 'Package_SO:MSOP-10_3x3mm_P0.5mm', 0, -11.43, hide=True),
        prop('Datasheet', 'https://www.wch.cn/downloads/CH552DS1_PDF.html', 0, -13.97, hide=True),
        prop('Description', 'WCH CH552E 8-bit USB 2.0 full-speed MCU, 16 KB flash, MSOP-10', 0, -16.51, hide=True),
        '(symbol "CH552E_0_1" (rectangle (start -12.7 7.62) (end 12.7 -7.62) (stroke (width 0.254) (type default)) (fill (type background))))',
        '(symbol "CH552E_1_1"',
        pin_sexpr('bidirectional', -15.24, 5.08, 0, 'P1.4/SCS', '1'),
        pin_sexpr('bidirectional', -15.24, 2.54, 0, 'P1.5/WAKE', '2'),
        pin_sexpr('bidirectional', -15.24, 0, 0, 'P1.6/MISO', '3'),
        pin_sexpr('bidirectional', -15.24, -2.54, 0, 'P1.7/SCK', '4'),
        pin_sexpr('input', -15.24, -5.08, 0, 'RST', '5'),
        pin_sexpr('power_in', 15.24, 5.08, 180, 'VCC', '9'),
        pin_sexpr('power_out', 15.24, 2.54, 180, 'V33', '10'),
        pin_sexpr('bidirectional', 15.24, 0, 180, 'P3.6/UDP', '6'),
        pin_sexpr('bidirectional', 15.24, -2.54, 180, 'P3.7/UDM', '7'),
        pin_sexpr('power_in', 15.24, -5.08, 180, 'GND', '8'),
        ')', '(embedded_fonts no))',
    ]
    usblc = [
        '(symbol "USBLC6-2SC6" (pin_names (offset 1.016)) (exclude_from_sim no) (in_bom yes) (on_board yes)',
        prop('Reference', 'U', -7.62, 6.35, justify='left'),
        prop('Value', 'USBLC6-2SC6', 1.27, -6.35, justify='left'),
        prop('Footprint', 'Package_TO_SOT_SMD:SOT-23-6', 0, -10.16, hide=True),
        prop('Datasheet', 'https://www.st.com/resource/en/datasheet/usblc6-2.pdf', 0, -12.7, hide=True),
        prop('Description', 'ST USBLC6-2SC6 two-line USB ESD protection, SOT-23-6', 0, -15.24, hide=True),
        '(symbol "USBLC6-2SC6_0_1" (rectangle (start -7.62 5.08) (end 7.62 -5.08) (stroke (width 0.254) (type default)) (fill (type background))))',
        '(symbol "USBLC6-2SC6_1_1"',
        pin_sexpr('passive', -10.16, 2.54, 0, 'I/O1', '1'),
        pin_sexpr('passive', -10.16, -2.54, 0, 'I/O2', '3'),
        pin_sexpr('passive', 10.16, 2.54, 180, 'I/O1', '6'),
        pin_sexpr('passive', 10.16, -2.54, 180, 'I/O2', '4'),
        pin_sexpr('passive', 0, 7.62, 270, 'VBUS', '5'),
        pin_sexpr('passive', 0, -7.62, 90, 'GND', '2'),
        ')', '(embedded_fonts no))',
    ]
    body = '\n'.join(ch552) + '\n' + '\n'.join(usblc)
    return f'(kicad_symbol_lib (version 20241209) (generator "ahakey_generate") (generator_version "9.0")\n{body}\n)\n'


def fp_header(name, descr, attr='smd'):
    return [
        f'(footprint "{name}" (version 20241229) (generator "ahakey_generate") (generator_version "9.0") (layer "F.Cu")',
        f'(descr "{descr}")',
        f'(attr {attr})',
    ]


def fp_prop(name, value, x, y, layer, hide=False):
    return (f'(property "{name}" "{value}" (at {fmt(x)} {fmt(y)} 0) (layer "{layer}")'
            f'{" (hide yes)" if hide else ""} (effects (font (size 0.8 0.8) (thickness 0.12))))')


def skrp_footprint() -> str:
    # LCSC C139797 land pattern KEY-SMD_4P-L4.2-W3.2-P2.20-LS4.6: pads 1.05 x 0.7 at x = +-1.775,
    # y = +-1.1. Pads 1 and 2 are diagonal so they always land on different internal terminals.
    lines = fp_header('SW_Alps_SKRPACE010',
                      'Alps SKRPACE010 4.2x3.2x2.5mm SMD tactile switch (LCSC C139797); pads 1/2 diagonal')
    lines += [
        fp_prop('Reference', 'REF**', 0, -2.4, 'F.SilkS'),
        fp_prop('Value', 'SKRPACE010', 0, 2.4, 'F.Fab'),
        '(fp_rect (start -2.1 -1.6) (end 2.1 1.6) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Fab"))',
        '(fp_circle (center 0 0) (end 0.75 0) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Fab"))',
        '(fp_line (start -1.0 -1.72) (end 1.0 -1.72) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))',
        '(fp_line (start -1.0 1.72) (end 1.0 1.72) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))',
        '(fp_rect (start -2.65 -1.85) (end 2.65 1.85) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))',
    ]
    for number, x, y in (('1', -1.775, -1.1), ('', 1.775, -1.1), ('', -1.775, 1.1), ('2', 1.775, 1.1)):
        lines.append(f'(pad "{number}" smd roundrect (at {fmt(x)} {fmt(y)}) (size 1.05 0.7) '
                     '(layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))')
    # Same 4.2 x 3.2 x 2.5 mm body as the C&K PTS810, used for the 3D view only.
    lines.append('(model "${KICAD9_3DMODEL_DIR}/Button_Switch_SMD.3dshapes/SW_SPST_PTS810.step" '
                 '(offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))')
    lines.append('(embedded_fonts no))')
    return '\n'.join(lines) + '\n'


def wire_pads_footprint(count: int, pitch: float = 1.8) -> str:
    name = f'WirePads_1x{count:02d}_P{pitch}mm'
    lines = fp_header(name, f'{count} hand-solder wire pads, {pitch} mm pitch, 1.2 x 2.0 mm')
    start = -(count - 1) * pitch / 2
    lines += [
        fp_prop('Reference', 'REF**', 0, -1.8, 'F.SilkS', hide=True),
        fp_prop('Value', name, 0, 1.8, 'F.Fab', hide=True),
        f'(fp_rect (start {fmt(start - 0.9)} -1.25) (end {fmt(-start + 0.9)} 1.25) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))',
    ]
    for i in range(count):
        lines.append(f'(pad "{i + 1}" smd roundrect (at {fmt(start + i * pitch)} 0) (size 1.2 2.0) '
                     '(layers "F.Cu" "F.Mask") (roundrect_rratio 0.2))')
    lines.append('(embedded_fonts no))')
    return '\n'.join(lines) + '\n'


def write_libraries():
    (HERE / 'lib').mkdir(exist_ok=True)
    (HERE / 'lib' / f'{NAME}.kicad_sym').write_text(custom_symbols())
    pretty = HERE / 'lib' / f'{NAME}.pretty'
    pretty.mkdir(exist_ok=True)
    (pretty / 'SW_Alps_SKRPACE010.kicad_mod').write_text(skrp_footprint())
    (pretty / 'WirePads_1x04_P1.8mm.kicad_mod').write_text(wire_pads_footprint(4))
    (pretty / 'WirePads_1x02_P1.8mm.kicad_mod').write_text(wire_pads_footprint(2))
    (HERE / 'sym-lib-table').write_text(
        '(sym_lib_table\n\t(version 7)\n'
        f'\t(lib (name "{NAME}") (type "KiCad") (uri "${{KIPRJMOD}}/lib/{NAME}.kicad_sym") (options "") (descr "AhaKey parts"))\n)\n')
    (HERE / 'fp-lib-table').write_text(
        '(fp_lib_table\n\t(version 7)\n'
        f'\t(lib (name "{NAME}") (type "KiCad") (uri "${{KIPRJMOD}}/lib/{NAME}.pretty") (options "") (descr "AhaKey footprints"))\n)\n')


# --------------------------------------------------------------------------------------------
# Schematic
# --------------------------------------------------------------------------------------------

def lib_symbol(lib_id: str):
    lib, name = lib_id.split(':')
    if lib == NAME:
        tree = parse_sexpr(custom_symbols())[0]
        sym = next(n for n in tree if isinstance(n, list) and n[:2] == ['symbol', name])
    else:
        sym = find_symbol(lib, name)
    sym = list(sym)
    sym[1] = Q(lib_id)
    return sym


def outward(angle: float) -> tuple[int, int]:
    a = round(angle) % 360
    return {0: (-1, 0), 90: (0, 1), 180: (1, 0), 270: (0, -1)}[a]


def write_schematic(root: str) -> None:
    used_ids = sorted({p.symbol for p in PARTS} | set(POWER_NETS.values()) | {'power:PWR_FLAG'})
    symbols_by_id = {i: lib_symbol(i) for i in used_ids}
    out: list[str] = []
    wires: list[str] = []
    pwr_index = [0]

    def text_effects(hide=False):
        return '(effects (font (size 1.27 1.27))' + (' (hide yes)' if hide else '') + ')'

    # (reference offset, value offset, justify) relative to the symbol origin, per symbol.
    field_layout = {
        'Device:R': ((2.54, -1.27), (2.54, 1.27), 'left'),
        'Device:C': ((2.54, -1.27), (2.54, 1.27), 'left'),
        'Connector_Generic:Conn_01x04': ((0, -5.08), (0, 8.89), ''),
        'Connector_Generic:Conn_01x02': ((0, -2.54), (0, 6.35), ''),
        'Switch:SW_Push': ((0, -5.08), (0, 2.54), ''),
        'Jumper:SolderJumper_2_Open': ((0, -2.54), (0, 2.54), ''),
        'ahakey:CH552E': ((-12.7, -8.89), (-12.7, 8.89), 'left'),
        'ahakey:USBLC6-2SC6': ((-7.62, -6.35), (1.27, 6.35), 'left'),
    }

    def field_effects(hide=False, justify=''):
        return ('(effects (font (size 1.27 1.27))' + (f' (justify {justify})' if justify else '')
                + (' (hide yes)' if hide else '') + ')')

    def instance(lib_id, ref, value, x, y, rot, footprint='', extra=(), in_bom=True, dnp=False, key=None,
                 value_at=None):
        pins = pins_of(symbols_by_id[lib_id])
        key = key or ref
        (rdx, rdy), (vdx, vdy), justify = field_layout.get(lib_id, ((2.54, -5.08), (2.54, 6.35), ''))
        vx, vy = value_at or (x + vdx, y + vdy)
        fields = [
            f'(property "Reference" "{ref}" (at {fmt(x + rdx)} {fmt(y + rdy)} 0) {field_effects(ref.startswith("#"), justify)})',
            f'(property "Value" "{value}" (at {fmt(vx)} {fmt(vy)} 0) {field_effects(False, justify)})',
            f'(property "Footprint" "{footprint}" (at {fmt(x)} {fmt(y)} 0) {text_effects(True)})',
            f'(property "Datasheet" "" (at {fmt(x)} {fmt(y)} 0) {text_effects(True)})',
        ]
        for name, val in extra:
            fields.append(f'(property "{name}" "{val}" (at {fmt(x)} {fmt(y)} 0) {text_effects(True)})')
        pin_refs = ' '.join(f'(pin "{n}" (uuid "{uid("pin", key, n)}"))' for n in pins)
        out.append(
            f'(symbol (lib_id "{lib_id}") (at {fmt(x)} {fmt(y)} {fmt(rot)}) (unit 1) (exclude_from_sim no) '
            f'(in_bom {"yes" if in_bom else "no"}) (on_board {"no" if lib_id.startswith("power:") else "yes"}) '
            f'(dnp {"yes" if dnp else "no"}) (uuid "{uid("sym", key)}") {" ".join(fields)} {pin_refs} '
            f'(instances (project "{NAME}" (path "/{root}" (reference "{ref}") (unit 1)))))')

    def power(net, x, y, d, key):
        pwr_index[0] += 1
        lib_id = POWER_NETS[net]
        if net == 'GND':
            rot = {(0, 1): 0, (1, 0): 90, (0, -1): 180, (-1, 0): 270}[d]
        else:
            rot = {(0, -1): 0, (-1, 0): 90, (0, 1): 180, (1, 0): 270}[d]
        instance(lib_id, f'#PWR{pwr_index[0]:02d}', net, x, y, rot, key=key,
                 value_at=(x + 3.3 * d[0], y + 3.3 * d[1] + (0.8 if d[1] == 0 else 0)))

    def wire(x1, y1, x2, y2, key):
        wires.append(f'(wire (pts (xy {fmt(x1)} {fmt(y1)}) (xy {fmt(x2)} {fmt(y2)})) '
                     f'(stroke (width 0) (type default)) (uuid "{uid("wire", key)}"))')

    def label(net, x, y, d, key):
        angle = {(1, 0): 0, (-1, 0): 180, (0, -1): 90, (0, 1): 270}[d]
        justify = 'left' if angle in (0, 90) else 'right'
        wires.append(f'(label "{net}" (at {fmt(x)} {fmt(y)} {angle}) (effects (font (size 1.27 1.27)) '
                     f'(justify {justify} bottom)) (uuid "{uid("label", key)}"))')

    for part in PARTS:
        x, y = part.sch
        extra = [('LCSC', part.lcsc), ('MPN', part.mpn), ('Description', part.description)]
        instance(part.symbol, part.ref, part.value, x, y, 0, footprint=part.footprint, extra=extra,
                 in_bom=part.jlc or part.ref in ('J1', 'J2'))
        for number, (px, py, angle, _kind) in pins_of(symbols_by_id[part.symbol]).items():
            net = part.pins.get(number, '')
            cx, cy = x + px, y - py
            key = f'{part.ref}.{number}'
            if not net:
                wires.append(f'(no_connect (at {fmt(cx)} {fmt(cy)}) (uuid "{uid("nc", key)}"))')
                continue
            dx, dy = outward(angle)
            ex, ey = cx + 2.54 * dx, cy + 2.54 * dy
            wire(cx, cy, ex, ey, key)
            if net in POWER_NETS:
                power(net, ex, ey, (dx, dy), key)
            else:
                label(net, ex, ey, (dx, dy), key)

    for i, (net, x) in enumerate((('+5V', 38.1), ('GND', 55.88))):
        fy = 132.08
        instance('power:PWR_FLAG', f'#FLG{i + 1:02d}', 'PWR_FLAG', x, fy, 0, key=f'flag{i}', value_at=(x, fy - 4.5))
        wire(x, fy, x, fy + 2.54, f'flag{i}')
        power(net, x, fy + 2.54, (0, 1), f'flag{i}')

    notes = [
        (25.4, 25.4, 'AhaKey 硬件语音键 v0.1 — USB 2.0 全速 HID（CH552E），免驱'),
        (25.4, 30.48, 'J1 → 主板原 USB-A 口的 USB2 焊盘：1 VBUS / 2 D- / 3 D+ / 4 GND（背面焊盘，手焊 28AWG）'),
        (25.4, 35.56, 'BOOT：短接 JP1 后再上电，P3.6(D+) 经 R1 10k 上拉到 V33，CH552 进入 USB 下载模式；新芯片首次上电默认进入下载模式'),
        (25.4, 40.64, 'SW1（嘉立创贴）与 J2（外接薄膜开关，背面焊盘）并联，二选一使用；按键脚 P1.5 支持低电平唤醒'),
        (25.4, 45.72, '贴片元件全部在正面（朝外壳）；板两端各 2.1 mm 为垫块区，不走线、不放元件'),
    ]
    for i, (x, y, text) in enumerate(notes):
        wires.append(f'(text "{text}" (exclude_from_sim no) (at {fmt(x)} {fmt(y)} 0) '
                     f'(effects (font (size 1.524 1.524)) (justify left bottom)) (uuid "{uid("note", str(i))}"))')

    lib_block = '\n'.join(dump_sexpr(s, 1) for s in symbols_by_id.values())
    doc = (
        f'(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "{root}") (paper "A4")\n'
        f'(title_block (title "AhaKey Voice Button") (date "{DATE}") (rev "{REV}") (company "AhaStation") '
        '(comment 1 "Internal USB HID voice button for the Gole2 Pro 5.5in mini PC") '
        '(comment 2 "Generated by hardware/ahakey-voice-button/generate.py"))\n'
        f'(lib_symbols\n{lib_block}\n)\n' + '\n'.join(wires) + '\n' + '\n'.join(out) + '\n'
        '(sheet_instances (path "/" (page "1")))\n(embedded_fonts no)\n)\n'
    )
    (HERE / f'{NAME}.kicad_sch').write_text(doc)


def write_project():
    template = json.loads(Path('/usr/share/kicad/template/kicad.kicad_pro').read_text())
    template.setdefault('meta', {})['filename'] = f'{NAME}.kicad_pro'
    (HERE / f'{NAME}.kicad_pro').write_text(json.dumps(template, indent=2) + '\n')


# --------------------------------------------------------------------------------------------
# PCB
# --------------------------------------------------------------------------------------------

def remove_dangling_tracks(board) -> None:
    """Drops duplicate segments and the stubs Freerouting sometimes leaves touching nothing."""
    seen = set()
    for t in [t for t in board.GetTracks() if t.GetClass() == 'PCB_TRACK']:
        ends = sorted(((t.GetStart().x, t.GetStart().y), (t.GetEnd().x, t.GetEnd().y)))
        key = (t.GetLayer(), t.GetNetCode(), tuple(ends))
        if key in seen:
            board.Remove(t)
        seen.add(key)
    while True:
        tracks = [t for t in board.GetTracks() if t.GetClass() == 'PCB_TRACK']
        vias = [t for t in board.GetTracks() if t.GetClass() == 'PCB_VIA']
        pads = [p for fp in board.GetFootprints() for p in fp.Pads()]

        def attached(track, point):
            layer = track.GetLayer()
            for other in tracks:
                if other is not track and other.GetLayer() == layer and point in (other.GetStart(), other.GetEnd()):
                    return True
            if any(v.GetPosition() == point for v in vias):
                return True
            return any(p.GetNetCode() == track.GetNetCode() and p.IsOnLayer(layer) and p.HitTest(point) for p in pads)

        dangling = [t for t in tracks if not (attached(t, t.GetStart()) and attached(t, t.GetEnd()))]
        if not dangling:
            return
        for t in dangling:
            board.Remove(t)


def build_board(root: str, freerouting: Path | None):
    import pcbnew
    mm = pcbnew.FromMM
    vec = lambda x, y: pcbnew.VECTOR2I(mm(x), mm(y))  # noqa: E731

    board = pcbnew.CreateEmptyBoard()
    ds = board.GetDesignSettings()
    ds.SetBoardThickness(mm(1.0))
    ds.m_MinClearance = mm(0.15)
    ds.m_CopperEdgeClearance = mm(0.3)
    ds.m_TrackMinWidth = mm(0.15)
    ds.m_ViasMinSize = mm(0.5)
    ds.m_MinThroughDrill = mm(0.3)
    ds.m_HoleClearance = mm(0.25)
    netclass = ds.m_NetSettings.GetDefaultNetclass()
    netclass.SetTrackWidth(mm(0.2))
    netclass.SetClearance(mm(0.15))
    netclass.SetViaDiameter(mm(0.5))
    netclass.SetViaDrill(mm(0.3))

    nets: dict[str, object] = {}
    for part in PARTS:
        for net in part.pins.values():
            if net and net not in nets:
                info = pcbnew.NETINFO_ITEM(board, net)
                board.Add(info)
                nets[net] = info

    libs = {'ahakey': HERE / 'lib' / f'{NAME}.pretty'}
    for part in PARTS:
        lib, name = part.footprint.split(':')
        path = libs.get(lib, KICAD_FOOTPRINTS / f'{lib}.pretty')
        fp = pcbnew.FootprintLoad(str(path), name)
        fp.SetFPID(pcbnew.LIB_ID(lib, name))
        fp.SetReference(part.ref)
        fp.SetValue(part.value)
        fp.SetPath(pcbnew.KIID_PATH(f'/{uid("sym", part.ref)}'))
        x, y, rot = part.pcb
        fp.SetPosition(vec(x, y))
        fp.SetOrientationDegrees(rot)
        board.Add(fp)
        if part.side == 'B':
            # Flipping after rotating keeps pad 1 on the left as seen from the back, where the
            # silkscreen labels are read while soldering wires.
            fp.Flip(fp.GetPosition(), pcbnew.FLIP_DIRECTION_LEFT_RIGHT)
        for key, val in (('LCSC', part.lcsc), ('MPN', part.mpn)):
            if not val:
                continue
            f = pcbnew.PCB_FIELD(fp, fp.GetNextFieldId(), key)
            f.SetText(val)
            f.SetVisible(False)
            f.SetLayer(pcbnew.F_Fab if part.side == 'F' else pcbnew.B_Fab)
            fp.AddField(f)
        fp.Reference().SetVisible(False)
        if not part.jlc:
            fp.SetAttributes(fp.GetAttributes() | pcbnew.FP_EXCLUDE_FROM_BOM | pcbnew.FP_EXCLUDE_FROM_POS_FILES)
        for pad in fp.Pads():
            net = part.pins.get(pad.GetNumber(), '')
            if net:
                pad.SetNet(nets[net])

    def edge_line(x1, y1, x2, y2):
        seg = pcbnew.PCB_SHAPE(board)
        seg.SetShape(pcbnew.SHAPE_T_SEGMENT)
        seg.SetStart(vec(x1, y1))
        seg.SetEnd(vec(x2, y2))
        seg.SetLayer(pcbnew.Edge_Cuts)
        seg.SetWidth(mm(0.1))
        board.Add(seg)

    def edge_arc(cx, cy, sx, sy, angle):
        arc = pcbnew.PCB_SHAPE(board)
        arc.SetShape(pcbnew.SHAPE_T_ARC)
        arc.SetCenter(vec(cx, cy))
        arc.SetStart(vec(sx, sy))
        arc.SetArcAngleAndEnd(pcbnew.EDA_ANGLE(angle, pcbnew.DEGREES_T))
        arc.SetLayer(pcbnew.Edge_Cuts)
        arc.SetWidth(mm(0.1))
        board.Add(arc)

    r = 0.8
    x0, y0, x1, y1 = OX, OY, OX + BOARD_W, OY + BOARD_H
    edge_line(x0 + r, y0, x1 - r, y0)
    edge_line(x1, y0 + r, x1, y1 - r)
    edge_line(x1 - r, y1, x0 + r, y1)
    edge_line(x0, y1 - r, x0, y0 + r)
    edge_arc(x1 - r, y0 + r, x1 - r, y0, 90)
    edge_arc(x1 - r, y1 - r, x1, y1 - r, 90)
    edge_arc(x0 + r, y1 - r, x0 + r, y1, 90)
    edge_arc(x0 + r, y0 + r, x0, y0 + r, 90)

    def text(s, x, y, layer, size=0.8, mirror=False, rot=0):
        t = pcbnew.PCB_TEXT(board)
        t.SetText(s)
        t.SetPosition(vec(x, y))
        t.SetLayer(layer)
        t.SetTextSize(vec(size, size))
        t.SetTextThickness(mm(0.15))
        t.SetMirrored(mirror)
        t.SetTextAngleDegrees(rot)
        board.Add(t)

    def silk_rect(xa, ya, xb, yb, layer):
        rect = pcbnew.PCB_SHAPE(board)
        rect.SetShape(pcbnew.SHAPE_T_RECT)
        rect.SetStart(vec(xa, ya))
        rect.SetEnd(vec(xb, yb))
        rect.SetLayer(layer)
        rect.SetWidth(mm(0.1))
        board.Add(rect)

    # Front: spacer zones and the jumper label. Back: board name and wire-pad labels.
    silk_rect(OX + 0.4, OY + 0.6, OX + 2.1, OY + BOARD_H - 0.6, pcbnew.F_SilkS)
    silk_rect(OX + BOARD_W - 2.1, OY + 0.6, OX + BOARD_W - 0.4, OY + BOARD_H - 0.6, pcbnew.F_SilkS)
    text('BOOT', 123.5, OY + 6.35, pcbnew.B_SilkS, mirror=True)
    text(f'AhaKey {REV}', 122.4, OY + 1.05, pcbnew.B_SilkS, mirror=True)
    text('5V D- D+ G', 116.0, OY + 6.35, pcbnew.B_SilkS, mirror=True)
    text('SW G', 106.0, OY + 6.35, pcbnew.B_SilkS, mirror=True)
    text('WALL SIDE: parts face the case', 112.0, OY + 6.85, pcbnew.F_Fab, size=0.5)

    # Freerouting ignores the board-edge clearance, so keep tracks and vias out of a 0.45 mm rim,
    # and out of the spacer zones at both ends so the spacer blocks sit on flat solder mask.
    rim, spacer = 0.45, 2.1
    for xa, ya, xb, yb in ((x0, y0, x1, y0 + rim), (x0, y1 - rim, x1, y1),
                           (x0, y0, x0 + spacer, y1), (x1 - spacer, y0, x1, y1)):
        keepout = pcbnew.ZONE(board)
        keepout.SetIsRuleArea(True)
        keepout.SetLayerSet(pcbnew.LSET.AllCuMask(2))
        keepout.SetDoNotAllowTracks(True)
        keepout.SetDoNotAllowVias(True)
        keepout.SetDoNotAllowPads(False)
        keepout.SetDoNotAllowCopperPour(False)
        keepout.SetDoNotAllowFootprints(False)
        outline = keepout.Outline()
        outline.NewOutline()
        for px, py in ((xa, ya), (xb, ya), (xb, yb), (xa, yb)):
            outline.Append(mm(px), mm(py))
        board.Add(keepout)

    pcb_path = HERE / f'{NAME}.kicad_pcb'
    board.GetDesignSettings().SetAuxOrigin(vec(x0, y1))
    board.Save(str(pcb_path))

    # pcbnew 9 crashes importing routes into, or filling zones on, a board that was never loaded
    # from disk, so every later step works on a freshly loaded copy.
    if freerouting:
        dsn = HERE / 'build' / f'{NAME}.dsn'
        ses = HERE / 'build' / f'{NAME}.ses'
        routed = HERE / 'build' / f'{NAME}-routed.kicad_pcb'
        loaded = pcbnew.LoadBoard(str(pcb_path))
        if not pcbnew.ExportSpecctraDSN(loaded, str(dsn)):
            raise RuntimeError('DSN export failed')
        # Freerouting rounds to 10 um, which can land a hair under the 0.15 mm rule; give it 0.17 mm.
        dsn.write_text(re.sub(r'\(clearance 150\)', '(clearance 170)', dsn.read_text()))
        # Freerouting is not deterministic; keep the first complete route.
        for attempt in range(1, 13):
            ses.unlink(missing_ok=True)
            cmd = ['java', '-jar', str(freerouting), '-de', str(dsn), '-do', str(ses), '-mp', '60',
                   '-mt', '1', '--gui.enabled=false']
            subprocess.run(cmd, check=True, timeout=600, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
            candidate = pcbnew.LoadBoard(str(pcb_path))
            if not pcbnew.ImportSpecctraSES(candidate, str(ses)):
                raise RuntimeError('SES import failed')
            remove_dangling_tracks(candidate)
            candidate.Save(str(routed))
            check = pcbnew.LoadBoard(str(routed))
            check.BuildConnectivity()
            missing = check.GetConnectivity().GetUnconnectedCount(True)
            report = HERE / 'build' / 'drc-route.json'
            subprocess.run(['kicad-cli', 'pcb', 'drc', '--severity-all', '--format', 'json', '-o', str(report),
                            str(routed)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            # Library-table notices only mean the scratch copy lives outside the project folder.
            violations = sum(1 for v in json.loads(report.read_text()).get('violations', [])
                             if not v['type'].startswith('lib_'))
            print(f'routing attempt {attempt}: {missing} unconnected, {violations} DRC findings')
            if missing == 0 and violations == 0:
                shutil.copy(routed, pcb_path)
                break
        else:
            raise SystemExit('Freerouting found no clean route in 12 attempts')

    loaded = pcbnew.LoadBoard(str(pcb_path))
    gnd = loaded.FindNet('GND')
    for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
        zone = pcbnew.ZONE(loaded)
        zone.SetLayer(layer)
        zone.SetNetCode(gnd.GetNetCode())
        zone.SetLocalClearance(mm(0.2))
        zone.SetMinThickness(mm(0.2))
        zone.SetThermalReliefGap(mm(0.25))
        zone.SetThermalReliefSpokeWidth(mm(0.3))
        zone.SetPadConnection(pcbnew.ZONE_CONNECTION_THERMAL)
        outline = zone.Outline()
        outline.NewOutline()
        for px, py in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
            outline.Append(mm(px), mm(py))
        loaded.Add(zone)
    loaded.Save(str(pcb_path))
    loaded = pcbnew.LoadBoard(str(pcb_path))
    pcbnew.ZONE_FILLER(loaded).Fill(loaded.Zones())
    loaded.Save(str(pcb_path))
    return pcb_path


# --------------------------------------------------------------------------------------------
# Checks and fabrication outputs
# --------------------------------------------------------------------------------------------

def run(cmd, **kw):
    print('$', ' '.join(str(c) for c in cmd))
    return subprocess.run([str(c) for c in cmd], check=True, **kw)


def check_netlist(sch: Path, pcb: Path):
    """The schematic netlist (as KiCad reads it back) must match the board's pad nets."""
    import pcbnew
    net_file = HERE / 'build' / f'{NAME}.net.xml'
    run(['kicad-cli', 'sch', 'export', 'netlist', '--format', 'kicadxml', '-o', net_file, sch])
    xml = net_file.read_text()
    sch_pairs = set()
    for name, body in re.findall(r'<net code="\d+" name="([^"]*)"[^>]*>(.*?)</net>', xml, re.S):
        clean = name.lstrip('/')
        for ref, pin in re.findall(r'<node ref="([^"]+)" pin="([^"]+)"', body):
            if not ref.startswith('#') and not clean.startswith('unconnected-'):
                sch_pairs.add((ref, pin, clean))
    board = pcbnew.LoadBoard(str(pcb))
    pcb_pairs = {(fp.GetReference(), pad.GetNumber(), pad.GetNetname())
                 for fp in board.GetFootprints() for pad in fp.Pads() if pad.GetNumber() and pad.GetNetname()}
    if sch_pairs != pcb_pairs:
        raise SystemExit(f'schematic/board mismatch:\n only in schematic {sorted(sch_pairs - pcb_pairs)}\n'
                         f' only on board {sorted(pcb_pairs - sch_pairs)}')
    print(f'netlist check: {len(pcb_pairs)} pad connections match')


def jlc_bom(path: Path, refs_by_part: dict[str, list[str]] | None = None):
    groups: dict[tuple, list[str]] = {}
    for part in PARTS:
        if not part.jlc:
            continue
        refs = refs_by_part[part.ref] if refs_by_part else [part.ref]
        key = (part.value, part.footprint.split(':')[1], part.lcsc)
        groups.setdefault(key, []).extend(refs)
    with path.open('w', newline='', encoding='utf-8') as f:
        w = csv.writer(f)
        w.writerow(['Comment', 'Designator', 'Footprint', 'LCSC Part #'])
        for (value, footprint, lcsc), refs in sorted(groups.items(), key=lambda kv: kv[1][0]):
            w.writerow([value, ','.join(sorted(refs, key=natural)), footprint, lcsc])


def natural(s: str):
    return [int(t) if t.isdigit() else t for t in re.split(r'(\d+)', s)]


def jlc_cpl(pcb: Path, out: Path):
    raw = HERE / 'build' / (pcb.stem + '-pos.csv')
    run(['kicad-cli', 'pcb', 'export', 'pos', '--format', 'csv', '--units', 'mm', '--side', 'both',
         '--use-drill-file-origin', '--exclude-dnp', '-o', raw, pcb])
    with raw.open() as f, out.open('w', newline='', encoding='utf-8') as g:
        w = csv.writer(g)
        w.writerow(['Designator', 'Mid X', 'Mid Y', 'Layer', 'Rotation'])
        for row in csv.DictReader(f):
            w.writerow([row['Ref'], f"{float(row['PosX']):.3f}mm", f"{float(row['PosY']):.3f}mm",
                        'Top' if row['Side'] == 'top' else 'Bottom', f"{float(row['Rot']):.1f}"])


def gerbers(pcb: Path, out_zip: Path):
    gdir = HERE / 'build' / (pcb.stem + '-gerber')
    shutil.rmtree(gdir, ignore_errors=True)
    gdir.mkdir(parents=True)
    run(['kicad-cli', 'pcb', 'export', 'gerbers', '--layers',
         'F.Cu,B.Cu,F.Paste,B.Paste,F.Silkscreen,B.Silkscreen,F.Mask,B.Mask,Edge.Cuts',
         '--use-drill-file-origin', '--subtract-soldermask', '-o', gdir, pcb])
    run(['kicad-cli', 'pcb', 'export', 'drill', '--format', 'excellon', '--drill-origin', 'plot',
         '--excellon-units', 'mm', '--excellon-separate-th', '--generate-map', '--map-format', 'gerberx2',
         '-o', str(gdir) + '/', pcb])
    with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED) as z:
        for p in sorted(gdir.iterdir()):
            z.write(p, p.name)


def panelize(pcb: Path) -> Path:
    panel = HERE / 'build' / f'{NAME}-panel.kicad_pcb'
    run(['kikit', 'panelize',
         '--layout', 'grid; rows: 3; cols: 2; hspace: 2mm; vspace: 2mm; renameref: {orig}_{n}',
         '--tabs', 'fixed; width: 3mm; hcount: 1; vcount: 0',
         '--cuts', 'mousebites; drill: 0.5mm; spacing: 0.8mm; offset: 0.2mm; prolong: 0.5mm',
         '--framing', 'railslr; width: 5mm; space: 2mm',
         '--tooling', 'none', '--fiducials', 'none',
         # JLCJLCJLCJLC marks where JLC prints its order number; keep it and the name on the rails.
         '--text', 'simple; text: JLCJLCJLCJLC; anchor: ml; hoffset: 2.5mm; orientation: 90deg; width: 1mm; height: 1mm; layer: F.SilkS',
         '--text2', f'simple; text: AhaKey {REV}; anchor: mr; hoffset: -2.5mm; orientation: 90deg; width: 1mm; height: 1mm; layer: F.SilkS',
         '--post', 'millradius: 1mm; refillzones: true; origin: bl',
         pcb, panel])
    return panel


def panel_refs(panel: Path) -> dict[str, list[str]]:
    import pcbnew
    board = pcbnew.LoadBoard(str(panel))
    refs: dict[str, list[str]] = {}
    for fp in board.GetFootprints():
        ref = fp.GetReference()
        base = ref.rsplit('_', 1)[0]
        refs.setdefault(base, []).append(ref)
    return refs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--freerouting', type=Path, help='Freerouting 2.1 jar; omit to keep the board unrouted')
    args = ap.parse_args()

    root = uid('root')
    (HERE / 'build').mkdir(exist_ok=True)
    write_libraries()
    write_project()
    write_schematic(root)
    pcb = build_board(root, args.freerouting)
    sch = HERE / f'{NAME}.kicad_sch'

    fab = HERE / 'fab'
    shutil.rmtree(fab, ignore_errors=True)
    fab.mkdir()
    run(['kicad-cli', 'sch', 'erc', '--severity-error', '--exit-code-violations', '-o', HERE / 'build' / 'erc.rpt', sch])
    run(['kicad-cli', 'pcb', 'drc', '--severity-error', '--schematic-parity', '--exit-code-violations',
         '-o', HERE / 'build' / 'drc.rpt', pcb])
    check_netlist(sch, pcb)

    run(['kicad-cli', 'sch', 'export', 'pdf', '-o', fab / f'{NAME}-schematic.pdf', sch])
    gerbers(pcb, fab / f'{NAME}-single-gerber.zip')
    jlc_bom(fab / f'{NAME}-single-bom-jlc.csv')
    jlc_cpl(pcb, fab / f'{NAME}-single-cpl-jlc.csv')

    panel = panelize(pcb)
    run(['kicad-cli', 'pcb', 'drc', '--severity-error', '--exit-code-violations', '-o', HERE / 'build' / 'drc-panel.rpt', panel])
    gerbers(panel, fab / f'{NAME}-panel-gerber.zip')
    jlc_bom(fab / f'{NAME}-panel-bom-jlc.csv', panel_refs(panel))
    jlc_cpl(panel, fab / f'{NAME}-panel-cpl-jlc.csv')

    for side in ('top', 'bottom'):
        run(['kicad-cli', 'pcb', 'render', '--side', side, '--width', '1600', '--height', '600',
             '--quality', 'high', '--background', 'opaque', '--zoom', '2.3', '-o', fab / f'{NAME}-{side}.png', pcb])
    run(['kicad-cli', 'pcb', 'render', '--side', 'top', '--rotate', '-50,0,25', '--perspective', '--width', '1600',
         '--height', '900', '--quality', 'high', '--background', 'opaque', '--zoom', '2.0',
         '-o', fab / f'{NAME}-3d.png', pcb])
    run(['kicad-cli', 'pcb', 'render', '--side', 'top', '--width', '1600', '--height', '900',
         '--quality', 'high', '--background', 'opaque', '-o', fab / f'{NAME}-panel-top.png', panel])
    for report in ('erc.rpt', 'drc.rpt', 'drc-panel.rpt'):
        shutil.copy(HERE / 'build' / report, fab / report)
    print('done:', ', '.join(sorted(p.name for p in fab.iterdir())))


if __name__ == '__main__':
    sys.exit(main())
