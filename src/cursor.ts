import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  beginAgentKeys,
  endAgentKeys,
  guardUserInput,
  markAgentBurstInput,
  noteAgentMotion,
  requestDesktopPermission,
} from "./activity.js";
import { refreshHyprlandSignature } from "./environment.js";
import { humanDurationMs, humanPath } from "./human.js";
import { readCursorPosition } from "./hypr.js";
import { parseJson, runCommand } from "./lib.js";
import {
  AGENT_CURSOR_DIR,
  AGENT_CURSOR_ENABLED,
  AGENT_CURSOR_IDLE_MS,
  AGENT_CURSOR_STEPS,
  AGENT_CURSOR_THEME,
  AGENT_MOVE_DURATION_MS,
  CONFIG_DIR,
  getMode,
  type InputMode,
} from "./config.js";

let originalTheme: string | null = null;
let restoreTimer: ReturnType<typeof setTimeout> | null = null;
let active = false;
let enabled = AGENT_CURSOR_ENABLED;

const CURSOR_STATE_FILE = join(CONFIG_DIR, "cursor-state.json");

type CursorState = { theme: string; originalTheme: string };

function readCursorState(): CursorState | null {
  try {
    const state = JSON.parse(readFileSync(CURSOR_STATE_FILE, "utf8")) as CursorState;
    return state.theme && state.originalTheme ? state : null;
  } catch {
    return null;
  }
}

function writeCursorState(state: CursorState): void {
  writeFileSync(CURSOR_STATE_FILE, JSON.stringify(state), "utf8");
}

function clearCursorState(): void {
  try {
    unlinkSync(CURSOR_STATE_FILE);
  } catch {
    // Already gone.
  }
}

/** Synchronous restore used on process exit, where async commands cannot complete. */
function restoreCursorSync(): void {
  const state = readCursorState();
  if (!state) return;
  refreshHyprlandSignature();
  // A crash can leave gsettings on the red theme; prefer the compositor's own
  // configured theme instead of treating that left-over value as the user's choice.
  const stored = state.originalTheme;
  const theme = stored === AGENT_CURSOR_THEME || stored === "default" ? configuredUserTheme() || stored : stored;
  spawnSync("gsettings", ["set", "org.gnome.desktop.interface", "cursor-theme", theme], { stdio: "ignore" });
  spawnSync("hyprctl", ["setcursor", theme, "24"], { stdio: "ignore" });
  clearCursorState();
}

process.on("exit", restoreCursorSync);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    restoreCursorSync();
    process.exit(0);
  });
}

// If a previous MCP process died while the agent cursor was active, restore it
// synchronously before any tool can run.
restoreCursorSync();

