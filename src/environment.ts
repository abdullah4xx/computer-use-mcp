/**
 * Restore session variables that MCP hosts often strip from the stdio child environment.
 * This makes hyprctl, D-Bus, Wayland, Xwayland and PipeWire work regardless of the host.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = process.env;
const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;

if (!env.XDG_RUNTIME_DIR && existsSync(runtimeDir)) env.XDG_RUNTIME_DIR = runtimeDir;
if (!env.DBUS_SESSION_BUS_ADDRESS && existsSync(join(runtimeDir, "bus"))) {
  env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(runtimeDir, "bus")}`;
}
if (!env.WAYLAND_DISPLAY) {
  const found = existsSync(runtimeDir)
    ? readdirSync(runtimeDir).find((name) => name.startsWith("wayland-") && !name.endsWith(".lock"))
    : undefined;
  if (found) env.WAYLAND_DISPLAY = found;
}
if (!env.DISPLAY) {
  const sockets = existsSync("/tmp/.X11-unix") ? readdirSync("/tmp/.X11-unix").filter((s) => /^X\d+$/.test(s)) : [];
  if (sockets.length) env.DISPLAY = `:${sockets[0]!.slice(1)}`;
  else if (existsSync(join(runtimeDir, "wayland-1"))) env.DISPLAY = ":1";
}
if (!env.HYPRLAND_INSTANCE_SIGNATURE) {
  const hyprRoot = join(runtimeDir, "hypr");
  const found = existsSync(hyprRoot)
    ? readdirSync(hyprRoot)
        .filter((name) => existsSync(join(hyprRoot, name, ".socket.sock")))
        .sort((a, b) => {
          const ta = statSync(join(hyprRoot, a, ".socket.sock")).mtimeMs;
          const tb = statSync(join(hyprRoot, b, ".socket.sock")).mtimeMs;
          return tb - ta;
        })[0]
    : undefined;
  if (found) env.HYPRLAND_INSTANCE_SIGNATURE = found;
}
if (!env.PULSE_SERVER && existsSync(join(runtimeDir, "pulse", "native"))) {
  env.PULSE_SERVER = `unix:${join(runtimeDir, "pulse", "native")}`;
}
void tmpdir;
