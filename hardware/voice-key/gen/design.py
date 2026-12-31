"""Single source of truth for the Voice Key v0.1 button board.

The schematic, PCB and fabrication outputs are all generated from this file,
so the three can never drift apart.
"""

PROJECT = "voice-key"
TITLE = "Voice Key v0.1"
REVISION = "0.1"
DATE = "2026-12-14"
COMPANY = "AhaStudio"

BOARD_W = 14.0
BOARD_H = 16.0
BOARD_CORNER_R = 0.8

FP_QFN20 = "Package_DFN_QFN:WQFN-20-1EP_3x3mm_P0.4mm_EP1.7x1.7mm"
FP_SOT23_5 = "Package_TO_SOT_SMD:SOT-23-5"
FP_SOT23_6 = "Package_TO_SOT_SMD:SOT-23-6"
FP_SOD523 = "Diode_SMD:D_SOD-523"
FP_0402C = "Capacitor_SMD:C_0402_1005Metric"
FP_0603C = "Capacitor_SMD:C_0603_1608Metric"
FP_0402R = "Resistor_SMD:R_0402_1005Metric"
FP_SH4 = "Connector_JST:JST_SH_SM04B-SRSS-TB_1x04-1MP_P1.00mm_Horizontal"
FP_SH2 = "Connector_JST:JST_SH_SM02B-SRSS-TB_1x02-1MP_P1.00mm_Horizontal"
FP_B3U = "Button_Switch_SMD:SW_SPST_B3U-1000P"
FP_SJ2 = "Jumper:SolderJumper-2_P1.3mm_Open_Pad1.0x1.5mm"
FP_TP = "TestPoint:TestPoint_Pad_D1.0mm"

NC = None  # pin intentionally left unconnected (gets a no-connect flag)

