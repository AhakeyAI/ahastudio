// Voice Key firmware for CH32X035F8U6 (hardware/voice-key v0.1).
//
// Vendor HID interface: button events in, heartbeat / combo / config from the host.
// Keyboard interface:   sends shortcut combos (assistant wake key, Win+H, ...),
//                       on host request or on its own when no host app is running.
#include <stdio.h>
#include <string.h>

#include "ch32fun.h"
#include "fsusb.h"

#include "button.h"
#include "protocol.h"

#define KEY_PIN PA0 // active low, internal pull-up

struct vk_serial_descriptor vk_serial_string;

static vk_config_t cfg;
static vk_button_t button;
static uint32_t now_ms;

static const vk_config_t default_config = {
	.version = VK_CONFIG_VERSION,
	.combo = {
		{VK_MOD_LSHIFT, VK_KEY_Y}, // 0: Intel Cherry AI default wake key
		{VK_MOD_LGUI, VK_KEY_H},   // 1: Windows voice typing
		{0, 0},
		{0, 0},
	},
	.fallback_click = 0,
	.fallback_double = 1,
	.fallback_hold = 0,
	.debounce_ms = 8,
	.double_window_10ms = 25,
	.hold_threshold_10ms = 30,
};

/* ---------- Host presence ---------- */

static uint8_t heartbeat_seen;
static uint32_t last_heartbeat_ms;

static int host_alive(void)
{
	return heartbeat_seen && (uint32_t)(now_ms - last_heartbeat_ms) < VK_HOST_TIMEOUT_MS;
}

/* ---------- Event queue (vendor IN endpoint) ---------- */

typedef struct {
	uint8_t state, event, seq;
	uint32_t t;
} vk_event_t;

#define EVENT_QUEUE_LEN 16
static vk_event_t event_queue[EVENT_QUEUE_LEN];
static uint8_t event_head, event_tail, event_seq;

static void push_event(uint8_t event, uint8_t pressed, uint32_t t)
{
	uint8_t next = (uint8_t)((event_head + 1) % EVENT_QUEUE_LEN);
	if (next == event_tail)
		event_tail = (uint8_t)((event_tail + 1) % EVENT_QUEUE_LEN); // drop the oldest
	event_queue[event_head] = (vk_event_t){pressed, event, event_seq++, t};
	event_head = next;
}

static void pump_events(void)
{
	if (event_tail == event_head)
		return;
	uint8_t *buf = USBFS_GetEPBufferIfAvailable(VK_EP_VENDOR_IN);
	if (!buf)
		return;
	const vk_event_t *e = &event_queue[event_tail];
	buf[0] = VK_RID_EVENT;
	buf[1] = e->state;
	buf[2] = e->event;
	buf[3] = e->seq;
	buf[4] = (uint8_t)e->t;
	buf[5] = (uint8_t)(e->t >> 8);
	buf[6] = (uint8_t)(e->t >> 16);
	buf[7] = (uint8_t)(e->t >> 24);
	USBFS_SendEndpoint(VK_EP_VENDOR_IN, 1 + VK_EVENT_LEN);
	event_tail = (uint8_t)((event_tail + 1) % EVENT_QUEUE_LEN);
}

/* ---------- Keyboard combos (keyboard IN endpoint) ---------- */

#define COMBO_QUEUE_LEN 4
static uint8_t combo_queue[COMBO_QUEUE_LEN];
static uint8_t combo_head, combo_tail;
// Each combo is sent as three reports: modifiers, modifiers + key, all released.
static uint8_t combo_phase;
static uint8_t combo_mod, combo_key;

static void queue_combo(uint8_t slot)
{
	if (slot >= VK_COMBO_SLOTS || cfg.combo[slot][1] == 0)
		return;
	uint8_t next = (uint8_t)((combo_head + 1) % COMBO_QUEUE_LEN);
	if (next == combo_tail)
		return;
	combo_queue[combo_head] = slot;
	combo_head = next;
}

