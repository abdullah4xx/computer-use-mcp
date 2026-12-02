#define _GNU_SOURCE
// Minimal Wayland virtual-keyboard client used by the computer-use MCP server.
// Reads commands from stdin so a gesture can share one virtual keyboard:
//   down KEYNAME   press a key (KEY_V, KEY_ENTER, KEY_LEFTCTRL, ...)
//   up KEYNAME     release a key
//   tap KEYNAME    press and release with a short gap
//   sleep MS       pause between events
//   reset          start an absolute timestamp schedule at the current time
//   time MS        stamp the next key event at offset MS from reset (F2)
#include <ctype.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/mman.h>
#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>

#include "../../protocol/virtual-keyboard-unstable-v1-client.h"

static struct wl_display *g_display;
static struct wl_seat *g_seat;
static struct zwp_virtual_keyboard_manager_v1 *g_manager;
static struct zwp_virtual_keyboard_v1 *g_keyboard;
static struct xkb_context *g_ctx;
static struct xkb_keymap *g_keymap;
static uint32_t g_mods;
static xkb_keycode_t g_held[128];
static size_t g_held_count;
/** F2: planned timestamp offset for the next key event. */
static uint32_t g_base_ms = 0;
static uint32_t g_stamp_ms = 0;
static int g_base_set = 0;
static int g_stamp_set = 0;
static uint32_t g_last_ms = 0;

static uint32_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint32_t)((uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1'000'000);
}

/** Planned timestamps keep the human rhythm even if Node sends a batch late. */
static uint32_t event_time(void) {
  uint32_t wall = now_ms();
  uint32_t stamp = g_stamp_set
    ? (g_base_set ? g_base_ms + g_stamp_ms : wall + g_stamp_ms)
    : wall;
  g_stamp_set = 0;
  if ((int32_t)(stamp - wall) > 0) stamp = wall; // never in the future
  if ((int32_t)(stamp - g_last_ms) < 0) stamp = g_last_ms; // never decreasing
  g_last_ms = stamp;
  return stamp;
}

static void registry_global(void *data, struct wl_registry *registry, uint32_t name,
                            const char *interface, uint32_t version) {
  (void)data;
  if (strcmp(interface, "zwp_virtual_keyboard_manager_v1") == 0 && !g_manager) {
    g_manager = wl_registry_bind(registry, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
  } else if (strcmp(interface, "wl_seat") == 0 && !g_seat) {
    uint32_t bind_version = version < 9 ? version : 9u;
    g_seat = wl_registry_bind(registry, name, &wl_seat_interface, bind_version);
  }
}

static void registry_remove(void *data, struct wl_registry *registry, uint32_t name) {
  (void)data; (void)registry; (void)name;
}

static const struct wl_registry_listener registry_listener = { registry_global, registry_remove };

static int fail(const char *message) {
  fprintf(stderr, "%s\n", message);
  return -1;
}

static int install_keymap(void) {
  g_ctx = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
  if (!g_ctx) return fail("could not create xkb context");
  g_keymap = xkb_keymap_new_from_names(g_ctx, NULL, XKB_KEYMAP_COMPILE_NO_FLAGS);
  if (!g_keymap) return fail("could not compile xkb keymap");
  char *text = xkb_keymap_get_as_string(g_keymap, XKB_KEYMAP_FORMAT_TEXT_V1);
  if (!text) return fail("could not serialize xkb keymap");
  size_t size = strlen(text) + 1;
  int fd = memfd_create("computer-use-keymap", MFD_CLOEXEC);
  if (fd < 0) {
    free(text);
    return fail("could not create keymap memfd");
  }
  ssize_t written = write(fd, text, size);
  free(text);
  if (written != (ssize_t)size) {
    close(fd);
    return fail("could not write keymap memfd");
  }
  if (lseek(fd, 0, SEEK_SET) < 0) {
    close(fd);
    return fail("could not rewind keymap memfd");
  }
  zwp_virtual_keyboard_v1_keymap(g_keyboard, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, (uint32_t)(size - 1));
  close(fd);
  return 0;
}

static const char *keysym_name_for(const char *name) {
  static char buf[64];
  const char *p = name ? name : "";
  if (strncmp(p, "KEY_", 4) == 0) p += 4;
  static const struct { const char *evdev; const char *xkb; } map[] = {
    { "ENTER", "Return" }, { "RETURN", "Return" }, { "ESC", "Escape" }, { "ESCAPE", "Escape" },
    { "BACKSPACE", "BackSpace" }, { "TAB", "Tab" }, { "SPACE", "space" },
    { "MINUS", "minus" }, { "EQUAL", "equal" }, { "LEFTBRACE", "braceleft" },
    { "RIGHTBRACE", "braceright" }, { "BACKSLASH", "backslash" }, { "SEMICOLON", "semicolon" },
    { "APOSTROPHE", "apostrophe" }, { "GRAVE", "grave" }, { "COMMA", "comma" },
    { "DOT", "period" }, { "SLASH", "slash" }, { "CAPSLOCK", "Caps_Lock" },
    { "NUMLOCK", "Num_Lock" }, { "SCROLLLOCK", "Scroll_Lock" },
    { "LEFTSHIFT", "Shift_L" }, { "RIGHTSHIFT", "Shift_R" },
    { "LEFTCTRL", "Control_L" }, { "RIGHTCTRL", "Control_R" },
    { "LEFTALT", "Alt_L" }, { "RIGHTALT", "Alt_R" },
    { "LEFTMETA", "Super_L" }, { "RIGHTMETA", "Super_R" },
    { "UP", "Up" }, { "DOWN", "Down" }, { "LEFT", "Left" }, { "RIGHT", "Right" },
    { "HOME", "Home" }, { "END", "End" }, { "PAGEUP", "Page_Up" }, { "PAGEDOWN", "Page_Down" },
    { "INSERT", "Insert" }, { "DELETE", "Delete" }, { "PLUS", "plus" }, { "LESS", "less" },
    { "GREATER", "greater" }, { "QUESTION", "question" }, { "EXCLAM", "exclam" },
    { "AT", "at" }, { "HASH", "numbersign" }, { "DOLLAR", "dollar" }, { "PERCENT", "percent" },
    { "AMPERSAND", "ampersand" }, { "ASTERISK", "asterisk" }, { "PARENLEFT", "parenleft" },
    { "PARENRIGHT", "parenright" }, { "UNDERSCORE", "underscore" }, { "BAR", "bar" },
    { "COLON", "colon" }, { "QUOTEDBL", "quotedbl" }, { "TILDE", "asciitilde" },
    { "PRINT", "Print" }, { "PAUSE", "Pause" }, { "MENU", "Menu" },
  };
  for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); i++) {
    if (strcmp(p, map[i].evdev) == 0) return map[i].xkb;
  }
  if (strlen(p) == 1 && p[0] >= 'A' && p[0] <= 'Z') {
    buf[0] = (char)tolower((unsigned char)p[0]);
    buf[1] = '\0';
    return buf;
  }
  return p;
}

