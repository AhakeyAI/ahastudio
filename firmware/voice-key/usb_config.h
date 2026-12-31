#ifndef _USB_CONFIG_H
#define _USB_CONFIG_H

#include "funconfig.h"
#include "ch32fun.h"
#include "protocol.h"

#define FUSB_BUFFERS_NUMBER   3 // EP0 + EP1 IN + EP2 IN
#define FUSB_EP1_MODE         USBFS_EP_MODE_TX
#define FUSB_EP2_MODE         USBFS_EP_MODE_TX
#define FUSB_SUPPORTS_SLEEP   0
#define FUSB_HID_INTERFACES   2
#define FUSB_CURSED_TURBO_DMA 0
#define FUSB_HID_USER_REPORTS 1
#define FUSB_IO_PROFILE       0 // must stay 0: profiling toggles PA0, which is the key input
#define FUSB_USE_HPE          FUNCONF_ENABLE_HPE
#define FUSB_USER_HANDLERS    0
#define FUSB_USE_DMA7_COPY    0
#define FUSB_VDD_5V           FUNCONF_USE_5V_VDD
#define FUSB_FROM_RAM         0

#include "usb_defines.h"

// pid.codes test VID/PID. Replace with an assigned pair before shipping.
#define FUSB_USB_VID 0x1209
#define FUSB_USB_PID 0x0001
#define FUSB_USB_REV ((VK_FW_MAJOR << 8) | (VK_FW_MINOR << 4) | VK_FW_PATCH)
#define FUSB_STR_MANUFACTURER u"AhaStudio"
#define FUSB_STR_PRODUCT      u"Voice Key"

#define VK_EP_VENDOR_IN   1
#define VK_EP_KEYBOARD_IN 2

static const uint8_t device_descriptor[] = {
	18, 1,                  // bLength, DEVICE
	0x00, 0x02,             // bcdUSB 2.00
	0x00, 0x00, 0x00,       // class/subclass/protocol defined per interface
	64,                     // bMaxPacketSize0
	(uint8_t)(FUSB_USB_VID), (uint8_t)(FUSB_USB_VID >> 8),
	(uint8_t)(FUSB_USB_PID), (uint8_t)(FUSB_USB_PID >> 8),
	(uint8_t)(FUSB_USB_REV), (uint8_t)(FUSB_USB_REV >> 8),
	1, 2, 3,                // manufacturer, product, serial string indices
	1,                      // bNumConfigurations
};

// Interface 0: vendor-defined collection. Windows does not open these
// exclusively, so a normal user-mode app can read events and send commands.
static const uint8_t VendorRepDesc[] = {
	0x06, 0x00, 0xFF,       // Usage Page (Vendor 0xFF00)
	0x09, 0x01,             // Usage (0x01)
	0xA1, 0x01,             // Collection (Application)
	0x15, 0x00,             //   Logical Minimum (0)
	0x26, 0xFF, 0x00,       //   Logical Maximum (255)
	0x75, 0x08,             //   Report Size (8)
	0x85, VK_RID_EVENT,     //   Report ID
	0x95, VK_EVENT_LEN,     //   Report Count
	0x09, 0x01,             //   Usage
	0x81, 0x02,             //   Input (Data, Var, Abs)
	0x85, VK_RID_HEARTBEAT,
	0x95, VK_HEARTBEAT_LEN,
	0x09, 0x03,
	0x91, 0x02,             //   Output (Data, Var, Abs)
	0x85, VK_RID_SEND_COMBO,
	0x95, VK_SEND_COMBO_LEN,
	0x09, 0x07,
	0x91, 0x02,             //   Output
	0x85, VK_RID_CONFIG,
	0x95, VK_CONFIG_LEN,
	0x09, 0x04,
	0xB1, 0x02,             //   Feature (Data, Var, Abs)
	0x85, VK_RID_INFO,
	0x95, VK_INFO_LEN,
	0x09, 0x05,
	0xB1, 0x02,             //   Feature
	0xC0,                   // End Collection
};

