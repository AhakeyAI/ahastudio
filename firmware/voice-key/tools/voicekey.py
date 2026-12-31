#!/usr/bin/env python3
"""Bench tool for the Voice Key board (USB HID, VID 1209 / PID 0001).

    pip install hidapi
    python3 voicekey.py list
    python3 voicekey.py info
    python3 voicekey.py monitor              # print button events, send heartbeats
    python3 voicekey.py monitor --no-heartbeat   # let the board fall back to keyboard combos
    python3 voicekey.py config get
    python3 voicekey.py config set --slot0 ctrl+alt+shift+f13 --fallback-click 0
    python3 voicekey.py combo 1              # make the board type combo slot 1 (Win+H)
"""

import argparse
import sys
import time

VID = 0x1209
PID = 0x0001
VENDOR_USAGE_PAGE = 0xFF00
VENDOR_INTERFACE = 0

RID_EVENT = 0x01
RID_HEARTBEAT = 0x03
RID_CONFIG = 0x04
RID_INFO = 0x05
RID_SEND_COMBO = 0x07
CONFIG_LEN = 15
INFO_LEN = 7
SLOT_NONE = 0xFF
CONFIG_VERSION = 1

EVENTS = {1: "DOWN", 2: "UP", 3: "CLICK", 4: "DOUBLE", 5: "HOLD_START", 6: "HOLD_END"}

MODIFIERS = {"ctrl": 0x01, "shift": 0x02, "alt": 0x04, "win": 0x08, "gui": 0x08,
             "rctrl": 0x10, "rshift": 0x20, "ralt": 0x40, "rwin": 0x80}


def key_usage(name):
    name = name.lower()
    if len(name) == 1 and "a" <= name <= "z":
        return 0x04 + ord(name) - ord("a")
    if len(name) == 1 and "1" <= name <= "9":
        return 0x1E + ord(name) - ord("1")
    if name == "0":
        return 0x27
    if name.startswith("f") and name[1:].isdigit():
        n = int(name[1:])
        if 1 <= n <= 12:
            return 0x3A + n - 1
        if 13 <= n <= 24:
            return 0x68 + n - 13
    named = {"enter": 0x28, "esc": 0x29, "space": 0x2C, "tab": 0x2B}
    if name in named:
        return named[name]
    raise ValueError("unknown key: " + name)


def parse_combo(text):
    """'ctrl+alt+shift+f13' -> (modifiers, keycode). 'none' -> (0, 0)."""
    if text.lower() in ("none", ""):
        return 0, 0
    parts = [p.strip() for p in text.split("+") if p.strip()]
    mods, key = 0, 0
    for p in parts:
        if p.lower() in MODIFIERS:
            mods |= MODIFIERS[p.lower()]
        elif key:
            raise ValueError("more than one non-modifier key in " + text)
        else:
            key = key_usage(p)
    if not key:
        raise ValueError("combo needs a non-modifier key: " + text)
    return mods, key


def format_combo(mods, key):
    if not key:
        return "none"
    names = [n for n, bit in MODIFIERS.items() if n != "gui" and mods & bit]
    rev = {}
    for c in "abcdefghijklmnopqrstuvwxyz1234567890":
        rev[key_usage(c)] = c
    for n in range(1, 25):
        rev[key_usage("f%d" % n)] = "f%d" % n
    return "+".join(names + [rev.get(key, "0x%02x" % key)])


def unpack_config(data):
    data = bytes(data)
    return {
        "version": data[0],
        "slots": [(data[1 + 2 * i], data[2 + 2 * i]) for i in range(4)],
        "fallback_click": data[9],
        "fallback_double": data[10],
        "fallback_hold": data[11],
        "debounce_ms": data[12],
        "double_window_ms": data[13] * 10,
        "hold_threshold_ms": data[14] * 10,
    }


