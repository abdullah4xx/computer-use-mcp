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
import {
  DRIFT_CHECK, DRIFT_STRIKES, DRIFT_TOLERANCE_PX, HELPER_CHUNK_MS, POINTER_MODE,
} from "./config.js";
import { keyboardHelper, pointerHelper, releaseAllKeys } from "./helper.js";
import {
  humanDurationMs, humanPath, planCurvedMotion, planMove, planRelativeMotion,
  type HumanPoint, type PathModel,
} from "./human.js";
import { loadMotionCorpus } from "./motion-data.js";
import { advanceSession, humanSession } from "./persona.js";
import { readCursorPosition } from "./hypr.js";
import { parseJson, runCommand, sleep } from "./lib.js";
import {
  AGENT_CURSOR_DIR,
  AGENT_CURSOR_ENABLED,
  AGENT_CURSOR_IDLE_MS,
  AGENT_CURSOR_STEPS,
  AGENT_CURSOR_THEME,
  AGENT_MOVE_DURATION_MS,
  CONFIG_DIR,
  getMode,
  HUMAN_PATH_MODEL,
  SCREEN_EXTENT_CACHE_MS,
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
    const configRoot = process.env.XDG_CONFIG_HOME || join(process.env.HOME || "", ".config");
    const text = readFileSync(join(configRoot, "hypr", "config", "env.lua"), "utf8");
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
let cachedExtentAt = 0;

/**
 * Logical size of the whole desktop, not just the first monitor. Hyprland
 * reports per-monitor offsets, so the union of all monitors is used for
 * motion_absolute and the minimum offset becomes the pointer origin.
 */
export async function screenExtent(): Promise<[number, number]> {
  if (cachedExtent && Date.now() - cachedExtentAt < SCREEN_EXTENT_CACHE_MS) return cachedExtent;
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
      cachedExtentAt = Date.now();
      return cachedExtent;
    }
  } catch {
    // Fall through to the safe default.
  }
  cachedOrigin = [0, 0];
  cachedExtent = [1366, 768];
  cachedExtentAt = Date.now();
  return cachedExtent;
}

/** Reject coordinates outside the union of monitors instead of silently clamping. */
export async function checkPointerBounds(x: number, y: number): Promise<string | null> {
  const [width, height] = await screenExtent();
  const minX = cachedOrigin[0];
  const minY = cachedOrigin[1];
  if (x < minX || y < minY || x > minX + width || y > minY + height) {
    return `OUT_OF_BOUNDS: ${x},${y} is outside the desktop extent ` +
      `${minX},${minY} → ${minX + width},${minY + height}.`;
  }
  return null;
}

/** Convert a logical Hyprland coordinate into the pointer's 0-based extent. */
export async function pointerCoords(x: number, y: number): Promise<[number, number]> {
  const [width, height] = await screenExtent();
  return [
    Math.max(0, Math.min(width, Math.round(x - cachedOrigin[0]))),
    Math.max(0, Math.min(height, Math.round(y - cachedOrigin[1]))),
  ];
}

/** One-shot fallback when the persistent helper cannot be started. */
async function virtualPointerOnce(commands: string[]): Promise<{ ok: boolean; error?: string }> {
  const r = await runCommand(WL_INPUT, [], { input: `${commands.join("\n")}\n`, timeoutMs: 15_000 });
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 400) || `wlinput exit ${r.code}` };
  }
  return { ok: true };
}

/** Send a batch of commands to the native Wayland virtual pointer helper. */
export async function virtualPointer(commands: string[]): Promise<{ ok: boolean; error?: string }> {
  if (commands.length === 0) return { ok: true };
  try {
    await pointerHelper.run(commands);
  } catch (error) {
    const r = await virtualPointerOnce(commands);
    if (!r.ok) return { ok: false, error: `${(error as Error).message}; ${r.error}` };
  }
  refreshAgentCursorTimer();
  return { ok: true };
}

