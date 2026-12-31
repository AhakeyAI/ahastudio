all : build

TARGET := voice-key
TARGET_MCU := CH32X035
TARGET_MCU_PACKAGE := CH32X035F8U6

# ch32fun is pinned in scripts/fetch-ch32fun.sh; `make deps` fetches it into .deps/.
CH32FUN ?= $(CURDIR)/.deps/ch32fun/ch32fun
ADDITIONAL_C_FILES := $(CH32FUN)/../extralibs/fsusb.c button.c

ifneq ($(MAKECMDGOALS),deps)
ifneq ($(MAKECMDGOALS),test)
include $(CH32FUN)/ch32fun.mk
endif
endif

.PHONY : deps test

deps :
	./scripts/fetch-ch32fun.sh

test :
	$(CC) -Wall -Wextra -Werror -std=c11 -o .test_button tests/test_button.c button.c
	./.test_button
	python3 -m unittest discover -s tests -p "test_*.py"

# Extra warnings for our own sources only (ch32fun's fsusb.c is not -Wextra clean).
voice-key.elf : CFLAGS += -Wall
.PHONY : lint
lint :
	$(PREFIX)-gcc $(CFLAGS) -Wall -Wextra -Werror -fsyntax-only voice-key.c button.c

flash : cv_flash
clean : cv_clean
	rm -f .test_button
