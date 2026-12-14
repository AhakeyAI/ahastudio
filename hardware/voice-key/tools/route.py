#!/usr/bin/env python3
"""Routes the generated voice-key boards (run after generate.py, before hand edits).

- Main board: Freerouting (needs Java 25+; FREEROUTING_JAR points at the jar,
  JAVA optionally at the java binary).
- Key board: scripted route. Freerouting cannot escape the dome centre pad
  through the gap in the GND ring, so the two nets are drawn explicitly.
- Both boards: GND stitching vias wherever the top and bottom pours overlap,
  then a zone refill.

    FREEROUTING_JAR=/path/freerouting.jar python3 hardware/voice-key/tools/route.py
"""

from __future__ import annotations

import os
import subprocess
import tempfile

import pcbnew

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
MAIN = os.path.join(ROOT, "main", "voicekey-main.kicad_pcb")
KEY = os.path.join(ROOT, "key", "voicekey-key.kicad_pcb")

VIA_D, VIA_DRILL = 0.6, 0.32
STITCH_MARGIN = 0.55   # stitch point must sit this far inside both GND fills
STITCH_PITCH = 2.5     # grid spacing for candidate stitch points
STITCH_SPACING = 4.0   # minimum distance between stitch vias


def find_net(board, name: str):
    return board.FindNet(name) or board.FindNet("/" + name)


def mm(v: float) -> int:
    return pcbnew.FromMM(v)


def clear_routing(board) -> None:
    for item in list(board.GetTracks()):
        board.Delete(item)


def add_track(board, net, a, b, layer, width=0.25) -> None:
    t = pcbnew.PCB_TRACK(board)
    t.SetStart(a)
    t.SetEnd(b)
    t.SetWidth(mm(width))
    t.SetLayer(layer)
    t.SetNet(net)
    board.Add(t)


def add_via(board, net, pos) -> None:
    v = pcbnew.PCB_VIA(board)
    v.SetPosition(pos)
    v.SetWidth(mm(VIA_D))
    v.SetDrill(mm(VIA_DRILL))
    v.SetNet(net)
    board.Add(v)


def fill(board) -> None:
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())