# Each part:
#   ref, lib (symbol lib_id), value, fp (footprint), lcsc, mpn,
#   pins {pin number: net or NC},
#   sch (x, y) in mm on the A4 sheet,
#   pcb (x, y, rotation_deg, side) relative to the board's top-left corner,
#   bom (include in the JLCPCB assembly BOM, default True).
PARTS = [
    dict(
        ref="U1", lib="voice-key:CH32X035F8U6", value="CH32X035F8U6", fp=FP_QFN20,
        lcsc="C42442062", mpn="CH32X035F8U6",
        pins={
            "1": "+3V3", "21": "GND",
            "17": "USB_DM", "18": "USB_DP",
            "2": "KEY", "3": NC, "4": NC, "5": NC,
            "14": "SWDIO", "16": "SWCLK",
            "6": NC, "7": NC, "8": NC, "9": NC, "10": NC, "11": NC,
            "12": NC, "13": NC, "15": NC, "19": NC, "20": NC,
        },
        sch=(175.26, 99.06), pcb=(4.2, 12.95, 0, "F"),
    ),
    dict(
        ref="U2", lib="Regulator_Linear:ME6211C33M5", value="ME6211C33M5G-N", fp=FP_SOT23_5,
        lcsc="C82942", mpn="ME6211C33M5G-N",
        pins={"1": "+5V", "2": "GND", "3": "+5V", "4": NC, "5": "+3V3"},
        sch=(96.52, 45.72), pcb=(12.15, 2.4, 90, "F"),
    ),
    dict(
        ref="D1", lib="Power_Protection:USBLC6-2SC6", value="USBLC6-2SC6", fp=FP_SOT23_6,
        lcsc="C7519", mpn="USBLC6-2SC6",
        pins={"1": "USB_DM", "6": "USB_DM", "3": "USB_DP", "4": "USB_DP", "2": "GND", "5": "+5V"},
        sch=(60.96, 96.52), pcb=(4.3, 8.6, 270, "F"),
    ),
    dict(
        ref="D2", lib="Diode:ESD5Zxx", value="ESD5Z5.0T1G", fp=FP_SOD523,
        lcsc="C82044", mpn="ESD5Z5.0T1G",
        pins={"1": "KEY_EXT", "2": "GND"},
        sch=(76.2, 162.56), pcb=(7.3, 7.8, 90, "F"),
    ),
    dict(
        ref="C1", lib="Device:C_Small", value="4.7uF", fp=FP_0603C,
        lcsc="C19666", mpn="CL10A475KO8NNNC",
        pins={"1": "+5V", "2": "GND"},
        sch=(68.58, 50.8), pcb=(9.3, 4.2, 90, "F"),
    ),
    dict(
        ref="C2", lib="Device:C_Small", value="1uF", fp=FP_0402C,
        lcsc="C52923", mpn="CL05A105KA5NQNC",
        pins={"1": "+3V3", "2": "GND"},
        sch=(121.92, 50.8), pcb=(9.3, 1.6, 90, "F"),
    ),
    dict(
        ref="C3", lib="Device:C_Small", value="100nF", fp=FP_0402C,
        lcsc="C1525", mpn="CL05B104KO5NNNC",
        pins={"1": "+3V3", "2": "GND"},
        sch=(139.7, 104.14), pcb=(1.25, 11.4, 90, "F"),
    ),
    dict(
        ref="R3", lib="Device:R_Small", value="10k", fp=FP_0402R,
        lcsc="C25744", mpn="0402WGF1002TCE",
        pins={"1": "USB_DP", "2": "BOOT_PU"},
        sch=(139.7, 127.0), pcb=(1.3, 8.6, 90, "F"),
    ),
    dict(
        ref="R4", lib="Device:R_Small", value="100R", fp=FP_0402R,
        lcsc="C25076", mpn="0402WGF1000TCE",
        pins={"1": "KEY_EXT", "2": "KEY"},
        sch=(58.42, 154.94), pcb=(7.2, 10.5, 270, "F"),
    ),
    dict(
        ref="J1", lib="Connector_Generic_MountingPin:Conn_01x04_MountingPin", value="SM04B-SRSS-TB",
        fp=FP_SH4, lcsc="C160404", mpn="SM04B-SRSS-TB(LF)(SN)",
        pins={"1": "+5V", "2": "USB_DM", "3": "USB_DP", "4": "GND", "MP": "GND"},
        sch=(27.94, 48.26), pcb=(4.3, 3.1, 180, "F"),
    ),
    dict(
        ref="J2", lib="Connector_Generic_MountingPin:Conn_01x02_MountingPin", value="SM02B-SRSS-TB",
        fp=FP_SH2, lcsc="C160402", mpn="SM02B-SRSS-TB(LF)(SN)",
        pins={"1": "KEY_EXT", "2": "GND", "MP": "GND"},
        sch=(27.94, 154.94), pcb=(11.0, 12.9, 0, "F"),
    ),
    dict(
        ref="SW1", lib="Switch:SW_Push", value="B3U-1000P", fp=FP_B3U,
        lcsc="C231329", mpn="B3U-1000P",
        pins={"1": "KEY_EXT", "2": "GND"},
        sch=(111.76, 162.56), pcb=(11.3, 7.8, 0, "F"),
    ),
    dict(
        ref="JP1", lib="Jumper:SolderJumper_2_Open", value="BOOT", fp=FP_SJ2,
        lcsc="", mpn="",
        pins={"1": "BOOT_PU", "2": "+3V3"},
        sch=(154.94, 134.62), pcb=(1.6, 6.6, 0, "B"), bom=False,
    ),
    # Test points on the back side, next to the pins they probe.
    dict(ref="TP1", lib="Connector:TestPoint", value="3V3", fp=FP_TP, lcsc="", mpn="",
         pins={"1": "+3V3"}, sch=(238.76, 40.64), pcb=(1.4, 15.0, 0, "B"), bom=False),
    dict(ref="TP2", lib="Connector:TestPoint", value="GND", fp=FP_TP, lcsc="", mpn="",
         pins={"1": "GND"}, sch=(238.76, 55.88), pcb=(3.4, 15.0, 0, "B"), bom=False),
    dict(ref="TP3", lib="Connector:TestPoint", value="DIO", fp=FP_TP, lcsc="", mpn="",
         pins={"1": "SWDIO"}, sch=(238.76, 71.12), pcb=(7.2, 13.2, 0, "B"), bom=False),
    dict(ref="TP4", lib="Connector:TestPoint", value="CLK", fp=FP_TP, lcsc="", mpn="",
         pins={"1": "SWCLK"}, sch=(238.76, 86.36), pcb=(6.6, 9.6, 0, "B"), bom=False),
    dict(ref="TP5", lib="Connector:TestPoint", value="5V", fp=FP_TP, lcsc="", mpn="",
         pins={"1": "+5V"}, sch=(238.76, 101.6), pcb=(9.4, 14.9, 0, "B"), bom=False),
]

