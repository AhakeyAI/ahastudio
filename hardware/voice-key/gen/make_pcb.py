"""Generate voice-key.kicad_pcb from the schematic netlist and design.py placement.

Steps: export the netlist with kicad-cli, place footprints, autoroute with
Freerouting (headless), add GND pours on both layers, then save.

Usage: python3 make_pcb.py [--freerouting /path/to/freerouting.jar] [--no-route]
"""

import argparse
import os
import subprocess
import sys

import pcbnew

import design as D
from sexpr import find, first, parse
from symlib import PROJECT_DIR

FP_DIR = os.environ.get("KICAD9_FOOTPRINT_DIR", "/usr/share/kicad/footprints")
ORIGIN = (100.0, 100.0)  # board top-left in KiCad page coordinates (mm)


def mm(v):
    return pcbnew.FromMM(v)


def pt(x, y):
    return pcbnew.VECTOR2I(mm(ORIGIN[0] + x), mm(ORIGIN[1] + y))


def export_netlist(sch, out):
    subprocess.run(["kicad-cli", "sch", "export", "netlist", "--format", "kicadsexpr", "-o", out, sch],
                   check=True, stdout=subprocess.DEVNULL)
    tree = parse(open(out, encoding="utf-8").read())
    comps = {}
    for comp in find(first(tree, "components"), "comp"):
        ref = str(first(comp, "ref")[1])
        tstamps = first(comp, "tstamps")
        comps[ref] = {"uuid": str(tstamps[1]) if tstamps else ""}
    nets = {}
    for net in find(first(tree, "nets"), "net"):
        name = str(first(net, "name")[1])
        for node in find(net, "node"):
            nets[(str(first(node, "ref")[1]), str(first(node, "pin")[1]))] = name
    return comps, nets


def add_outline(board):
    r = D.BOARD_CORNER_R
    w, h = D.BOARD_W, D.BOARD_H
    segs = [((r, 0), (w - r, 0)), ((w, r), (w, h - r)), ((w - r, h), (r, h)), ((0, h - r), (0, r))]
    for a, b in segs:
        s = pcbnew.PCB_SHAPE(board, pcbnew.SHAPE_T_SEGMENT)
        s.SetStart(pt(*a))
        s.SetEnd(pt(*b))
        s.SetLayer(pcbnew.Edge_Cuts)
        s.SetWidth(mm(0.1))
        board.Add(s)
    import math
    k = r * (1 - math.sqrt(0.5))
    arcs = [((0, r), (k, k), (r, 0)), ((w - r, 0), (w - k, k), (w, r)),
            ((w, h - r), (w - k, h - k), (w - r, h)), ((r, h), (k, h - k), (0, h - r))]
    for a, m, b in arcs:
        arc = pcbnew.PCB_SHAPE(board, pcbnew.SHAPE_T_ARC)
        arc.SetArcGeometry(pt(*a), pt(*m), pt(*b))
        arc.SetLayer(pcbnew.Edge_Cuts)
        arc.SetWidth(mm(0.1))
        board.Add(arc)


def add_text(board, text, x, y, layer, size=0.6, mirror=False):
    t = pcbnew.PCB_TEXT(board)
    t.SetText(text)
    t.SetPosition(pt(x, y))
    t.SetLayer(layer)
    t.SetTextSize(pcbnew.VECTOR2I(mm(size), mm(size)))
    t.SetTextThickness(mm(max(0.08, size * 0.15)))
    if mirror:
        t.SetMirrored(True)
    board.Add(t)