def autoroute(path: str) -> None:
    jar = os.environ.get("FREEROUTING_JAR")
    if not jar:
        raise SystemExit("set FREEROUTING_JAR to the Freerouting jar (v2.x, Java 25+)")
    java = os.environ.get("JAVA", "java")
    board = pcbnew.LoadBoard(path)
    clear_routing(board)
    # Without the pours Freerouting routes GND as ordinary traces; with them it treats GND as a
    # plane and leaves pads whose pour piece ends up cut off by other traces unconnected.
    planeless = pcbnew.LoadBoard(path)
    clear_routing(planeless)
    for zone in list(planeless.Zones()):
        planeless.Delete(zone)
    with tempfile.TemporaryDirectory() as tmp:
        dsn, ses = os.path.join(tmp, "board.dsn"), os.path.join(tmp, "board.ses")
        if not pcbnew.ExportSpecctraDSN(planeless, dsn):
            raise SystemExit("DSN export failed")
        subprocess.run([java, "-jar", jar, "-de", dsn, "-do", ses, "-mp", "30"], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not pcbnew.ImportSpecctraSES(board, ses):
            raise SystemExit("SES import failed")
    pcbnew.SaveBoard(path, board)


def route_key_board(path: str) -> None:
    board = pcbnew.LoadBoard(path)
    clear_routing(board)
    key = find_net(board, "KEY_RAW")
    fps = {fp.GetReference(): fp for fp in board.GetFootprints()}
    dome = fps["SW1"].FindPadByNumber("1").GetPosition()
    j1 = fps["J1"].FindPadByNumber("1").GetPosition()
    j2 = fps["J2"].FindPadByNumber("1").GetPosition()
    # Escape through the ring gap at +X, then drop to the back for the connector / wire pads.
    via = pcbnew.VECTOR2I(dome.x + mm(3.1), dome.y)
    add_track(board, key, dome, via, pcbnew.F_Cu, 0.2)
    add_via(board, key, via)
    for pad in (j1, j2):
        corner = pcbnew.VECTOR2I(via.x, pad.y)
        add_track(board, key, via, corner, pcbnew.B_Cu, 0.2)
        add_track(board, key, corner, pad, pcbnew.B_Cu, 0.2)
    pcbnew.SaveBoard(path, board)


def stitch(path: str) -> int:
    """Add GND vias on a grid wherever both GND fills have room, so every pour island is tied."""
    board = pcbnew.LoadBoard(path)
    fill(board)
    gnd = find_net(board, "GND")
    fills = {}
    for zone in board.Zones():
        if zone.GetNetCode() != gnd.GetNetCode():
            continue
        for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
            if zone.IsOnLayer(layer):
                fills[layer] = zone.GetFilledPolysList(layer)
    if set(fills) != {pcbnew.F_Cu, pcbnew.B_Cu}:
        return 0
    def usable_area(margin: float):
        front = fills[pcbnew.F_Cu].CloneDropTriangulation()
        back = fills[pcbnew.B_Cu].CloneDropTriangulation()
        front.Inflate(-mm(margin), pcbnew.CORNER_STRATEGY_ROUND_ALL_CORNERS, mm(0.01))
        back.Inflate(-mm(margin), pcbnew.CORNER_STRATEGY_ROUND_ALL_CORNERS, mm(0.01))
        front.BooleanIntersection(back)
        return front

    # Same-net vias and drilled pads are not cleared by the GND fill, so keep away from every hole.
    holes = [v.GetPosition() for v in board.GetTracks() if isinstance(v, pcbnew.PCB_VIA)]
    holes += [p.GetPosition() for p in board.GetPads() if p.HasHole()]
    hole_d2 = mm(1.0) ** 2
    placed: list[pcbnew.VECTOR2I] = []

    def try_place(p, area, spacing: float) -> bool:
        if not area.Contains(p):
            return False
        if any((p.x - h.x) ** 2 + (p.y - h.y) ** 2 < hole_d2 for h in holes):
            return False
        if any((p.x - q.x) ** 2 + (p.y - q.y) ** 2 < mm(spacing) ** 2 for q in placed):
            return False
        add_via(board, gnd, p)
        placed.append(p)
        return True

    def grid(step: float):
        bbox = board.GetBoardEdgesBoundingBox()
        y = bbox.GetTop()
        while y <= bbox.GetBottom():
            x = bbox.GetLeft()
            while x <= bbox.GetRight():
                yield pcbnew.VECTOR2I(x, y)
                x += mm(step)
            y += mm(step)

    coarse = usable_area(STITCH_MARGIN)
    for p in grid(STITCH_PITCH / 2):
        try_place(p, coarse, STITCH_SPACING)

    # Every separate piece of either pour needs at least one via to the other layer.
    fine = usable_area(0.4)
    for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
        pieces = fills[layer]
        for idx in range(pieces.OutlineCount()):
            piece = pcbnew.SHAPE_POLY_SET()
            piece.AddOutline(pieces.Outline(idx))
            if any(piece.Contains(q) for q in placed):
                continue
            target = fine.CloneDropTriangulation()
            target.BooleanIntersection(piece)
            if target.OutlineCount() == 0 or not any(try_place(p, target, 1.0) for p in grid(0.1)):
                print(f"note: {pcbnew.LayerName(layer)} pour piece {idx} has no room for a stitch via")
    fill(board)
    pcbnew.SaveBoard(path, board)
    return len(placed)


def main() -> None:
    autoroute(MAIN)
    route_key_board(KEY)
    for path in (MAIN, KEY):
        n = stitch(path)
        print(f"routed {os.path.relpath(path, ROOT)} ({n} GND stitch vias)")


if __name__ == "__main__":
    main()
