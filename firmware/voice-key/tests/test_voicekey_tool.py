"""Tests for tools/voicekey.py packing helpers and their agreement with protocol.h."""

import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))

import voicekey as vk  # noqa: E402


def protocol_defines():
    with open(os.path.join(HERE, "..", "protocol.h"), encoding="utf-8") as f:
        text = f.read()
    return {m.group(1): int(m.group(2), 0) for m in re.finditer(r"#define\s+(VK_\w+)\s+(0x[0-9A-Fa-f]+|\d+)\b", text)}


class ProtocolAgreement(unittest.TestCase):
    def test_report_ids_and_lengths_match_firmware(self):
        d = protocol_defines()
        self.assertEqual(vk.RID_EVENT, d["VK_RID_EVENT"])
        self.assertEqual(vk.RID_HEARTBEAT, d["VK_RID_HEARTBEAT"])
        self.assertEqual(vk.RID_CONFIG, d["VK_RID_CONFIG"])
        self.assertEqual(vk.RID_INFO, d["VK_RID_INFO"])
        self.assertEqual(vk.RID_SEND_COMBO, d["VK_RID_SEND_COMBO"])
        self.assertEqual(vk.CONFIG_LEN, d["VK_CONFIG_LEN"])
        self.assertEqual(vk.INFO_LEN, d["VK_INFO_LEN"])
        self.assertEqual(vk.SLOT_NONE, d["VK_SLOT_NONE"])
        self.assertEqual(vk.CONFIG_VERSION, d["VK_CONFIG_VERSION"])
        for code, name in vk.EVENTS.items():
            self.assertEqual(code, d["VK_EV_" + name])

    def test_default_combo_keycodes_match_firmware(self):
        d = protocol_defines()
        self.assertEqual(vk.parse_combo("shift+y"), (d["VK_MOD_LSHIFT"], d["VK_KEY_Y"]))
        self.assertEqual(vk.parse_combo("win+h"), (d["VK_MOD_LGUI"], d["VK_KEY_H"]))
        self.assertEqual(vk.parse_combo("ctrl+alt+shift+f13"),
                         (d["VK_MOD_LCTRL"] | d["VK_MOD_LALT"] | d["VK_MOD_LSHIFT"], d["VK_KEY_F13"]))


class Packing(unittest.TestCase):
    def test_config_round_trip(self):
        cfg = {
            "version": 1,
            "slots": [(0x02, 0x1C), (0x08, 0x0B), (0x07, 0x68), (0, 0)],
            "fallback_click": 0, "fallback_double": 1, "fallback_hold": vk.SLOT_NONE,
            "debounce_ms": 8, "double_window_ms": 250, "hold_threshold_ms": 300,
        }
        packed = vk.pack_config(cfg)
        self.assertEqual(len(packed), vk.CONFIG_LEN)
        self.assertEqual(vk.unpack_config(packed), cfg)

    def test_decode_event(self):
        ev = vk.decode_event([0x01, 1, 4, 7, 0x10, 0x27, 0, 0])
        self.assertEqual(ev, {"pressed": True, "event": "DOUBLE", "seq": 7, "t_ms": 10000})
        self.assertIsNone(vk.decode_event([0x05, 0, 0, 0, 0, 0, 0, 0]))

    def test_combo_parse_and_format(self):
        self.assertEqual(vk.format_combo(*vk.parse_combo("Ctrl+Alt+Shift+F13")), "ctrl+shift+alt+f13")
        self.assertEqual(vk.parse_combo("none"), (0, 0))
        with self.assertRaises(ValueError):
            vk.parse_combo("ctrl+shift")
        with self.assertRaises(ValueError):
            vk.parse_combo("a+b")


if __name__ == "__main__":
    unittest.main()