static xkb_keycode_t keycode_for(const char *name) {
  xkb_keysym_t wanted = xkb_keysym_from_name(keysym_name_for(name), XKB_KEYSYM_CASE_INSENSITIVE);
  if (!wanted) return 0;
  xkb_keycode_t min = xkb_keymap_min_keycode(g_keymap);
  xkb_keycode_t max = xkb_keymap_max_keycode(g_keymap);
  for (xkb_keycode_t kc = min; kc <= max; kc++) {
    for (int level = 0; level < 4; level++) {
      const xkb_keysym_t *syms = NULL;
      int n = xkb_keymap_key_get_syms_by_level(g_keymap, kc, 0, level, &syms);
      if (n > 0 && syms && syms[0] == wanted) {
        // Wayland virtual-keyboard `key` values are evdev keycodes;
        // xkbcommon keycodes are evdev + 8 (XKB_KEYCODE_OFFSET).
        return kc >= 8 ? kc - 8 : kc;
      }
    }
  }
  return 0;
}

static uint32_t mod_bit_for_keycode(xkb_keycode_t kc) {
  static const struct { const char *name; uint32_t bit; } mods[] = {
    { "KEY_LEFTSHIFT", 1u << 0 }, { "KEY_RIGHTSHIFT", 1u << 0 },
    { "KEY_CAPSLOCK", 1u << 1 },
    { "KEY_LEFTCTRL", 1u << 2 }, { "KEY_RIGHTCTRL", 1u << 2 },
    { "KEY_LEFTALT", 1u << 3 }, { "KEY_RIGHTALT", 1u << 3 },
    { "KEY_LEFTMETA", 1u << 6 }, { "KEY_RIGHTMETA", 1u << 6 },
  };
  for (size_t i = 0; i < sizeof(mods) / sizeof(mods[0]); i++) {
    if (keycode_for(mods[i].name) == kc) return mods[i].bit;
  }
  return 0;
}

static void recompute_mods(void) {
  uint32_t mask = 0;
  for (size_t i = 0; i < g_held_count; i++) mask |= mod_bit_for_keycode(g_held[i]);
  g_mods = mask;
  zwp_virtual_keyboard_v1_modifiers(g_keyboard, mask, 0, 0, 0);
}

static void remove_held(xkb_keycode_t kc) {
  for (size_t i = 0; i < g_held_count; i++) {
    if (g_held[i] == kc) {
      for (size_t j = i; j + 1 < g_held_count; j++) g_held[j] = g_held[j + 1];
      g_held_count--;
      return;
    }
  }
}