def place(board, comps, nets):
    netinfo = {}
    for name in sorted(set(nets.values())):
        ni = pcbnew.NETINFO_ITEM(board, name)
        board.Add(ni)
        netinfo[name] = ni

    for p in D.PARTS:
        lib, name = p["fp"].split(":", 1)
        fp = pcbnew.FootprintLoad(os.path.join(FP_DIR, lib + ".pretty"), name)
        if fp is None:
            sys.exit("footprint not found: " + p["fp"])
        fp.SetFPIDAsString(p["fp"])
        fp.SetReference(p["ref"])
        fp.SetValue(p["value"])
        uuid = comps[p["ref"]]["uuid"]
        fp.SetPath(pcbnew.KIID_PATH("/" + uuid))
        if p.get("lcsc"):
            fp.SetField("LCSC", p["lcsc"])
            fp.GetFieldByName("LCSC").SetVisible(False)
        if not p.get("bom", True):
            fp.SetExcludedFromBOM(True)
            fp.SetExcludedFromPosFiles(True)
        x, y, rot, side = p["pcb"]
        board.Add(fp)
        fp.SetPosition(pt(x, y))
        fp.SetOrientationDegrees(rot)
        if side == "B":
            fp.Flip(fp.GetPosition(), pcbnew.FLIP_DIRECTION_LEFT_RIGHT)
        for item in (fp.Reference(), fp.Value()):
            item.SetTextSize(pcbnew.VECTOR2I(mm(0.5), mm(0.5)))
            item.SetTextThickness(mm(0.08))
        fp.Value().SetVisible(False)
        # The board is too dense for legible silkscreen designators; the
        # assembly drawing (F.Fab) carries them instead.
        fp.Reference().SetVisible(False)
        for pad in fp.Pads():
            num = pad.GetNumber()
            if not num:
                # Paste-only sub-pads of the exposed pad.
                continue
            net = nets.get((p["ref"], num))
            if net:
                pad.SetNet(netinfo[net])


def add_preroutes(board):
    for item in D.PREROUTES:
        net = board.FindNet("/" + item[1]) or board.FindNet(item[1])
        if item[0] == "via":
            v = pcbnew.PCB_VIA(board)
            v.SetPosition(pt(*item[2]))
            v.SetWidth(mm(0.6))
            v.SetDrill(mm(0.3))
            v.SetNet(net)
            v.SetLocked(True)
            board.Add(v)
            continue
        _, _, width, layer, pts = item
        for a, b in zip(pts, pts[1:]):
            t = pcbnew.PCB_TRACK(board)
            t.SetStart(pt(*a))
            t.SetEnd(pt(*b))
            t.SetWidth(mm(width))
            t.SetLayer(pcbnew.F_Cu if layer == "F" else pcbnew.B_Cu)
            t.SetNet(net)
            t.SetLocked(True)
            board.Add(t)


def add_ep_via(board):
    """Single via in the MCU exposed pad: the pad ring leaves no other way to reach GND."""
    u1 = board.FindFootprintByReference("U1")
    ep = [p for p in u1.Pads() if p.GetNumber() == "21" and p.IsOnCopperLayer()][0]
    via = pcbnew.PCB_VIA(board)
    via.SetPosition(ep.GetPosition())
    via.SetWidth(mm(0.6))
    via.SetDrill(mm(0.3))
    via.SetNet(board.FindNet("/GND"))
    via.SetLocked(True)
    board.Add(via)


def add_edge_keepout(board, inset=0.35):
    """Keep routed copper off the board edge; Freerouting ignores KiCad's edge-clearance rule."""
    w, h = D.BOARD_W, D.BOARD_H
    strips = [(0, 0, w, inset), (0, h - inset, w, h), (0, 0, inset, h), (w - inset, 0, w, h)]
    for i, (x0, y0, x1, y1) in enumerate(strips):
        z = pcbnew.ZONE(board)
        z.SetIsRuleArea(True)
        z.SetDoNotAllowTracks(True)
        z.SetDoNotAllowVias(True)
        z.SetDoNotAllowPads(False)
        z.SetDoNotAllowFootprints(False)
        z.SetDoNotAllowCopperPour(False)
        ls = pcbnew.LSET()
        ls.AddLayer(pcbnew.F_Cu)
        ls.AddLayer(pcbnew.B_Cu)
        z.SetLayerSet(ls)
        z.SetZoneName("edge_keepout_%d" % i)
        o = z.Outline()
        o.NewOutline()
        for x, y in [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]:
            o.Append(mm(ORIGIN[0] + x), mm(ORIGIN[1] + y))
        board.Add(z)


