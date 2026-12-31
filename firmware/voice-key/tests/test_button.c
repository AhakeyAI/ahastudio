// Host-side tests for button.c: `make test`.
#include <stdio.h>
#include <string.h>

#include "../button.h"
#include "../protocol.h"

typedef struct {
	uint8_t events[64];
	uint32_t times[64];
	int n;
} log_t;

static void record(void *ctx, uint8_t event, uint8_t pressed, uint32_t now)
{
	(void)pressed;
	log_t *l = ctx;
	if (l->n < 64) {
		l->events[l->n] = event;
		l->times[l->n] = now;
		l->n++;
	}
}

static const vk_timing_t T = {.debounce_ms = 8, .double_window_ms = 250, .hold_threshold_ms = 300};

// Drive the button with a level pattern: segments of (level, duration_ms), sampled every 1 ms.
static void drive(vk_button_t *b, const vk_timing_t *t, log_t *l, uint32_t *now, const int *seg, int nseg)
{
	for (int i = 0; i < nseg; i += 2)
		for (int k = 0; k < seg[i + 1]; k++, (*now)++)
			vk_button_update(b, t, (uint8_t)seg[i], *now, record, l);
}

static int failures;

static void expect(const char *name, const log_t *l, const uint8_t *want, int nwant)
{
	int ok = l->n == nwant && memcmp(l->events, want, (size_t)nwant) == 0;
	if (!ok) {
		failures++;
		printf("FAIL %s: got", name);
		for (int i = 0; i < l->n; i++)
			printf(" %d@%u", l->events[i], l->times[i]);
		printf("\n");
	} else {
		printf("ok   %s\n", name);
	}
}

static void run(const char *name, const vk_timing_t *t, const int *seg, int nseg, const uint8_t *want, int nwant)
{
	vk_button_t b;
	log_t l = {0};
	uint32_t now = 1000;
	vk_button_init(&b);
	drive(&b, t, &l, &now, seg, nseg);
	expect(name, &l, want, nwant);
}

int main(void)
{
	{
		const int seg[] = {0, 20, 1, 80, 0, 400};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_CLICK};
		run("single click", &T, seg, 6, want, 3);
	}
	{
		const int seg[] = {0, 20, 1, 80, 0, 100, 1, 80, 0, 400};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_DOWN, VK_EV_DOUBLE, VK_EV_UP};
		run("double click", &T, seg, 10, want, 5);
	}
	{
		const int seg[] = {0, 20, 1, 600, 0, 400};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_HOLD_START, VK_EV_UP, VK_EV_HOLD_END};
		run("hold", &T, seg, 6, want, 4);
	}
	{
		// Chatter shorter than the debounce time must not produce events.
		const int seg[] = {0, 20, 1, 3, 0, 3, 1, 2, 0, 400};
		run("bounce rejected", &T, seg, 10, NULL, 0);
	}
	{
		// Contact bounce at press and release still yields exactly one click.
		const int seg[] = {0, 20, 1, 2, 0, 1, 1, 100, 0, 2, 1, 1, 0, 400};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_CLICK};
		run("bouncy click", &T, seg, 14, want, 3);
	}
	{
		// Second press after the double-click window counts as two clicks.
		const int seg[] = {0, 20, 1, 80, 0, 300, 1, 80, 0, 400};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_CLICK, VK_EV_DOWN, VK_EV_UP, VK_EV_CLICK};
		run("two slow clicks", &T, seg, 10, want, 6);
	}
	{
		// Holding the second press of a double click does not start a hold.
		const int seg[] = {0, 20, 1, 80, 0, 100, 1, 800, 0, 400};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_DOWN, VK_EV_DOUBLE, VK_EV_UP};
		run("double then hold", &T, seg, 10, want, 5);
	}
	{
		const vk_timing_t no_double = {.debounce_ms = 8, .double_window_ms = 0, .hold_threshold_ms = 300};
		const int seg[] = {0, 20, 1, 80, 0, 50};
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_CLICK};
		run("click without double window", &no_double, seg, 6, want, 3);
	}
	{
		// Timestamps: DOWN fires one debounce period after the edge.
		vk_button_t b;
		log_t l = {0};
		uint32_t now = 0xFFFFFF00u; // also exercises 32-bit wrap-around
		vk_button_init(&b);
		const int seg[] = {0, 20, 1, 50, 0, 400};
		drive(&b, &T, &l, &now, seg, 6);
		const uint8_t want[] = {VK_EV_DOWN, VK_EV_UP, VK_EV_CLICK};
		expect("wrap-around", &l, want, 3);
		if (l.n == 3 && (uint32_t)(l.times[0] - 0xFFFFFF00u) != 20u + T.debounce_ms) {
			failures++;
			printf("FAIL down latency: %u\n", (uint32_t)(l.times[0] - 0xFFFFFF00u));
		}
	}

	printf(failures ? "%d FAILED\n" : "all passed\n", failures);
	return failures ? 1 : 0;
}