// Interface 1: standard boot keyboard, used only to send shortcut combos.
static const uint8_t KeyboardRepDesc[] = {
	0x05, 0x01,             // Usage Page (Generic Desktop)
	0x09, 0x06,             // Usage (Keyboard)
	0xA1, 0x01,             // Collection (Application)
	0x05, 0x07,             //   Usage Page (Keyboard/Keypad)
	0x19, 0xE0, 0x29, 0xE7, //   Usage Min/Max (modifiers)
	0x15, 0x00, 0x25, 0x01, //   Logical Min/Max (0..1)
	0x75, 0x01, 0x95, 0x08, //   8 x 1 bit
	0x81, 0x02,             //   Input (Data, Var, Abs)
	0x75, 0x08, 0x95, 0x01, //   1 x 8 bit
	0x81, 0x01,             //   Input (Const) reserved byte
	0x05, 0x08,             //   Usage Page (LEDs)
	0x19, 0x01, 0x29, 0x05, //   Usage Min/Max
	0x75, 0x01, 0x95, 0x05, //   5 x 1 bit
	0x91, 0x02,             //   Output (Data, Var, Abs)
	0x75, 0x03, 0x95, 0x01, //   1 x 3 bit
	0x91, 0x01,             //   Output (Const) padding
	0x05, 0x07,             //   Usage Page (Keyboard/Keypad)
	0x19, 0x00, 0x29, 0xFF, //   Usage Min/Max (0..255)
	0x15, 0x00, 0x26, 0xFF, 0x00,
	0x75, 0x08, 0x95, 0x06, //   6 x 8 bit
	0x81, 0x00,             //   Input (Data, Array)
	0xC0,                   // End Collection
};

#define VK_CONFIG_TOTAL_LEN (9 + 9 + 9 + 7 + 9 + 9 + 7)

static const uint8_t config_descriptor[] = {
	9, 2, VK_CONFIG_TOTAL_LEN, 0x00, // CONFIGURATION, wTotalLength
	2,                      // bNumInterfaces
	1,                      // bConfigurationValue
	0,                      // iConfiguration
	0x80,                   // bmAttributes: bus powered
	25,                     // bMaxPower: 50 mA

	// Interface 0: vendor HID
	9, 4, VK_IFACE_VENDOR, 0, 1, 0x03, 0x00, 0x00, 0,
	9, 0x21, 0x11, 0x01, 0x00, 1, 0x22, sizeof(VendorRepDesc), 0x00,
	7, 5, 0x80 | VK_EP_VENDOR_IN, 0x03, 8, 0x00, 1,      // interrupt IN, 8 bytes, 1 ms

	// Interface 1: boot keyboard
	9, 4, VK_IFACE_KEYBOARD, 0, 1, 0x03, 0x01, 0x01, 0,
	9, 0x21, 0x11, 0x01, 0x00, 1, 0x22, sizeof(KeyboardRepDesc), 0x00,
	7, 5, 0x80 | VK_EP_KEYBOARD_IN, 0x03, 8, 0x00, 10,  // interrupt IN, 8 bytes, 10 ms
};

#define VK_HID_DESC_OFFSET_VENDOR   18
#define VK_HID_DESC_OFFSET_KEYBOARD 43

struct usb_string_descriptor_struct {
	uint8_t bLength;
	uint8_t bDescriptorType;
	uint16_t wString[];
};

static const struct usb_string_descriptor_struct string0 __attribute__((section(".rodata"))) = {4, 3, {0x0409}};
static const struct usb_string_descriptor_struct string1 __attribute__((section(".rodata"))) = {
	sizeof(FUSB_STR_MANUFACTURER), 3, FUSB_STR_MANUFACTURER};
static const struct usb_string_descriptor_struct string2 __attribute__((section(".rodata"))) = {
	sizeof(FUSB_STR_PRODUCT), 3, FUSB_STR_PRODUCT};

// Serial number: 16 hex digits of the chip UID, filled in at boot by main.c.
struct vk_serial_descriptor {
	uint8_t bLength;
	uint8_t bDescriptorType;
	uint16_t wString[16];
};
extern struct vk_serial_descriptor vk_serial_string;

static const struct descriptor_list_struct {
	uint32_t lIndexValue;
	const uint8_t *addr;
	uint8_t length;
} descriptor_list[] = {
	{0x00000100, device_descriptor, sizeof(device_descriptor)},
	{0x00000200, config_descriptor, sizeof(config_descriptor)},
	{0x00002200, VendorRepDesc, sizeof(VendorRepDesc)},
	{0x00012200, KeyboardRepDesc, sizeof(KeyboardRepDesc)},
	{0x00002100, config_descriptor + VK_HID_DESC_OFFSET_VENDOR, 9},
	{0x00012100, config_descriptor + VK_HID_DESC_OFFSET_KEYBOARD, 9},
	{0x00000300, (const uint8_t *)&string0, 4},
	{0x04090301, (const uint8_t *)&string1, sizeof(FUSB_STR_MANUFACTURER)},
	{0x04090302, (const uint8_t *)&string2, sizeof(FUSB_STR_PRODUCT)},
	{0x04090303, (const uint8_t *)&vk_serial_string, sizeof(struct vk_serial_descriptor)},
};
#define DESCRIPTOR_LIST_ENTRIES ((sizeof(descriptor_list)) / (sizeof(struct descriptor_list_struct)))

#endif