/** Hyprland reads XCURSOR_THEME, so gsettings alone can report a stale `default`. */
function configuredUserTheme(): string | null {
  const fromEnv = process.env.XCURSOR_THEME?.trim();
  if (fromEnv && fromEnv !== AGENT_CURSOR_THEME) return fromEnv;
  try {
    const text = readFileSync(join(process.env.HOME || "", ".config", "hypr", "config", "env.lua"), "utf8");
    const match = text.match(/XCURSOR_THEME"\s*,\s*"([^"]+)"/);
    if (match?.[1] && match[1] !== AGENT_CURSOR_THEME) return match[1];
  } catch {
    // No Hyprland env.lua; fall back to the gsettings value.
  }
  return null;
}

async function currentTheme(): Promise<string> {
  const r = await runCommand("gsettings", ["get", "org.gnome.desktop.interface", "cursor-theme"]);
  const gsettingsTheme = r.stdout.trim().replace(/^'|'$/g, "");
  if (gsettingsTheme && gsettingsTheme !== "default" && gsettingsTheme !== AGENT_CURSOR_THEME) return gsettingsTheme;
  return configuredUserTheme() || gsettingsTheme || "default";
}

/**
 * Take over the pointer for an agent action. Every action checks the user's
 * input first — a burst is never an excuse to interrupt typing or mouse use.
 * Returns false when the action must be skipped.
 */
export async function activateAgentCursor(): Promise<boolean> {
  const guard = await guardUserInput();
  if (!guard.ok) return false;
  await requestDesktopPermission();
  markAgentBurstInput();
  if (!enabled || !existsSync(AGENT_CURSOR_DIR)) return true;
  if (!active) {
    const found = await currentTheme();
    originalTheme = found === AGENT_CURSOR_THEME ? "default" : found;
    writeCursorState({ theme: AGENT_CURSOR_THEME, originalTheme });
    await runCommand("gsettings", ["set", "org.gnome.desktop.interface", "cursor-theme", AGENT_CURSOR_THEME]);
    // gsettings updates the setting; Hyprland applies the new cursor immediately via setcursor.
    await runCommand("hyprctl", ["setcursor", AGENT_CURSOR_THEME, "24"]);
    active = true;
  }
  if (restoreTimer) clearTimeout(restoreTimer);
  restoreTimer = setTimeout(() => void restoreAgentCursor(), AGENT_CURSOR_IDLE_MS);
  return true;
}

/**
 * Mandatory wrapper for every agent action. Callers must stop immediately when
 * this returns ok:false; the user is actively using the mouse or keyboard.
 */
export async function requireControl(): Promise<{ ok: true } | { ok: false; error: string }> {
  if (await activateAgentCursor()) return { ok: true };
  return { ok: false, error: "User is active; action skipped." };
}

/** Keep the red cursor visible for the whole burst, not just its first event. */
export function refreshAgentCursorTimer(): void {
  if (!active || !restoreTimer) return;
  clearTimeout(restoreTimer);
  restoreTimer = setTimeout(() => void restoreAgentCursor(), AGENT_CURSOR_IDLE_MS);
}

export async function restoreAgentCursor(): Promise<void> {
  if (restoreTimer) {
    clearTimeout(restoreTimer);
    restoreTimer = null;
  }
  const persisted = readCursorState();
  if (!active && !persisted) return;
  const stored = originalTheme || persisted?.originalTheme || "default";
  const theme = stored === AGENT_CURSOR_THEME || stored === "default" ? configuredUserTheme() || stored : stored;
  await runCommand("gsettings", ["set", "org.gnome.desktop.interface", "cursor-theme", theme]);
  await runCommand("hyprctl", ["setcursor", theme, "24"]);
  active = false;
  originalTheme = null;
  clearCursorState();
  // Deliberately do NOT reset the permission notice here: a red-cursor timeout
  // must not make the next burst pop the same notification again.
}

export async function setAgentCursorEnabled(value: boolean): Promise<void> {
  enabled = value;
  if (!value) await restoreAgentCursor();
}

export async function getCursorState() {
  return {
    enabled,
    active,
    idle_ms: AGENT_CURSOR_IDLE_MS,
    agent_theme: AGENT_CURSOR_THEME,
    theme_installed: existsSync(AGENT_CURSOR_DIR),
    current_theme: active ? AGENT_CURSOR_THEME : await currentTheme(),
  };
}

const WL_INPUT = fileURLToPath(new URL("./wlinput", import.meta.url));
const WL_KEY = fileURLToPath(new URL("./wlkey", import.meta.url));
let cachedExtent: [number, number] | null = null;
let cachedOrigin: [number, number] = [0, 0];

/**
 * Logical size of the whole desktop, not just the first monitor. Hyprland
 * reports per-monitor offsets, so the union of all monitors is used for
 * motion_absolute and the minimum offset becomes the pointer origin.
 */
export async function screenExtent(): Promise<[number, number]> {
  if (cachedExtent) return cachedExtent;
  const r = await runCommand("hyprctl", ["monitors", "-j"]);
  try {
    const list = parseJson<Array<{ x?: number; y?: number; width?: number; height?: number }>>(r.stdout)
      .filter((m) => (m.width ?? 0) > 0 && (m.height ?? 0) > 0);
    if (list.length) {
      const minX = Math.min(...list.map((m) => m.x ?? 0));
      const minY = Math.min(...list.map((m) => m.y ?? 0));
      const maxX = Math.max(...list.map((m) => (m.x ?? 0) + (m.width ?? 0)));
      const maxY = Math.max(...list.map((m) => (m.y ?? 0) + (m.height ?? 0)));
      cachedOrigin = [minX, minY];
      cachedExtent = [Math.max(1, maxX - minX), Math.max(1, maxY - minY)];
      return cachedExtent;
    }
  } catch {
    // Fall through to the safe default.
  }
  cachedOrigin = [0, 0];
  cachedExtent = [1366, 768];
  return cachedExtent;
}

/** Convert a logical Hyprland coordinate into the pointer's 0-based extent. */
export async function pointerCoords(x: number, y: number): Promise<[number, number]> {
  const [width, height] = await screenExtent();
  return [
    Math.max(0, Math.min(width, Math.round(x - cachedOrigin[0]))),
    Math.max(0, Math.min(height, Math.round(y - cachedOrigin[1]))),
  ];
}

/** Send a batch of commands to the native Wayland virtual pointer helper. */
export async function virtualPointer(commands: string[]): Promise<{ ok: boolean; error?: string }> {
  if (commands.length === 0) return { ok: true };
  const r = await runCommand(WL_INPUT, [], { input: `${commands.join("\n")}\n`, timeoutMs: 15_000 });
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 400) || `wlinput exit ${r.code}` };
  }
  refreshAgentCursorTimer();
  return { ok: true };
}

