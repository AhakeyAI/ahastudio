// Debounce + gesture detection for a single active-low key. Hardware independent.
#ifndef VK_BUTTON_H
#define VK_BUTTON_H

#include <stdint.h>

typedef struct {
	uint8_t debounce_ms;
	uint16_t double_window_ms; // 0 disables double-click detection
	uint16_t hold_threshold_ms;
} vk_timing_t;

typedef enum {
	VK_BTN_IDLE,
	VK_BTN_PRESSED,
	VK_BTN_HOLDING,
	VK_BTN_WAIT_SECOND,
	VK_BTN_SECOND_PRESS, // second press of a double click; consumed, no further gestures
} vk_btn_state_t;

typedef struct {
	uint8_t raw;
	uint32_t raw_since;
	uint8_t stable;     // debounced level, 1 = pressed
	vk_btn_state_t state;
	uint32_t t_press;
	uint32_t t_release;
} vk_button_t;

// Called for every event; `pressed` is the debounced level after the event.
typedef void (*vk_emit_fn)(void *ctx, uint8_t event, uint8_t pressed, uint32_t now_ms);

void vk_button_init(vk_button_t *b);
void vk_button_update(vk_button_t *b, const vk_timing_t *t, uint8_t raw_pressed, uint32_t now_ms,
                      vk_emit_fn emit, void *ctx);

#endif