/** Pure builder for the absolute-time commands consumed by wlinput. */
export function humanMotionCommands(points: HumanPoint[], extent: [number, number]): string[] {
  const commands = ["reset"];
  let elapsed = 0;
  for (const point of points) {
    elapsed += point.dtMs;
    // F2: send the planned timestamp with each point; wlinput waits on `at`
    // then stamps the event from `time` instead of the send time.
    commands.push(`time ${elapsed}`, `at ${elapsed}`, `move ${point.x} ${point.y} ${extent[0]} ${extent[1]}`);
  }
  return commands;
}

export interface MotionResult {
  ok: boolean;
  error?: string;
  aborted: boolean;
  durationMs: number;
  steps: number;
  driftPx: number;
  fallback?: string;
  pathModel?: PathModel;
}

/** Options accepted by runHumanMotion. The path model is optional and defaults to config. */
export interface HumanMotionOptions {
  heldButtons?: number[];
  pathModel?: PathModel;
  /** Optional endpoints used when the caller asks for a freshly planned curved path. */
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  targetRadius?: number;
}

async function abortMotion(heldButtons: number[]): Promise<void> {
  const lines = [...new Set(heldButtons)].map((code) => `button ${code} 0`);
  lines.push("release");
  pointerHelper.send(lines);
  await releaseAllKeys();
  await sleep(30);
}

/**
 * Execute a human move on one persistent pointer device. Commands are split
 * into short absolute-time chunks; after each chunk the real pointer position
 * is compared with the expected one. Two consecutive out-of-tolerance readings
 * abort the gesture and release every held button/key.
 *
 * Because `at` times are absolute on the helper's timeline, any runtime spent
 * on drift checks is automatically subtracted from the following delay.
 */
export async function runHumanMotion(
  points: HumanPoint[],
  extent: [number, number],
  opts: HumanMotionOptions = {}
): Promise<MotionResult> {
  const pathModel = opts.pathModel ?? HUMAN_PATH_MODEL;
  let activePoints = points;
  if (pathModel === "curved" && opts.from && opts.to) {
    const plan = planCurvedMotion(opts.from, opts.to, {
      pathModel,
      targetRadius: opts.targetRadius,
    });
    activePoints = plan.points;
  }
  if (activePoints.length === 0) {
    return { ok: true, aborted: false, durationMs: 0, steps: 0, driftPx: 0, pathModel };
  }
  if (POINTER_MODE === "relative") return runHumanMotionRelative(activePoints, extent, opts);
  let elapsed = 0;
  let chunkStart = 0;
  let strikes = 0;
  let driftPx = 0;
  // One reset for the whole gesture: every `at` is absolute on this timeline,
  // so time spent on drift checks is naturally subtracted from later delays.
  let group: string[] = ["reset"];

  const flush = async (expected: [number, number]): Promise<boolean> => {
    await pointerHelper.run(group);
    refreshAgentCursorTimer();
    if (!DRIFT_CHECK) return true;
    const logical = await readCursorPosition(4000);
    if (!logical) return true;
    const actual = await pointerCoords(logical[0], logical[1]);
    driftPx = Math.max(driftPx, Math.hypot(actual[0] - expected[0], actual[1] - expected[1]));
    if (driftPx > DRIFT_TOLERANCE_PX) strikes += 1;
    else strikes = 0;
    return strikes < DRIFT_STRIKES;
  };

  for (const [index, point] of activePoints.entries()) {
    elapsed += point.dtMs;
    group.push(`time ${elapsed}`, `at ${elapsed}`, `move ${point.x} ${point.y} ${extent[0]} ${extent[1]}`);
    if (elapsed - chunkStart >= HELPER_CHUNK_MS || index === activePoints.length - 1) {
      if (!(await flush([point.x, point.y]))) {
        await abortMotion(opts.heldButtons ?? []);
        return {
          ok: false,
          error: `Pointer drift ${Math.round(driftPx)}px exceeded ${DRIFT_TOLERANCE_PX}px twice; motion aborted.`,
          aborted: true, durationMs: elapsed, steps: index + 1, driftPx, pathModel,
        };
      }
      group = [];
      chunkStart = elapsed;
    }
  }
  return { ok: true, aborted: false, durationMs: elapsed, steps: activePoints.length, driftPx, pathModel };
}

