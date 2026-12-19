#include "button.h"
#include "protocol.h"

void vk_button_init(vk_button_t *b)
{
	b->raw = 0;
	b->raw_since = 0;
	b->stable = 0;
	b->state = VK_BTN_IDLE;
	b->t_press = 0;
	b->t_release = 0;
}

static void on_press(vk_button_t *b, uint32_t now, vk_emit_fn emit, void *ctx)
{
	emit(ctx, VK_EV_DOWN, 1, now);
	if (b->state == VK_BTN_WAIT_SECOND) {
		emit(ctx, VK_EV_DOUBLE, 1, now);
		b->state = VK_BTN_SECOND_PRESS;
	} else {
		b->state = VK_BTN_PRESSED;
		b->t_press = now;
	}
}

static void on_release(vk_button_t *b, const vk_timing_t *t, uint32_t now, vk_emit_fn emit, void *ctx)
{
	emit(ctx, VK_EV_UP, 0, now);
	switch (b->state) {
	case VK_BTN_PRESSED:
		if (t->double_window_ms == 0) {
			emit(ctx, VK_EV_CLICK, 0, now);
			b->state = VK_BTN_IDLE;
		} else {
			b->state = VK_BTN_WAIT_SECOND;
			b->t_release = now;
		}
		break;
	case VK_BTN_HOLDING:
		emit(ctx, VK_EV_HOLD_END, 0, now);
		b->state = VK_BTN_IDLE;
		break;
	default:
		b->state = VK_BTN_IDLE;
		break;
	}
}

void vk_button_update(vk_button_t *b, const vk_timing_t *t, uint8_t raw_pressed, uint32_t now,
                      vk_emit_fn emit, void *ctx)
{
	raw_pressed = raw_pressed ? 1 : 0;
	if (raw_pressed != b->raw) {
		b->raw = raw_pressed;
		b->raw_since = now;
	}
	if (b->raw != b->stable && (uint32_t)(now - b->raw_since) >= t->debounce_ms) {
		b->stable = b->raw;
		if (b->stable)
			on_press(b, now, emit, ctx);
		else
			on_release(b, t, now, emit, ctx);
	}

	if (b->state == VK_BTN_PRESSED && (uint32_t)(now - b->t_press) >= t->hold_threshold_ms) {
		emit(ctx, VK_EV_HOLD_START, 1, now);
		b->state = VK_BTN_HOLDING;
	} else if (b->state == VK_BTN_WAIT_SECOND && (uint32_t)(now - b->t_release) >= t->double_window_ms) {
		emit(ctx, VK_EV_CLICK, 0, now);
		b->state = VK_BTN_IDLE;
	}
}