/** Send a batch of commands to the native Wayland virtual keyboard helper. */
export async function virtualKeyboard(commands: string[]): Promise<{ ok: boolean; error?: string }> {
  if (commands.length === 0) return { ok: true };
  beginAgentKeys();
  try {
    const r = await runCommand(WL_KEY, [], { input: `${commands.join("\n")}\n`, timeoutMs: 15_000 });
    if (r.code !== 0) {
      return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 400) || `wlkey exit ${r.code}` };
    }
    refreshAgentCursorTimer();
    return { ok: true };
  } finally {
    endAgentKeys();
  }
}

/** Build the eased absolute-motion commands shared by move and drag gestures. */
export function movementLines(
  from: [number, number],
  to: [number, number],
  steps: number,
  durationMs: number,
  extent: [number, number]
): string[] {
  const lines: string[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = t * t * (3 - 2 * t);
    const x = Math.round(from[0] + (to[0] - from[0]) * eased);
    const y = Math.round(from[1] + (to[1] - from[1]) * eased);
    lines.push(`move ${x} ${y} ${extent[0]} ${extent[1]}`);
    if (i < steps && durationMs > 0) lines.push(`sleep ${Math.max(1, Math.round(durationMs / steps))}`);
  }
  return lines;
}

/** Human-mode motion: Fitts duration, Bezier path and minimum-jerk timing. */
export function humanMoveLines(
  from: [number, number],
  to: [number, number],
  extent: [number, number]
): { lines: string[]; durationMs: number; steps: number } {
  const distance = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const durationMs = humanDurationMs(distance);
  const points = humanPath({ x: from[0], y: from[1] }, { x: to[0], y: to[1] }, durationMs);
  const lines: string[] = [
    `move ${points[0]!.x} ${points[0]!.y} ${extent[0]} ${extent[1]}`,
  ];
  for (let i = 1; i < points.length; i++) {
    if (points[i]!.dtMs > 0) lines.push(`sleep ${points[i]!.dtMs}`);
    lines.push(`move ${points[i]!.x} ${points[i]!.y} ${extent[0]} ${extent[1]}`);
  }
  return { lines, durationMs, steps: points.length };
}

export async function currentCursorPosition(): Promise<[number, number]> {
  return (await readCursorPosition()) ?? [0, 0];
}

