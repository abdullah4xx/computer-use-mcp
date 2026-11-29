// Minimal Wayland virtual-input client used by the computer-use MCP server.
// It reads commands from stdin so a whole gesture can share one virtual device:
//   move X Y WIDTH HEIGHT   absolute pointer motion in compositor coordinates
//   motion DX DY            relative pointer motion
//   button CODE STATE       BTN code (272 left, 273 right, 274 middle), 1=down 0=up
//   axis AXIS STEPS         scroll; AXIS 0=vertical, 1=horizontal
//   sleep MS                pause between events
//   reset                   start an absolute schedule at the current time
//   at MS                   run the next event at MS ms on that schedule
//   time MS                 stamp the next event at offset MS from reset (F2)
//   axis_stop AXIS          end a scroll batch once, after all notches (F3)
//   sync                    reply "ok" after all preceding events (drift checks)
//   release                 release every mouse button (abort path)
// Absolute `at` times avoid accumulating sleep drift; if a chunk runs late,
// later events fire immediately instead of delaying the whole gesture.
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>

#include "../../protocol/wlr-virtual-pointer-unstable-v1-client.h"

static struct wl_display *g_display;
static struct zwlr_virtual_pointer_manager_v1 *g_manager;
static struct zwlr_virtual_pointer_v1 *g_pointer;
static struct wl_seat *g_seat;
static uint32_t g_base_ms = 0;
static uint32_t g_at_ms = 0;
static int g_at_set = 0;
static int g_base_set = 0;
/** F2: when set, use the planned schedule time rather than the send time. */
static uint32_t g_stamp_ms = 0;
static int g_stamp_set = 0;
static uint32_t g_last_ms = 0;

static uint32_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint32_t)((uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1'000'000);
}