/**
 * F1: experimental relative-pointer path. Each 120ms chunk is planned at the
 * persona's poll rate, measured against the real pointer position, and used to
 * correct the scale for the next chunk. Two consecutive large errors switch the
 * rest of the gesture to the proven absolute path instead of clicking astray.
 */
async function runHumanMotionRelative(
  points: HumanPoint[],
  extent: [number, number],
  opts: HumanMotionOptions = {}
): Promise<MotionResult> {
  const pathModel = opts.pathModel ?? HUMAN_PATH_MODEL;
  let total = 0;
  const times = points.map((point) => (total += point.dtMs));
  const finalIndex = points.length - 1;
  const finalMs = times[finalIndex] ?? 0;
  let current = await pointerCoords(...await currentCursorPosition());
  const persona = humanSession().persona;
  let scale = 1;
  let strikes = 0;
  let maxDrift = 0;
  let fallback: string | undefined;
  let index = 0;

  const sendRelative = (steps: ReturnType<typeof planRelativeMotion>): Promise<{ ok: boolean; error?: string }> => {
    const lines = ["reset"];
    let at = 0;
    for (const step of steps) {
      at += step.dtMs;
      lines.push(`time ${at}`, `at ${at}`, `motion ${step.dx.toFixed(4)} ${step.dy.toFixed(4)}`);
    }
    return virtualPointer(lines);
  };

  while (index <= finalIndex) {
    let end = index;
    while (end < finalIndex && (
      times[end]! - times[index]! < HELPER_CHUNK_MS || times[end]! === times[index]!
    )) end += 1;

    const chunkStart = current;
    const segment: HumanPoint[] = [
      { x: chunkStart[0], y: chunkStart[1], dtMs: 0 },
      ...points.slice(index, end + 1).map((point, offset) => ({
        x: point.x, y: point.y, dtMs: times[index + offset]! - times[index]!,
      })),
    ];
    const steps = planRelativeMotion(segment, { dpi: persona.dpi, pollHz: persona.pollHz, scale });
    const sent = await sendRelative(steps);
    if (!sent.ok) {
      fallback = `relative pointer failed (${sent.error || "helper error"}); used absolute motion`;
      break;
    }

    const expected: [number, number] = [points[end]!.x, points[end]!.y];
    if (DRIFT_CHECK) {
      const logical = await readCursorPosition(4000);
      if (logical) {
        const actual = await pointerCoords(logical[0], logical[1]);
        const drift = Math.hypot(actual[0] - expected[0], actual[1] - expected[1]);
        maxDrift = Math.max(maxDrift, drift);
        strikes = drift > DRIFT_TOLERANCE_PX ? strikes + 1 : 0;
        if (strikes >= DRIFT_STRIKES) {
          fallback = `relative pointer drift ${Math.round(drift)}px; switched to absolute motion`;
          const absolute = await virtualPointer([
            "reset", "time 0", "at 0",
            `move ${expected[0]} ${expected[1]} ${extent[0]} ${extent[1]}`,
          ]);
          if (!absolute.ok) {
            return {
              ok: false, error: absolute.error || "absolute fallback failed", aborted: true,
              durationMs: times[end]!, steps: end + 1, driftPx: maxDrift, fallback, pathModel,
            };
          }
          const remaining = points.slice(end + 1);
          if (remaining.length === 0) {
            return { ok: true, aborted: false, durationMs: finalMs, steps: points.length, driftPx: maxDrift, fallback, pathModel };
          }
          const rest = await runHumanMotion(remaining, extent, opts);
          return {
            ok: rest.ok, error: rest.error, aborted: rest.aborted,
            durationMs: finalMs - times[end]! + rest.durationMs,
            steps: end + 1 + rest.steps, driftPx: Math.max(maxDrift, rest.driftPx),
            fallback: rest.fallback ? `${fallback}; ${rest.fallback}` : fallback,
            pathModel: rest.pathModel ?? pathModel,
          };
        }
        const commanded = Math.hypot(expected[0] - chunkStart[0], expected[1] - chunkStart[1]);
        const observed = Math.hypot(actual[0] - chunkStart[0], actual[1] - chunkStart[1]);
        if (commanded > 1 && observed > 0) {
          scale = Math.min(4, Math.max(0.25, scale * (commanded / observed)));
        }
        const correction = planRelativeMotion([
          { x: actual[0], y: actual[1], dtMs: 0 },
          { x: expected[0], y: expected[1], dtMs: 40 },
        ], { dpi: persona.dpi, pollHz: persona.pollHz, scale });
        if (correction.length) await sendRelative(correction);
        current = expected;
      } else {
        current = expected;
      }
    } else {
      current = expected;
    }
    index = end + 1;
  }

  return { ok: true, aborted: false, durationMs: finalMs, steps: points.length, driftPx: maxDrift, fallback, pathModel };
}

