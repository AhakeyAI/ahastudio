"""Export fabrication outputs for JLCPCB: Gerbers + drill zip, BOM, CPL, PDFs, previews, reports."""

import csv
import glob
import json
import os
import shutil
import subprocess
import zipfile

import design as D
from symlib import PROJECT_DIR

FAB = os.path.join(PROJECT_DIR, "fab")
SCH = os.path.join(PROJECT_DIR, D.PROJECT + ".kicad_sch")
PCB = os.path.join(PROJECT_DIR, D.PROJECT + ".kicad_pcb")

# No B.Paste: the bottom side only carries test points and the BOOT solder jumper.
GERBER_LAYERS = "F.Cu,B.Cu,F.Paste,F.SilkS,B.SilkS,F.Mask,B.Mask,Edge.Cuts"


def run(*args):
    subprocess.run(["kicad-cli", *args], check=True, stdout=subprocess.DEVNULL)


def gerbers():
    out = os.path.join(FAB, "gerber")
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    run("pcb", "export", "gerbers", "--layers", GERBER_LAYERS, "--subtract-soldermask", "-o", out + "/", PCB)
    run("pcb", "export", "drill", "--format", "excellon", "--excellon-units", "mm",
        "--generate-map", "--map-format", "pdf", "-o", out + "/", PCB)
    zpath = os.path.join(FAB, D.PROJECT + "-gerbers.zip")
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(os.listdir(out)):
            if not f.endswith(".pdf"):
                z.write(os.path.join(out, f), f)
    shutil.rmtree(out)
    return zpath


def bom():
    groups = {}
    for p in D.PARTS:
        if not p.get("bom", True):
            continue
        fp = p["fp"].split(":", 1)[1]
        key = (p["value"], fp, p["lcsc"], p["mpn"])
        groups.setdefault(key, []).append(p["ref"])
    path = os.path.join(FAB, D.PROJECT + "-bom-jlcpcb.csv")
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["Comment", "Designator", "Footprint", "LCSC Part #", "MPN", "Quantity"])
        for (value, fp, lcsc, mpn), refs in sorted(groups.items(), key=lambda kv: kv[1][0]):
            w.writerow([value, ",".join(sorted(refs)), fp, lcsc, mpn, len(refs)])
    return path


def cpl():
    raw = "/tmp/voice-key-pos.csv"
    run("pcb", "export", "pos", "--format", "csv", "--units", "mm", "--side", "front", "--smd-only", "-o", raw, PCB)
    bom_refs = {p["ref"] for p in D.PARTS if p.get("bom", True)}
    path = os.path.join(FAB, D.PROJECT + "-cpl-jlcpcb.csv")
    with open(raw, encoding="utf-8") as fin, open(path, "w", newline="", encoding="utf-8") as fout:
        w = csv.writer(fout)
        w.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        for row in csv.DictReader(fin):
            if row["Ref"] not in bom_refs:
                continue
            w.writerow([row["Ref"], row["PosX"] + "mm", row["PosY"] + "mm", "Top", row["Rot"]])
    return path


def pdfs_and_previews():
    run("sch", "export", "pdf", "-o", os.path.join(FAB, D.PROJECT + "-schematic.pdf"), SCH)
    for name, layers, extra in [("top", "F.Fab,Edge.Cuts", []), ("bottom", "B.Fab,B.SilkS,Edge.Cuts", ["--mirror"])]:
        svg = "/tmp/voice-key-assembly-%s.svg" % name
        run("pcb", "export", "svg", "--mode-single", "--layers", layers, *extra, "--fit-page-to-board",
            "--exclude-drawing-sheet", "--sketch-pads-on-fab-layers", "-o", svg, PCB)
        if shutil.which("rsvg-convert"):
            base = os.path.join(FAB, "%s-assembly-%s" % (D.PROJECT, name))
            subprocess.run(["rsvg-convert", "-z", "12", "-b", "white", "-f", "pdf", svg, "-o", base + ".pdf"], check=True)
            subprocess.run(["rsvg-convert", "-w", "900", "-b", "white", svg, "-o", base + ".png"], check=True)
    previews = [("top", "F.Cu,F.SilkS,F.Mask,Edge.Cuts", []),
                ("bottom", "B.Cu,B.SilkS,B.Mask,Edge.Cuts", ["--mirror"])]
    for name, layers, extra in previews:
        svg = "/tmp/voice-key-%s.svg" % name
        run("pcb", "export", "svg", "--mode-single", "--layers", layers, *extra, "--fit-page-to-board",
            "--exclude-drawing-sheet", "-o", svg, PCB)
        if shutil.which("rsvg-convert"):
            subprocess.run(["rsvg-convert", "-w", "800", "-b", "white", svg, "-o",
                            os.path.join(FAB, "preview-%s.png" % name)], check=True)


def reports():
    out = os.path.join(FAB, "reports")
    os.makedirs(out, exist_ok=True)
    erc = os.path.join(out, "erc.json")
    drc = os.path.join(out, "drc.json")
    run("sch", "erc", "--format", "json", "--severity-all", "-o", erc, SCH)
    run("pcb", "drc", "--format", "json", "--severity-all", "--schematic-parity", "-o", drc, PCB)
    e = json.load(open(erc))
    d = json.load(open(drc))
    summary = {
        "erc_violations": sum(len(s["violations"]) for s in e["sheets"]),
        "drc_violations": len(d["violations"]),
        "drc_unconnected": len(d["unconnected_items"]),
        "schematic_parity_issues": len(d["schematic_parity"]),
    }
    for path in (erc, drc):
        data = json.load(open(path))
        data.pop("date", None)
        data["source"] = os.path.basename(data.get("source", ""))
        with open(path, "w") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
    return summary


def main():
    os.makedirs(FAB, exist_ok=True)
    for old in glob.glob(os.path.join(FAB, "*")):
        if os.path.isfile(old):
            os.remove(old)
    print("gerbers:", gerbers())
    print("bom:", bom())
    print("cpl:", cpl())
    pdfs_and_previews()
    summary = reports()
    print(json.dumps(summary, indent=2))
    if any(summary.values()):
        raise SystemExit("ERC/DRC is not clean")


if __name__ == "__main__":
    main()