static void pump_combos(void)
{
	if (combo_phase == 0) {
		if (combo_tail == combo_head)
			return;
		uint8_t slot = combo_queue[combo_tail];
		combo_tail = (uint8_t)((combo_tail + 1) % COMBO_QUEUE_LEN);
		combo_mod = cfg.combo[slot][0];
		combo_key = cfg.combo[slot][1];
		combo_phase = combo_mod ? 1 : 2;
	}
	uint8_t *buf = USBFS_GetEPBufferIfAvailable(VK_EP_KEYBOARD_IN);
	if (!buf)
		return;
	memset(buf, 0, 8);
	if (combo_phase == 1) {
		buf[0] = combo_mod;
		combo_phase = 2;
	} else if (combo_phase == 2) {
		buf[0] = combo_mod;
		buf[2] = combo_key;
		combo_phase = 3;
	} else {
		combo_phase = 0;
	}
	USBFS_SendEndpoint(VK_EP_KEYBOARD_IN, 8);
}

/* ---------- Button ---------- */

static void on_button_event(void *ctx, uint8_t event, uint8_t pressed, uint32_t t)
{
	(void)ctx;
	push_event(event, pressed, t);
	if (!host_alive()) {
		if (event == VK_EV_CLICK)
			queue_combo(cfg.fallback_click);
		else if (event == VK_EV_DOUBLE)
			queue_combo(cfg.fallback_double);
		else if (event == VK_EV_HOLD_START)
			queue_combo(cfg.fallback_hold);
	}
	printf("ev %u pressed %u t %lu host %d\n", event, pressed, (unsigned long)t, host_alive());
}

static vk_timing_t timing_from_config(void)
{
	return (vk_timing_t){
		.debounce_ms = cfg.debounce_ms,
		.double_window_ms = (uint16_t)(cfg.double_window_10ms * 10),
		.hold_threshold_ms = (uint16_t)(cfg.hold_threshold_10ms * 10),
	};
}

static int config_valid(const vk_config_t *c)
{
	if (c->version != VK_CONFIG_VERSION)
		return 0;
	if (c->debounce_ms < 2 || c->debounce_ms > 50)
		return 0;
	if (c->hold_threshold_10ms < 10)
		return 0;
	const uint8_t fb[3] = {c->fallback_click, c->fallback_double, c->fallback_hold};
	for (int i = 0; i < 3; i++)
		if (fb[i] != VK_SLOT_NONE && fb[i] >= VK_COMBO_SLOTS)
			return 0;
	return 1;
}

/* ---------- Host commands (filled in the USB interrupt, handled in the main loop) ---------- */

typedef struct {
	uint8_t id;
	uint8_t data[VK_CONFIG_LEN];
} vk_command_t;

#define CMD_QUEUE_LEN 4
static vk_command_t cmd_queue[CMD_QUEUE_LEN];
static volatile uint8_t cmd_head, cmd_tail;

static uint8_t rx_buf[64] __attribute__((aligned(4)));
static uint8_t tx_buf[64] __attribute__((aligned(4)));
static volatile uint8_t rx_iface, rx_type, rx_len;

#define HID_REPORT_TYPE_OUTPUT  2
#define HID_REPORT_TYPE_FEATURE 3

int HandleHidUserSetReportSetup(struct _USBState *ctx, tusb_control_request_t *req)
{
	if (req->wLength > sizeof(rx_buf))
		return -1;
	rx_iface = (uint8_t)req->wIndex;
	rx_type = (uint8_t)(req->wValue >> 8);
	rx_len = (uint8_t)req->wLength;
	ctx->pCtrlPayloadPtr = rx_buf;
	return req->wLength;
}

void HandleHidUserReportOutComplete(struct _USBState *ctx)
{
	(void)ctx;
	// Keyboard LED reports land here too and are ignored.
	if (rx_iface != VK_IFACE_VENDOR || rx_len < 2)
		return;
	uint8_t id = rx_buf[0];
	int ok = (rx_type == HID_REPORT_TYPE_OUTPUT && (id == VK_RID_HEARTBEAT || id == VK_RID_SEND_COMBO)) ||
	         (rx_type == HID_REPORT_TYPE_FEATURE && id == VK_RID_CONFIG && rx_len >= 1 + VK_CONFIG_LEN);
	uint8_t next = (uint8_t)((cmd_head + 1) % CMD_QUEUE_LEN);
	if (!ok || next == cmd_tail)
		return;
	cmd_queue[cmd_head].id = id;
	memcpy(cmd_queue[cmd_head].data, rx_buf + 1, VK_CONFIG_LEN);
	cmd_head = next;
}