static int key_event(const char *name, uint32_t state) {
  xkb_keycode_t kc = keycode_for(name);
  if (!kc) {
    fprintf(stderr, "unknown key: %s\n", name ? name : "(null)");
    return -1;
  }
  zwp_virtual_keyboard_v1_key(g_keyboard, event_time(), kc, state);
  if (state == 1) {
    if (g_held_count < sizeof(g_held) / sizeof(g_held[0])) g_held[g_held_count++] = kc;
  } else {
    remove_held(kc);
  }
  recompute_mods();
  return 0;
}

static int handle(const char *line) {
  char buf[512];
  char *save = NULL;
  snprintf(buf, sizeof(buf), "%s", line);
  char *op = strtok_r(buf, " \t\r\n", &save);
  if (!op || op[0] == '#') return 0;

  if (strcmp(op, "down") == 0 || strcmp(op, "up") == 0) {
    char *name = strtok_r(NULL, " \t\r\n", &save);
    if (!name) return fail("down/up needs a key name");
    return key_event(name, strcmp(op, "down") == 0 ? 1 : 0);
  }
  if (strcmp(op, "tap") == 0) {
    char *name = strtok_r(NULL, " \t\r\n", &save);
    if (!name) return fail("tap needs a key name");
    if (key_event(name, 1) != 0) return -1;
    struct timespec ts = { 0, 12'000'000L };
    nanosleep(&ts, NULL);
    return key_event(name, 0);
  }
  if (strcmp(op, "release") == 0) {
    xkb_keycode_t held[128];
    size_t count = g_held_count;
    memcpy(held, g_held, count * sizeof(held[0]));
    for (size_t i = 0; i < count; i++) {
      zwp_virtual_keyboard_v1_key(g_keyboard, event_time(), held[i], 0);
    }
    g_held_count = 0;
    recompute_mods();
    return 0;
  }
  if (strcmp(op, "sync") == 0) {
    wl_display_flush(g_display);
    printf("ok\n");
    fflush(stdout);
    return 0;
  }
  if (strcmp(op, "reset") == 0) {
    g_base_ms = now_ms();
    g_base_set = 1;
    g_stamp_set = 0;
    return 0;
  }
  if (strcmp(op, "time") == 0) {
    char *ms = strtok_r(NULL, " \t\r\n", &save);
    if (!ms) return fail("time needs milliseconds");
    long value = strtol(ms, NULL, 10);
    if (value < 0 || value > 3600000) return fail("invalid time stamp");
    g_stamp_ms = (uint32_t)value;
    g_stamp_set = 1;
    return 0;
  }
  if (strcmp(op, "sleep") == 0) {
    char *ms = strtok_r(NULL, " \t\r\n", &save);
    if (!ms) return fail("sleep needs milliseconds");
    long milliseconds = strtol(ms, NULL, 10);
    if (milliseconds < 0 || milliseconds > 30000) return fail("invalid sleep duration");
    struct timespec ts = { milliseconds / 1000, (milliseconds % 1000) * 1'000'000L };
    nanosleep(&ts, NULL);
    return 0;
  }
  fprintf(stderr, "unknown command: %s\n", op);
  return -1;
}

int main(void) {
  g_display = wl_display_connect(NULL);
  if (!g_display) return fail("could not connect to Wayland display");

  struct wl_registry *registry = wl_display_get_registry(g_display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(g_display);
  wl_display_roundtrip(g_display);

  if (!g_manager) return fail("zwp_virtual_keyboard_manager_v1 not available");
  if (!g_seat) return fail("wl_seat not available");
  g_keyboard = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(g_manager, g_seat);
  if (!g_keyboard) return fail("could not create virtual keyboard");
  wl_display_roundtrip(g_display);

  if (install_keymap() != 0) return 1;
  wl_display_roundtrip(g_display);
  zwp_virtual_keyboard_v1_modifiers(g_keyboard, 0, 0, 0, 0);
  wl_display_flush(g_display);
  // Give the compositor time to send the keyboard `enter` event for the focused
  // surface before the first key event; without this, keys can be dropped.
  struct timespec settle = { 0, 120'000'000L };
  nanosleep(&settle, NULL);

  char line[512];
  while (fgets(line, sizeof(line), stdin)) {
    if (handle(line) != 0) return 1;
    wl_display_flush(g_display);
  }

  if (wl_display_roundtrip(g_display) < 0) return fail("Wayland display error");
  zwp_virtual_keyboard_v1_destroy(g_keyboard);
  zwp_virtual_keyboard_manager_v1_destroy(g_manager);
  wl_registry_destroy(registry);
  if (g_keymap) xkb_keymap_unref(g_keymap);
  if (g_ctx) xkb_context_unref(g_ctx);
  wl_display_disconnect(g_display);
  return 0;
}