/** Send a batch of commands to the persistent Wayland virtual keyboard helper. */
export async function virtualKeyboard(commands: string[]): Promise<{ ok: boolean; error?: string }> {
  if (commands.length === 0) return { ok: true };
  beginAgentKeys();
  try {
    try {
      await keyboardHelper.run(commands);
    } catch (error) {
      const r = await runCommand(WL_KEY, [], { input: `${commands.join("\n")}\n`, timeoutMs: 15_000 });
      if (r.code !== 0) {
        return {
          ok: false,
          error: `${(error as Error).message}; ${(r.stderr || r.stdout).trim().slice(0, 400) || `wlkey exit ${r.code}`}`,
        };
      }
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
  opts: {
    smooth?: boolean; durationMs?: number; steps?: number; mode?: InputMode;
    pathModel?: PathModel;
    skipControl?: boolean;
  } = {}
): Promise<{ from: [number, number]; to: [number, number]; steps: number; error?: string; fallback?: string }> {
  const from = await currentCursorPosition();
  if (!opts.skipControl) {
    const control = await requireControl();
    if (!control.ok) {
      return { from, to: from, steps: 0, error: control.error };
    }
  }
  const bounds = await checkPointerBounds(x, y);
  if (bounds) return { from, to: from, steps: 0, error: bounds };
  const extent = await screenExtent();
  const fromPointer = await pointerCoords(from[0], from[1]);
  const toPointer = await pointerCoords(x, y);
  if ((opts.mode ?? getMode()) === "human") {
    try {
      const session = humanSession();
      const plan = planMove(
        { x: fromPointer[0], y: fromPointer[1] },
        { x: toPointer[0], y: toPointer[1] },
        {
          rng: session.rng, persona: session.persona, factor: session.factor,
          targetRadius: 24, pathModel: opts.pathModel ?? HUMAN_PATH_MODEL,
          corpus: loadMotionCorpus(),
          bounds: { minX: 0, minY: 0, maxX: extent[0], maxY: extent[1] },
        }
      );
      advanceSession(session);
      const result = await runHumanMotion(plan.points, extent);
      noteAgentMotion(x, y, plan.durationMs);
      return {
        from, to: [x, y], steps: plan.steps, error: result.error,
        fallback: result.aborted ? "human motion aborted; no further input sent" : undefined,
      };
    } catch (error) {
      // Any exception in the human path degrades to the original fast motion.
      const steps = Math.max(1, Math.min(40, opts.steps ?? AGENT_CURSOR_STEPS));
      const duration = Math.max(0, Math.min(3000, opts.durationMs ?? AGENT_MOVE_DURATION_MS));
      const result = await virtualPointer(movementLines(fromPointer, toPointer, steps, duration, extent));
      noteAgentMotion(x, y, duration);
      return {
        from, to: [x, y], steps, error: result.error,
        fallback: `human planner failed (${(error as Error).message}); used agent motion`,
      };
    }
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