static void registry_global(void *data, struct wl_registry *registry, uint32_t name,
                            const char *interface, uint32_t version) {
  (void)data;
  if (strcmp(interface, "zwlr_virtual_pointer_manager_v1") == 0 && !g_manager) {
    uint32_t bind_version = version < 2 ? version : 2u;
    g_manager = wl_registry_bind(registry, name, &zwlr_virtual_pointer_manager_v1_interface,
                                 bind_version);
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

/** Wait (in 1ms slices) until the absolute schedule reaches the deadline. */
static void wait_until(uint32_t target) {
  while ((int32_t)(target - now_ms()) > 0) {
    struct timespec ts = { 0, 1'000'000L };
    nanosleep(&ts, NULL);
  }
}

/** Wait for the planned time, then choose the monotonic event timestamp. */
static uint32_t event_time(void) {
  uint32_t wall = now_ms();
  if (g_at_set) {
    uint32_t target = g_base_set ? g_base_ms + g_at_ms : wall + g_at_ms;
    wait_until(target);
    g_at_set = 0;
    wall = now_ms();
  }
  uint32_t stamp = g_stamp_set
    ? (g_base_set ? g_base_ms + g_stamp_ms : wall + g_stamp_ms)
    : wall;
  g_stamp_set = 0;
  // Timestamps must be monotonic and never in the future, even when a batch is late.
  if ((int32_t)(stamp - wall) > 0) stamp = wall;
  if ((int32_t)(stamp - g_last_ms) < 0) stamp = g_last_ms;
  g_last_ms = stamp;
  return stamp;
}

static void release_buttons(void) {
  for (uint32_t code = 272; code <= 274; code++) {
    zwlr_virtual_pointer_v1_button(g_pointer, now_ms(), code, 0);
    zwlr_virtual_pointer_v1_frame(g_pointer);
  }
  wl_display_flush(g_display);
}

static void on_term(int signum) {
  (void)signum;
  release_buttons();
  _exit(0);
}

static int handle(const char *line) {
  char buf[512];
  char *save = NULL;
  snprintf(buf, sizeof(buf), "%s", line);
  char *op = strtok_r(buf, " \t\r\n", &save);
  if (!op || op[0] == '#') return 0;

  if (strcmp(op, "move") == 0) {
    char *xs = strtok_r(NULL, " \t", &save);
    char *ys = strtok_r(NULL, " \t", &save);
    char *ws = strtok_r(NULL, " \t", &save);
    char *hs = strtok_r(NULL, " \t", &save);
    if (!xs || !ys || !ws || !hs) return fail("move needs x y width height");
    uint32_t x = (uint32_t)strtoul(xs, NULL, 10);
    uint32_t y = (uint32_t)strtoul(ys, NULL, 10);
    uint32_t w = (uint32_t)strtoul(ws, NULL, 10);
    uint32_t h = (uint32_t)strtoul(hs, NULL, 10);
    if (!w || !h) return fail("move extent must be positive");
    uint32_t time = event_time();
    zwlr_virtual_pointer_v1_motion_absolute(g_pointer, time, x, y, w, h);
    zwlr_virtual_pointer_v1_frame(g_pointer);
  } else if (strcmp(op, "motion") == 0) {
    char *dxs = strtok_r(NULL, " \t", &save);
    char *dys = strtok_r(NULL, " \t", &save);
    if (!dxs || !dys) return fail("motion needs dx dy");
    uint32_t time = event_time();
    zwlr_virtual_pointer_v1_motion(g_pointer, time,
                                   wl_fixed_from_double(strtod(dxs, NULL)),
                                   wl_fixed_from_double(strtod(dys, NULL)));
    zwlr_virtual_pointer_v1_frame(g_pointer);
  } else if (strcmp(op, "button") == 0) {
    char *bs = strtok_r(NULL, " \t", &save);
    char *ss = strtok_r(NULL, " \t", &save);
    if (!bs || !ss) return fail("button needs code state");
    uint32_t button = (uint32_t)strtoul(bs, NULL, 10);
    uint32_t state = (uint32_t)strtoul(ss, NULL, 10);
    uint32_t time = event_time();
    zwlr_virtual_pointer_v1_button(g_pointer, time, button, state);
    zwlr_virtual_pointer_v1_frame(g_pointer);
  } else if (strcmp(op, "axis") == 0) {
    char *as = strtok_r(NULL, " \t", &save);
    char *ns = strtok_r(NULL, " \t", &save);
    if (!as || !ns) return fail("axis needs axis steps");
    uint32_t axis = (uint32_t)strtoul(as, NULL, 10);
    int steps = (int)strtol(ns, NULL, 10);
    if (axis > 1) return fail("axis must be 0 (vertical) or 1 (horizontal)");
    uint32_t time = event_time();
    // F3: one wheel notch is discrete 1 and value 15.0, not a synthetic repeat.
    wl_fixed_t value = wl_fixed_from_double(steps * 15.0);
    zwlr_virtual_pointer_v1_axis_source(g_pointer, 0); // wheel
    zwlr_virtual_pointer_v1_axis(g_pointer, time, axis, value);
    zwlr_virtual_pointer_v1_axis_discrete(g_pointer, time, axis, value, steps);
    zwlr_virtual_pointer_v1_frame(g_pointer);
  } else if (strcmp(op, "sleep") == 0) {
    char *ms = strtok_r(NULL, " \t", &save);
    if (!ms) return fail("sleep needs milliseconds");
    long milliseconds = strtol(ms, NULL, 10);
    if (milliseconds < 0 || milliseconds > 30000) return fail("invalid sleep duration");
    struct timespec ts = { milliseconds / 1000, (milliseconds % 1000) * 1'000'000L };
    nanosleep(&ts, NULL);
  } else if (strcmp(op, "reset") == 0) {
    g_base_ms = now_ms();
    g_base_set = 1;
    g_at_set = 0;
    g_stamp_set = 0;
  } else if (strcmp(op, "at") == 0) {
    char *ms = strtok_r(NULL, " \t", &save);
    if (!ms) return fail("at needs milliseconds");
    long value = strtol(ms, NULL, 10);
    if (value < 0 || value > 30000) return fail("invalid at duration");
    g_at_ms = (uint32_t)value;
    g_at_set = 1;
  } else if (strcmp(op, "time") == 0) {
    char *ms = strtok_r(NULL, " \t", &save);
    if (!ms) return fail("time needs milliseconds");
    long value = strtol(ms, NULL, 10);
    if (value < 0 || value > 3600000) return fail("invalid time stamp");
    g_stamp_ms = (uint32_t)value;
    g_stamp_set = 1;
  } else if (strcmp(op, "axis_stop") == 0) {
    char *as = strtok_r(NULL, " \t", &save);
    if (!as) return fail("axis_stop needs axis");
    uint32_t axis = (uint32_t)strtoul(as, NULL, 10);
    if (axis > 1) return fail("axis must be 0 (vertical) or 1 (horizontal)");
    uint32_t time = event_time();
    zwlr_virtual_pointer_v1_axis_stop(g_pointer, time, axis);
  } else if (strcmp(op, "sync") == 0) {
    wl_display_flush(g_display);
    printf("ok\n");
    fflush(stdout);
  } else if (strcmp(op, "release") == 0) {
    release_buttons();
  } else {
    fprintf(stderr, "unknown command: %s\n", op);
    return -1;
  }
  return 0;
}

int main(void) {
  signal(SIGTERM, on_term);
  signal(SIGINT, on_term);
  g_display = wl_display_connect(NULL);
  if (!g_display) return fail("could not connect to Wayland display");

  struct wl_registry *registry = wl_display_get_registry(g_display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(g_display);
  wl_display_roundtrip(g_display); // resolve objects bound during the first pass

  if (!g_manager) return fail("zwlr_virtual_pointer_manager_v1 not available");
  g_pointer = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(g_manager, g_seat);
  if (!g_pointer) return fail("could not create virtual pointer");
  wl_display_roundtrip(g_display);

  char line[512];
  while (fgets(line, sizeof(line), stdin)) {
    if (handle(line) != 0) return 1;
    // Schedule times are meaningless if events stay in the client buffer.
    wl_display_flush(g_display);
  }

  if (wl_display_roundtrip(g_display) < 0) return fail("Wayland display error");
  zwlr_virtual_pointer_v1_destroy(g_pointer);
  zwlr_virtual_pointer_manager_v1_destroy(g_manager);
  wl_registry_destroy(registry);
  wl_display_disconnect(g_display);
  return 0;
}
