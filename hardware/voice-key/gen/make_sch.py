"""Generate voice-key.kicad_sch (label-based schematic) from design.py."""

import os
import uuid

import design as D
from sexpr import Q, dump
from symlib import PROJECT_DIR, load_symbol, pins, write_custom_library

NS = uuid.UUID("6a1b0f3e-6d1f-4f0a-9d65-2b8f7c3e9a10")


def uid(key):
    return Q(str(uuid.uuid5(NS, key)))


ROOT = uid("root")


def snap(v):
    return round(round(v / 1.27) * 1.27, 4)


def prop(name, value, x, y, hide=False, justify=None):
    eff = ["effects", ["font", ["size", 1.27, 1.27]]]
    if justify:
        eff.append(["justify", justify])
    if hide:
        eff.append(["hide", "yes"])
    return ["property", Q(name), Q(value), ["at", x, y, 0], eff]


def label(net, x, y, pin_angle, key):
    ang = (pin_angle + 180) % 360
    just = ["justify", "left", "bottom"] if ang in (0, 90) else ["justify", "right", "bottom"]
    return ["label", Q(net), ["at", x, y, ang], ["fields_autoplaced", "yes"],
            ["effects", ["font", ["size", 1.27, 1.27]], just], ["uuid", uid(key)]]


def symbol_instance(lib_id, ref, value, x, y, footprint, extra_props, pin_numbers,
                    in_bom=True, on_board=True, dnp=False, ref_xy=None, val_xy=None, hide_value=False):
    rx, ry = ref_xy
    vx, vy = val_xy
    node = [
        "symbol", ["lib_id", Q(lib_id)], ["at", x, y, 0], ["unit", 1],
        ["exclude_from_sim", "no"], ["in_bom", "yes" if in_bom else "no"],
        ["on_board", "yes" if on_board else "no"], ["dnp", "yes" if dnp else "no"],
        ["uuid", uid("sym/" + ref)],
        prop("Reference", ref, rx, ry, justify="left"),
        prop("Value", value, vx, vy, justify="left", hide=hide_value),
        prop("Footprint", footprint, x, y, hide=True),
        prop("Datasheet", "~", x, y, hide=True),
    ]
    for k, v in extra_props:
        node.append(prop(k, v, x, y, hide=True))
    for num in pin_numbers:
        node.append(["pin", Q(num), ["uuid", uid("pin/%s/%s" % (ref, num))]])
    node.append(["instances", ["project", Q(D.PROJECT),
                               ["path", Q("/" + str(ROOT)), ["reference", Q(ref)], ["unit", 1]]]])
    return node


def main():
    write_custom_library(os.path.join(PROJECT_DIR, "voice-key.kicad_sym"))

    lib_ids = sorted({p["lib"] for p in D.PARTS} | {"power:PWR_FLAG"})
    libsyms = {lid: load_symbol(lid) for lid in lib_ids}

    items = []
    for p in D.PARTS:
        sym = libsyms[p["lib"]]
        pmap = pins(sym)
        missing = set(p["pins"]) ^ set(pmap)
        if missing:
            raise SystemExit("%s: pin mismatch with %s: %s" % (p["ref"], p["lib"], sorted(missing)))
        x, y = snap(p["sch"][0]), snap(p["sch"][1])
        xs = [px for px, _, _ in pmap.values()] or [0]
        ys = [py for _, py, _ in pmap.values()] or [0]
        right = max(xs + [2.54])
        left = min(xs + [0])
        top = max(ys + [0])
        horizontal = all(abs(py) < 0.01 for py in ys)
        wide = right - left > 8
        if wide:
            ref_xy = (x + left + 2.54, y - top - 7.62)
            val_xy = (ref_xy[0], ref_xy[1] + 2.54)
        elif horizontal:
            ref_xy = (x + left, y - 5.08)
            val_xy = (x + left, y - 2.54)
        else:
            ref_xy = (x + right + 1.27, y - top + 1.27 if top > 2 else y - 1.27)
            val_xy = (ref_xy[0], ref_xy[1] + 2.54)
        extra = [("Description", ""), ("LCSC", p.get("lcsc", "")), ("MPN", p.get("mpn", ""))]
        items.append(symbol_instance(
            p["lib"], p["ref"], p["value"], x, y, p["fp"], extra, sorted(pmap),
            in_bom=p.get("bom", True), dnp=p.get("dnp", False), ref_xy=ref_xy, val_xy=val_xy))
        for num, net in p["pins"].items():
            px, py, pa = pmap[num]
            ex, ey = round(x + px, 4), round(y - py, 4)
            if net is None:
                items.append(["no_connect", ["at", ex, ey], ["uuid", uid("nc/%s/%s" % (p["ref"], num))]])
            else:
                items.append(label(net, ex, ey, pa, "lbl/%s/%s" % (p["ref"], num)))

    flag = libsyms["power:PWR_FLAG"]
    fpins = pins(flag)
    for f in D.POWER_FLAGS:
        x, y = snap(f["sch"][0]), snap(f["sch"][1])
        items.append(symbol_instance("power:PWR_FLAG", f["ref"], "PWR_FLAG", x, y, "", [], sorted(fpins),
                                     in_bom=False, on_board=False, ref_xy=(x, y - 5.08), val_xy=(x + 1.27, y - 3.81),
                                     hide_value=False))
        px, py, pa = fpins["1"]
        items.append(label(f["net"], round(x + px, 4), round(y - py, 4), pa, "lbl/%s" % f["ref"]))

    for i, ((x, y), text) in enumerate(D.NOTES):
        items.append(["text", Q(text), ["exclude_from_sim", "no"], ["at", x, y, 0],
                      ["effects", ["font", ["size", 1.27, 1.27]], ["justify", "left", "bottom"]],
                      ["uuid", uid("note/%d" % i)]])

    for i, ((x, y), text) in enumerate(D.HEADINGS):
        items.append(["text", Q(text), ["exclude_from_sim", "no"], ["at", x, y, 0],
                      ["effects", ["font", ["size", 1.778, 1.778], ["bold", "yes"]], ["justify", "left", "bottom"]],
                      ["uuid", uid("heading/%d" % i)]])

    sch = [
        "kicad_sch", ["version", 20250114], ["generator", Q("eeschema")], ["generator_version", Q("9.0")],
        ["uuid", ROOT], ["paper", Q("A4")],
        ["title_block", ["title", Q(D.TITLE)], ["date", Q(D.DATE)], ["rev", Q(D.REVISION)],
         ["company", Q(D.COMPANY)],
         ["comment", 1, Q("Generated by hardware/voice-key/gen/make_sch.py from design.py")]],
        ["lib_symbols", *[libsyms[k] for k in lib_ids]],
        *items,
        ["sheet_instances", ["path", Q("/"), ["page", Q("1")]]],
        ["embedded_fonts", "no"],
    ]
    out = os.path.join(PROJECT_DIR, D.PROJECT + ".kicad_sch")
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        f.write(dump(sch) + "\n")
    print("wrote", out)


if __name__ == "__main__":
    main()