int HandleHidUserGetReportSetup(struct _USBState *ctx, tusb_control_request_t *req)
{
	uint8_t id = (uint8_t)req->wValue;
	int len = 0;
	if ((uint8_t)req->wIndex != VK_IFACE_VENDOR)
		return 0;
	tx_buf[0] = id;
	if (id == VK_RID_CONFIG) {
		memcpy(tx_buf + 1, &cfg, VK_CONFIG_LEN);
		len = 1 + VK_CONFIG_LEN;
	} else if (id == VK_RID_INFO) {
		tx_buf[1] = VK_PROTO_VERSION;
		tx_buf[2] = VK_FW_MAJOR;
		tx_buf[3] = VK_FW_MINOR;
		tx_buf[4] = VK_FW_PATCH;
		tx_buf[5] = VK_HW_REV;
		tx_buf[6] = host_alive() ? VK_INFO_HOST_ALIVE : 0;
		tx_buf[7] = 0;
		len = 1 + VK_INFO_LEN;
	} else {
		return 0;
	}
	if (len > req->wLength)
		len = req->wLength;
	ctx->pCtrlPayloadPtr = tx_buf;
	return len;
}

void HandleHidUserReportDataOut(struct _USBState *ctx, uint8_t *data, int len)
{
	(void)ctx;
	(void)data;
	(void)len;
}

int HandleHidUserReportDataIn(struct _USBState *ctx, uint8_t *data, int len)
{
	(void)ctx;
	(void)data;
	return len;
}

static vk_timing_t timing;

static void handle_commands(void)
{
	while (cmd_tail != cmd_head) {
		vk_command_t *c = &cmd_queue[cmd_tail];
		if (c->id == VK_RID_HEARTBEAT) {
			heartbeat_seen = 1;
			last_heartbeat_ms = now_ms;
		} else if (c->id == VK_RID_SEND_COMBO) {
			queue_combo(c->data[0]);
		} else if (c->id == VK_RID_CONFIG) {
			vk_config_t next;
			memcpy(&next, c->data, VK_CONFIG_LEN);
			if (config_valid(&next)) {
				cfg = next;
				timing = timing_from_config();
				printf("config updated\n");
			}
		}
		cmd_tail = (uint8_t)((cmd_tail + 1) % CMD_QUEUE_LEN);
	}
}

/* ---------- Boot ---------- */

static void fill_serial_from_uid(void)
{
	static const char hex[] = "0123456789ABCDEF";
	uint32_t uid[2] = {ESIG->UID0, ESIG->UID1};
	vk_serial_string.bLength = sizeof(vk_serial_string);
	vk_serial_string.bDescriptorType = 3;
	for (int i = 0; i < 16; i++) {
		uint32_t word = uid[i / 8];
		vk_serial_string.wString[i] = (uint16_t)hex[(word >> (28 - 4 * (i % 8))) & 0xF];
	}
}

int main(void)
{
	SystemInit();
	funGpioInitAll();

	funPinMode(KEY_PIN, GPIO_CFGLR_IN_PUPD);
	funDigitalWrite(KEY_PIN, FUN_HIGH); // select pull-up

	cfg = default_config;
	timing = timing_from_config();
	vk_button_init(&button);
	fill_serial_from_uid();

	USBFSSetup();
	printf("voice-key fw %d.%d.%d\n", VK_FW_MAJOR, VK_FW_MINOR, VK_FW_PATCH);

	uint32_t last_tick = funSysTick32();
	for (;;) {
		uint32_t tick = funSysTick32();
		uint32_t elapsed = (uint32_t)(tick - last_tick) / DELAY_MS_TIME;
		if (elapsed) {
			last_tick += elapsed * DELAY_MS_TIME;
			now_ms += elapsed;
			vk_button_update(&button, &timing, !funDigitalRead(KEY_PIN), now_ms, on_button_event, 0);
		}
		handle_commands();
		pump_events();
		pump_combos();
	}
}