def pack_config(cfg):
    out = [cfg["version"]]
    for mods, key in cfg["slots"]:
        out += [mods, key]
    out += [cfg["fallback_click"], cfg["fallback_double"], cfg["fallback_hold"], cfg["debounce_ms"],
            cfg["double_window_ms"] // 10, cfg["hold_threshold_ms"] // 10]
    assert len(out) == CONFIG_LEN
    return out


def decode_event(report):
    """Input report [0x01, state, event, seq, t0..t3] -> dict, or None for other reports."""
    if len(report) < 8 or report[0] != RID_EVENT:
        return None
    return {
        "pressed": bool(report[1]),
        "event": EVENTS.get(report[2], str(report[2])),
        "seq": report[3],
        "t_ms": report[4] | report[5] << 8 | report[6] << 16 | report[7] << 24,
    }


def open_vendor():
    import hid
    for d in hid.enumerate(VID, PID):
        if d.get("usage_page") == VENDOR_USAGE_PAGE or d.get("interface_number") == VENDOR_INTERFACE:
            dev = hid.device()
            dev.open_path(d["path"])
            return dev
    sys.exit("Voice Key not found (VID %04x PID %04x)" % (VID, PID))


def cmd_list(_):
    import hid
    found = False
    for d in hid.enumerate(VID, PID):
        found = True
        print("interface %s usage_page 0x%04x usage 0x%02x serial %s path %s" % (
            d.get("interface_number"), d.get("usage_page", 0), d.get("usage", 0),
            d.get("serial_number"), d["path"]))
    if not found:
        print("no Voice Key connected")


def cmd_info(_):
    dev = open_vendor()
    r = dev.get_feature_report(RID_INFO, 1 + INFO_LEN)
    print("protocol %d, firmware %d.%d.%d, hw rev %d, host alive %s" % (
        r[1], r[2], r[3], r[4], r[5], bool(r[6] & 1)))


def cmd_monitor(args):
    dev = open_vendor()
    dev.set_nonblocking(True)
    counter = 0
    next_beat = 0.0
    print("monitoring (Ctrl+C to stop), heartbeat %s" % ("off" if args.no_heartbeat else "on"))
    try:
        while True:
            now = time.monotonic()
            if not args.no_heartbeat and now >= next_beat:
                dev.write([RID_HEARTBEAT, counter & 0xFF, 0])
                counter += 1
                next_beat = now + 1.0
            report = dev.read(64)
            ev = decode_event(report) if report else None
            if ev:
                print("%10d ms  seq %3d  %-10s pressed=%s" % (ev["t_ms"], ev["seq"], ev["event"], ev["pressed"]))
            else:
                time.sleep(0.005)
    except KeyboardInterrupt:
        pass


def cmd_config(args):
    dev = open_vendor()
    r = dev.get_feature_report(RID_CONFIG, 1 + CONFIG_LEN)
    cfg = unpack_config(r[1:1 + CONFIG_LEN])
    if args.action == "set":
        for i in range(4):
            v = getattr(args, "slot%d" % i)
            if v is not None:
                cfg["slots"][i] = parse_combo(v)
        for name in ("fallback_click", "fallback_double", "fallback_hold"):
            v = getattr(args, name)
            if v is not None:
                cfg[name] = SLOT_NONE if v.lower() == "none" else int(v)
        for name in ("debounce_ms", "double_window_ms", "hold_threshold_ms"):
            v = getattr(args, name)
            if v is not None:
                cfg[name] = v
        dev.send_feature_report([RID_CONFIG] + pack_config(cfg))
        r = dev.get_feature_report(RID_CONFIG, 1 + CONFIG_LEN)
        cfg = unpack_config(r[1:1 + CONFIG_LEN])
    for i, (mods, key) in enumerate(cfg["slots"]):
        print("slot %d: %s" % (i, format_combo(mods, key)))
    for name in ("fallback_click", "fallback_double", "fallback_hold"):
        v = cfg[name]
        print("%s: %s" % (name, "none" if v == SLOT_NONE else "slot %d" % v))
    print("debounce %d ms, double-click window %d ms, hold threshold %d ms" % (
        cfg["debounce_ms"], cfg["double_window_ms"], cfg["hold_threshold_ms"]))


def cmd_combo(args):
    dev = open_vendor()
    dev.write([RID_SEND_COMBO, args.slot, 0])


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list").set_defaults(fn=cmd_list)
    sub.add_parser("info").set_defaults(fn=cmd_info)
    m = sub.add_parser("monitor")
    m.add_argument("--no-heartbeat", action="store_true")
    m.set_defaults(fn=cmd_monitor)
    c = sub.add_parser("config")
    c.add_argument("action", choices=["get", "set"])
    for i in range(4):
        c.add_argument("--slot%d" % i, help="e.g. shift+y, win+h, ctrl+alt+shift+f13, none")
    c.add_argument("--fallback-click", dest="fallback_click")
    c.add_argument("--fallback-double", dest="fallback_double")
    c.add_argument("--fallback-hold", dest="fallback_hold")
    c.add_argument("--debounce-ms", dest="debounce_ms", type=int)
    c.add_argument("--double-window-ms", dest="double_window_ms", type=int)
    c.add_argument("--hold-threshold-ms", dest="hold_threshold_ms", type=int)
    c.set_defaults(fn=cmd_config)
    k = sub.add_parser("combo")
    k.add_argument("slot", type=int)
    k.set_defaults(fn=cmd_combo)
    args = ap.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
