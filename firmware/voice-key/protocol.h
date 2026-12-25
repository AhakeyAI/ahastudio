// Voice Key host <-> device protocol (vendor HID interface).
// Every report starts with its report ID byte; lengths below exclude the ID.
#ifndef VK_PROTOCOL_H
#define VK_PROTOCOL_H

#define VK_PROTO_VERSION   1
#define VK_FW_MAJOR        0
#define VK_FW_MINOR        1
#define VK_FW_PATCH        0
#define VK_HW_REV          1

// Interface numbers in the configuration descriptor.
#define VK_IFACE_VENDOR    0
#define VK_IFACE_KEYBOARD  1

// Vendor interface report IDs.
#define VK_RID_EVENT       0x01  // Input,   7 bytes: state, event, seq, t_ms (u32 LE)
#define VK_RID_HEARTBEAT   0x03  // Output,  2 bytes: counter, host flags
#define VK_RID_CONFIG      0x04  // Feature, 15 bytes: see vk_config_t
#define VK_RID_INFO        0x05  // Feature, 7 bytes: proto, fw major/minor/patch, hw rev, flags, reserved
#define VK_RID_SEND_COMBO  0x07  // Output,  2 bytes: combo slot, reserved

#define VK_EVENT_LEN       7
#define VK_HEARTBEAT_LEN   2
#define VK_CONFIG_LEN      15
#define VK_INFO_LEN        7
#define VK_SEND_COMBO_LEN  2

// Button events.
#define VK_EV_DOWN         1
#define VK_EV_UP           2
#define VK_EV_CLICK        3
#define VK_EV_DOUBLE       4
#define VK_EV_HOLD_START   5
#define VK_EV_HOLD_END     6

// Info flags.
#define VK_INFO_HOST_ALIVE 0x01

#define VK_COMBO_SLOTS     4
#define VK_SLOT_NONE       0xFF

// Without a heartbeat for this long the device assumes no host app is running
// and maps gestures to keyboard combos on its own.
#define VK_HOST_TIMEOUT_MS 3000

// HID keyboard modifier bits and the usages used by the defaults.
#define VK_MOD_LCTRL       0x01
#define VK_MOD_LSHIFT      0x02
#define VK_MOD_LALT        0x04
#define VK_MOD_LGUI        0x08
#define VK_KEY_H           0x0B
#define VK_KEY_Y           0x1C
#define VK_KEY_F13         0x68

#define VK_CONFIG_VERSION  1

// Feature report 0x04 payload, byte for byte.
typedef struct {
	unsigned char version;
	unsigned char combo[VK_COMBO_SLOTS][2]; // {modifiers, keycode}; keycode 0 = empty slot
	unsigned char fallback_click;            // slot index or VK_SLOT_NONE
	unsigned char fallback_double;
	unsigned char fallback_hold;
	unsigned char debounce_ms;
	unsigned char double_window_10ms;        // 0 disables double-click detection
	unsigned char hold_threshold_10ms;
} vk_config_t;

_Static_assert(sizeof(vk_config_t) == VK_CONFIG_LEN, "vk_config_t must match the config report");

#endif
