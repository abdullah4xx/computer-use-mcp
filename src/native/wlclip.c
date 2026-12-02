// Small Wayland clipboard writer used for file URIs and other exact MIME data.
// Usage:
//   wlclip [--primary] MIME_TYPE   (data is read from stdin, selection is held)
//   wlclip --clear                 (unset the clipboard and exit)
// It uses ext-data-control-v1, the same protocol wl-copy uses on wlroots.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wayland-client.h>

#include "../../protocol/ext-data-control-v1-client.h"

#define MAX_DATA (16u * 1024u * 1024u)

static struct wl_display *display;
static struct ext_data_control_manager_v1 *manager;
static struct wl_seat *seat;
static struct ext_data_control_source_v1 *source;
static struct ext_data_control_device_v1 *device;
static char *data;
static size_t data_len;
static const char *mime;
static int primary;
static int cancelled;

static void on_signal(int signum) {
  (void)signum;
  _exit(0); // Detached helper: exiting releases the selection.
}

static int fail(const char *message) {
  fprintf(stderr, "%s\n", message);
  return -1;
}

static void registry_global(void *data_ptr, struct wl_registry *registry, uint32_t name,
                            const char *interface, uint32_t version) {
  (void)data_ptr;
  if (strcmp(interface, "ext_data_control_manager_v1") == 0 && !manager) {
    manager = wl_registry_bind(registry, name, &ext_data_control_manager_v1_interface, 1);
  } else if (strcmp(interface, "wl_seat") == 0 && !seat) {
    uint32_t bind_version = version < 9 ? version : 9u;
    seat = wl_registry_bind(registry, name, &wl_seat_interface, bind_version);
  }
}

static void registry_remove(void *data_ptr, struct wl_registry *registry, uint32_t name) {
  (void)data_ptr; (void)registry; (void)name;
}

static const struct wl_registry_listener registry_listener = { registry_global, registry_remove };

static void source_send(void *data_ptr, struct ext_data_control_source_v1 *source_ptr,
                        const char *requested_mime, int32_t fd) {
  (void)data_ptr; (void)source_ptr; (void)requested_mime;
  size_t offset = 0;
  while (offset < data_len) {
    ssize_t written = write(fd, data + offset, data_len - offset);
    if (written < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (written == 0) break;
    offset += (size_t)written;
  }
  close(fd);
}

static void source_cancelled(void *data_ptr, struct ext_data_control_source_v1 *source_ptr) {
  (void)data_ptr; (void)source_ptr;
  cancelled = 1;
}

static const struct ext_data_control_source_v1_listener source_listener = {
  source_send, source_cancelled
};

static void device_data_offer(void *data_ptr, struct ext_data_control_device_v1 *device_ptr,
                              struct ext_data_control_offer_v1 *offer) {
  (void)data_ptr; (void)device_ptr;
  ext_data_control_offer_v1_destroy(offer);
}

static void device_selection(void *data_ptr, struct ext_data_control_device_v1 *device_ptr,
                             struct ext_data_control_offer_v1 *offer) {
  (void)data_ptr; (void)device_ptr;
  if (offer) ext_data_control_offer_v1_destroy(offer);
}

static void device_primary_selection(void *data_ptr, struct ext_data_control_device_v1 *device_ptr,
                                     struct ext_data_control_offer_v1 *offer) {
  (void)data_ptr; (void)device_ptr;
  if (offer) ext_data_control_offer_v1_destroy(offer);
}

static void device_finished(void *data_ptr, struct ext_data_control_device_v1 *device_ptr) {
  (void)data_ptr; (void)device_ptr;
  cancelled = 1;
}

static const struct ext_data_control_device_v1_listener device_listener = {
  device_data_offer, device_selection, device_finished, device_primary_selection
};

static int read_stdin(void) {
  size_t capacity = 8192;
  data = malloc(capacity);
  if (!data) return fail("could not allocate clipboard buffer");
  data_len = 0;
  for (;;) {
    if (data_len == capacity) {
      if (capacity >= MAX_DATA) return fail("clipboard data exceeds 16 MiB");
      size_t next = capacity * 2;
      if (next > MAX_DATA) next = MAX_DATA;
      char *grown = realloc(data, next);
      if (!grown) return fail("could not grow clipboard buffer");
      data = grown;
      capacity = next;
    }
    ssize_t n = read(STDIN_FILENO, data + data_len, capacity - data_len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return fail("could not read clipboard data");
    }
    if (n == 0) break;
    data_len += (size_t)n;
  }
  return 0;
}

int main(int argc, char **argv) {
  signal(SIGTERM, on_signal);
  signal(SIGINT, on_signal);
  signal(SIGHUP, on_signal);

  int clear = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--clear") == 0) clear = 1;
    else if (strcmp(argv[i], "--primary") == 0) primary = 1;
    else mime = argv[i];
  }
  if (!clear && !mime) return fail("usage: wlclip [--primary] MIME_TYPE | --clear");

  display = wl_display_connect(NULL);
  if (!display) return fail("could not connect to Wayland display");
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  wl_display_roundtrip(display);
  if (!manager || !seat) return fail("ext_data_control_manager_v1 or wl_seat not available");

  device = ext_data_control_manager_v1_get_data_device(manager, seat);
  if (!device) return fail("could not create data device");
  ext_data_control_device_v1_add_listener(device, &device_listener, NULL);

  if (clear) {
    ext_data_control_device_v1_set_selection(device, NULL);
    if (primary) ext_data_control_device_v1_set_primary_selection(device, NULL);
    wl_display_roundtrip(display);
    return 0;
  }

  if (read_stdin() != 0) return 1;
  source = ext_data_control_manager_v1_create_data_source(manager);
  if (!source) return fail("could not create data source");
  ext_data_control_source_v1_add_listener(source, &source_listener, NULL);
  ext_data_control_source_v1_offer(source, mime);
  if (primary) ext_data_control_device_v1_set_primary_selection(device, source);
  else ext_data_control_device_v1_set_selection(device, source);
  wl_display_flush(display);

  // Stay alive so the selection remains valid until another client replaces it.
  while (!cancelled) {
    if (wl_display_dispatch(display) < 0) break;
  }

  ext_data_control_source_v1_destroy(source);
  ext_data_control_device_v1_destroy(device);
  ext_data_control_manager_v1_destroy(manager);
  wl_registry_destroy(registry);
  wl_display_disconnect(display);
  free(data);
  return 0;
}