def add_zones(board):
    gnd = board.FindNet("/GND")
    for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
        z = pcbnew.ZONE(board)
        z.SetLayer(layer)
        z.SetNet(gnd)
        z.SetLocalClearance(mm(0.2))
        z.SetMinThickness(mm(0.2))
        z.SetPadConnection(pcbnew.ZONE_CONNECTION_THERMAL)
        z.SetThermalReliefGap(mm(0.2))
        z.SetThermalReliefSpokeWidth(mm(0.25))
        z.SetIslandRemovalMode(pcbnew.ISLAND_REMOVAL_MODE_ALWAYS)
        outline = z.Outline()
        outline.NewOutline()
        for x, y in [(0, 0), (D.BOARD_W, 0), (D.BOARD_W, D.BOARD_H), (0, D.BOARD_H)]:
            outline.Append(mm(ORIGIN[0] + x), mm(ORIGIN[1] + y))
        board.Add(z)
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())


def autoroute(pcb_path, jar):
    board = pcbnew.LoadBoard(pcb_path)
    dsn = pcb_path.replace(".kicad_pcb", ".dsn")
    ses = pcb_path.replace(".kicad_pcb", ".ses")
    if not pcbnew.ExportSpecctraDSN(board, dsn):
        sys.exit("DSN export failed")
    cmd = ["java", "-jar", jar, "--gui.enabled=false", "-de", dsn, "-do", ses, "-mp", "20"]
    print("running", " ".join(cmd))
    subprocess.run(cmd, check=True, timeout=900)
    if not pcbnew.ImportSpecctraSES(board, ses):
        sys.exit("SES import failed")
    for f in (dsn, ses):
        if os.path.exists(f):
            os.remove(f)
    return board


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--freerouting", default=os.environ.get("FREEROUTING_JAR", "/tmp/tools/freerouting.jar"))
    ap.add_argument("--no-route", action="store_true")
    args = ap.parse_args()

    sch = os.path.join(PROJECT_DIR, D.PROJECT + ".kicad_sch")
    pcb_path = os.path.join(PROJECT_DIR, D.PROJECT + ".kicad_pcb")
    comps, nets = export_netlist(sch, "/tmp/voice-key.net")

    board = pcbnew.NewBoard(pcb_path)
    board.SetCopperLayerCount(2)
    board.GetDesignSettings().SetBoardThickness(mm(0.8))
    tb = board.GetTitleBlock()
    tb.SetTitle(D.TITLE)
    tb.SetRevision(D.REVISION)
    tb.SetDate(D.DATE)
    tb.SetCompany(D.COMPANY)
    add_outline(board)
    place(board, comps, nets)

    add_text(board, "VOICE KEY v%s" % D.REVISION, 7.0, 2.2, pcbnew.B_SilkS, size=0.8, mirror=True)
    add_text(board, "J1: 1=5V 2=D- 3=D+ 4=GND", 7.0, 3.6, pcbnew.B_SilkS, size=0.5, mirror=True)
    add_text(board, "J2: KEY / GND", 11.0, 9.4, pcbnew.B_SilkS, size=0.5, mirror=True)
    for p in D.PARTS:
        if p["ref"].startswith("TP") or p["ref"] == "JP1":
            x, y, _, _ = p["pcb"]
            label = "BOOT" if p["ref"] == "JP1" else p["value"]
            dy = -1.25
            add_text(board, label, x, y + dy, pcbnew.B_SilkS, size=0.5, mirror=True)
    add_ep_via(board)
    add_preroutes(board)
    add_edge_keepout(board)
    pcbnew.SaveBoard(pcb_path, board)

    if not args.no_route:
        board = autoroute(pcb_path, args.freerouting)
    add_zones(board)
    pcbnew.SaveBoard(pcb_path, board)
    print("wrote", pcb_path)


if __name__ == "__main__":
    main()
