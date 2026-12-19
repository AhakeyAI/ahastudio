"""Static checks of the USB descriptors in usb_config.h (no hardware needed)."""

import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")


def read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as f:
        return f.read()


def defines():
    vals = {}
    for text in (read("protocol.h"), read("usb_config.h")):
        for m in re.finditer(r"#define\s+(\w+)\s+(0x[0-9A-Fa-f]+|\d+)\s*(?://.*)?$", text, re.M):
            vals[m.group(1)] = int(m.group(2), 0)
    return vals


def c_array(text, name):
    m = re.search(r"%s\[\]\s*=\s*\{(.*?)\};" % re.escape(name), text, re.S)
    body = re.sub(r"//[^\n]*", "", m.group(1))
    return [t.strip() for t in body.split(",") if t.strip()]


def evaluate(tokens, env):
    out = []
    for t in tokens:
        expr = t
        for k, v in sorted(env.items(), key=lambda kv: -len(kv[0])):
            expr = re.sub(r"\b%s\b" % re.escape(k), str(v), expr)
        out.append(eval(expr, {"__builtins__": {}}) & 0xFF)  # noqa: S307 - trusted local source
    return out


class Descriptors(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        text = read("usb_config.h")
        env = defines()
        env["VK_CONFIG_TOTAL_LEN"] = 9 + 9 + 9 + 7 + 9 + 9 + 7
        cls.vendor = evaluate(c_array(text, "VendorRepDesc"), env)
        cls.keyboard = evaluate(c_array(text, "KeyboardRepDesc"), env)
        env["sizeof(VendorRepDesc)"] = len(cls.vendor)
        env["sizeof(KeyboardRepDesc)"] = len(cls.keyboard)
        tokens = [t.replace("sizeof(VendorRepDesc)", str(len(cls.vendor)))
                   .replace("sizeof(KeyboardRepDesc)", str(len(cls.keyboard)))
                  for t in c_array(text, "config_descriptor")]
        cls.config = evaluate(tokens, env)
        cls.env = env

    def walk(self):
        i = 0
        out = []
        while i < len(self.config):
            length, kind = self.config[i], self.config[i + 1]
            self.assertGreater(length, 0)
            out.append((i, kind, self.config[i:i + length]))
            i += length
        self.assertEqual(i, len(self.config))
        return out

    def test_total_length(self):
        self.assertEqual(self.config[2] | self.config[3] << 8, len(self.config))

    def test_hid_descriptor_offsets(self):
        hid = [off for off, kind, _ in self.walk() if kind == 0x21]
        self.assertEqual(hid, [self.env["VK_HID_DESC_OFFSET_VENDOR"], self.env["VK_HID_DESC_OFFSET_KEYBOARD"]])

    def test_interfaces_and_endpoints(self):
        items = self.walk()
        ifaces = [d for _, k, d in items if k == 0x04]
        eps = [d for _, k, d in items if k == 0x05]
        self.assertEqual(self.config[4], len(ifaces))
        self.assertEqual([d[2] for d in ifaces], [self.env["VK_IFACE_VENDOR"], self.env["VK_IFACE_KEYBOARD"]])
        self.assertEqual(ifaces[1][6:8], [0x01, 0x01])  # boot keyboard
        self.assertEqual([d[2] for d in eps], [0x81, 0x82])
        for _, k, d in items:
            if k == 0x21:
                self.assertIn(d[7], (len(self.vendor), len(self.keyboard)))

    def test_vendor_report_sizes_match_protocol(self):
        d = self.vendor
        reports = {}
        i = 0
        rid = count = None
        while i < len(d):
            prefix = d[i]
            size = prefix & 0x3
            size = 4 if size == 3 else size
            data = d[i + 1:i + 1 + size]
            tag = prefix & 0xFC
            val = sum(b << (8 * n) for n, b in enumerate(data))
            if tag == 0x84:
                rid = val
            elif tag == 0x94:
                count = val
            elif tag in (0x80, 0x90, 0xB0):
                reports[(tag, rid)] = count
            i += 1 + size
        e = self.env
        self.assertEqual(reports[(0x80, e["VK_RID_EVENT"])], e["VK_EVENT_LEN"])
        self.assertEqual(reports[(0x90, e["VK_RID_HEARTBEAT"])], e["VK_HEARTBEAT_LEN"])
        self.assertEqual(reports[(0x90, e["VK_RID_SEND_COMBO"])], e["VK_SEND_COMBO_LEN"])
        self.assertEqual(reports[(0xB0, e["VK_RID_CONFIG"])], e["VK_CONFIG_LEN"])
        self.assertEqual(reports[(0xB0, e["VK_RID_INFO"])], e["VK_INFO_LEN"])
        # Event report plus its ID must fit the 8-byte interrupt endpoint.
        self.assertLessEqual(1 + e["VK_EVENT_LEN"], 8)


if __name__ == "__main__":
    unittest.main()
