#ifndef _FUNCONFIG_H
#define _FUNCONFIG_H

// Debug printf goes over the SWIO single-wire link (WCH-LinkE / minichlink -T).
#define FUNCONF_USE_DEBUGPRINTF     1
// Keep printf from stalling the main loop when no debugger is attached.
#define FUNCONF_DEBUGPRINTF_TIMEOUT 0x800
#define FUNCONF_ENABLE_HPE          0
#define FUNCONF_SYSTICK_USE_HCLK    1
#define FUNCONF_USE_HSI             1
// The board feeds VDD from a 3.3 V LDO, so the USB PHY runs in 3.3 V mode.
#define FUNCONF_USE_5V_VDD          0

#endif