export async function moveCursor(
  x: number,
  y: number,
  opts: { smooth?: boolean; durationMs?: number; steps?: number; mode?: InputMode } = {}
): Promise<{ from: [number, number]; to: [number, number]; steps: number; error?: string }> {
  const from = await currentCursorPosition();
  const control = await requireControl();
  if (!control.ok) {
    return { from, to: from, steps: 0, error: control.error };
  }
  const extent = await screenExtent();
  const fromPointer = await pointerCoords(from[0], from[1]);
  const toPointer = await pointerCoords(x, y);
  if ((opts.mode ?? getMode()) === "human") {
    const human = humanMoveLines(fromPointer, toPointer, extent);
    const result = await virtualPointer(human.lines);
    noteAgentMotion(x, y, human.durationMs);
    return { from, to: [x, y], steps: human.steps, error: result.error };
  }
  const steps = opts.smooth === false ? 1 : Math.max(1, Math.min(40, opts.steps ?? AGENT_CURSOR_STEPS));
  const duration = Math.max(0, Math.min(3000, opts.durationMs ?? AGENT_MOVE_DURATION_MS));
  const result = await virtualPointer(movementLines(fromPointer, toPointer, steps, duration, extent));
  noteAgentMotion(x, y, duration);
  return { from, to: [x, y], steps, error: result.error };
}

const XTEST_PY = String.raw`import sys, ctypes, time
X=ctypes.CDLL("libX11.so.6"); T=ctypes.CDLL("libXtst.so.6")
X.XOpenDisplay.restype=ctypes.c_void_p
d=X.XOpenDisplay(None)
if not d:
    print("no X display available", file=sys.stderr); sys.exit(2)
T.XTestFakeMotionEvent.argtypes=[ctypes.c_void_p,ctypes.c_int,ctypes.c_int,ctypes.c_int,ctypes.c_ulong]
T.XTestFakeButtonEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
T.XTestFakeKeyEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
X.XKeysymToKeycode.argtypes=[ctypes.c_void_p,ctypes.c_ulong]; X.XKeysymToKeycode.restype=ctypes.c_uint
X.XStringToKeysym.argtypes=[ctypes.c_char_p]; X.XStringToKeysym.restype=ctypes.c_ulong
X.XFlush.argtypes=[ctypes.c_void_p]
op=sys.argv[1]; a=sys.argv[2:]
def flush(): X.XFlush(ctypes.c_void_p(d))
if op=="move":
    T.XTestFakeMotionEvent(ctypes.c_void_p(d),-1,int(a[0]),int(a[1]),0); flush()
elif op=="button":
    b=int(a[0]); down=1 if a[1]=="down" else 0
    T.XTestFakeButtonEvent(ctypes.c_void_p(d),b,down,0)
    if len(a)>2 and a[2]=="click":
        time.sleep(0.06); T.XTestFakeButtonEvent(ctypes.c_void_p(d),b,0,0)
    flush()
elif op=="key":
    name=a[0]; ks=X.XStringToKeysym(name.encode())
    if not ks and len(name)==1: ks=0x01000000|ord(name)
    kc=X.XKeysymToKeycode(ctypes.c_void_p(d),ks)
    if not kc:
        print("no keycode for "+name, file=sys.stderr); sys.exit(3)
    T.XTestFakeKeyEvent(ctypes.c_void_p(d),kc,1 if a[1]=="down" else 0,0); flush()
else:
    print("unknown op "+op, file=sys.stderr); sys.exit(2)
`;

export async function xtest(op: string, args: Array<string | number>): Promise<{ ok: boolean; error?: string }> {
  const r = await runCommand("python3", ["-c", XTEST_PY, op, ...args.map(String)]);
  if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}` };
  return { ok: true };
}

export async function activeWindowIsXwayland(): Promise<boolean> {
  const r = await runCommand("hyprctl", ["activewindow", "-j"]);
  try {
    const data = JSON.parse(r.stdout.slice(r.stdout.search(/[{[]/))) as { xwayland?: boolean };
    return data.xwayland === true;
  } catch {
    return false;
  }
}