# Power flags tell ERC which nets are driven by off-sheet sources.
POWER_FLAGS = [
    dict(ref="#FLG01", net="+5V", sch=(68.58, 33.02)),
    dict(ref="#FLG02", net="GND", sch=(40.64, 68.58)),
]

NOTES = [
    ((20.32, 175.26), "J1 pin order matches USB-A pins 1-4 (VBUS, D-, D+, GND)."),
    ((20.32, 179.07), "Close JP1 before power-up to enter the CH32X035 USB ISP bootloader (PC17 pulled high)."),
    ((20.32, 182.88), "SW1 is an on-board test key in parallel with the membrane on J2."),
    ((20.32, 186.69), "USB PHY runs in 3.3 V mode with the internal 1.5k D+ pull-up; no crystal, no external pull-up."),
    ((20.32, 190.5), "Debug output goes over the SWDIO single-wire link (WCH-LinkE), so no UART pins are used."),
]

HEADINGS = [
    ((20.32, 25.4), "POWER: USB 5 V -> 3.3 V LDO"),
    ((20.32, 81.28), "USB: ESD array"),
    ((127.0, 73.66), "MCU: CH32X035F8U6 (QFN-20)"),
    ((20.32, 142.24), "KEY INPUT: membrane on J2 + on-board test key"),
    ((223.52, 27.94), "TEST POINTS (bottom side)"),
]

# Hand-placed copper routed before the autorouter runs, then locked.
# Board-relative coordinates in mm; ("via", net, (x, y)) or ("track", net, width, layer, [points]).
PREROUTES = [
    # USB D- : J1.2 -> D1.1, flow-through D1.1 -> D1.6 (internally bonded), D1.6 -> U1.17
    ("track", "USB_DM", 0.2, "F", [(4.8, 5.1), (4.8, 6.0), (5.25, 6.45), (5.25, 7.46)]),
    ("track", "USB_DM", 0.2, "F", [(5.25, 7.46), (5.25, 9.74)]),
    ("track", "USB_DM", 0.15, "F", [(5.25, 9.74), (5.25, 10.15), (4.6, 10.8), (4.6, 11.5)]),
    # USB D+ : J1.3 -> D1.3 -> D1.4 -> U1.18
    ("track", "USB_DP", 0.2, "F", [(3.8, 5.1), (3.8, 6.0), (3.35, 6.45), (3.35, 7.46)]),
    ("track", "USB_DP", 0.2, "F", [(3.35, 7.46), (3.35, 9.74)]),
    ("track", "USB_DP", 0.15, "F", [(3.35, 9.74), (3.35, 10.15), (4.2, 11.0), (4.2, 11.5)]),
    # D1 GND escapes upward, VBUS escapes through the middle of the package
    ("track", "GND", 0.25, "F", [(4.3, 7.46), (4.3, 6.55)]),
    ("via", "GND", (4.3, 6.55)),
    ("track", "+5V", 0.25, "F", [(4.3, 9.74), (4.3, 8.6)]),
    ("via", "+5V", (4.3, 8.6)),
    # MCU VDD to its decoupling capacitor
    ("track", "+3V3", 0.2, "F", [(2.75, 12.15), (2.2, 12.15), (1.93, 11.88), (1.25, 11.88)]),
]

USB_NETS = {"USB_DM", "USB_DP"}
POWER_NETS = {"+5V", "+3V3", "GND"}
