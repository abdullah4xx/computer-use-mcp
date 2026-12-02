/**
 * Shared GUI gesture plumbing. Targets are resolved to logical screen points,
 * and every drag goes through the same human/agent engine as mouse_drag.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { CONFIG_DIR, getMode, pathAllowed, type InputMode } from "./config.js";
import type { ClipboardConflict } from "./fileclip.js";
import { checkPointerBounds, virtualPointer } from "./cursor.js";
import { capture } from "./tools/screen.js";
import { windowRegion } from "./tools/window.js";
import { performMouseDrag, setVirtualModifiers } from "./tools/input.js";
import { checkScreenConflict, revealPaths } from "./tools/fileclipboard.js";
import { parseJson, runCommand, runRaw, sleep } from "./lib.js";
import { waitForNewWindow, windowAddresses } from "./session.js";

export const APP_PROFILES_FILE = join(CONFIG_DIR, "app-profiles.json");
export const DRAG_MIN_DISTANCE_PX = 14;

export interface AppProfile {
  name: string;
  selector: string;
  extensions?: string[];
  keywords?: string[];
}

export interface GestureTarget {
  kind: "point" | "window" | "path" | "app";
  x?: number;
  y?: number;
  selector?: string;
  path?: string;
  app?: string;
  label?: string;
}

export interface ResolvedTarget {
  x: number;
  y: number;
  kind: GestureTarget["kind"];
  description: string;
  selector?: string;
  warnings: string[];
}

export interface GesturePlan {
  distancePx: number;
  holdPauseMs: number;
  hoverMs: number;
  motionEvents: number;
}

/** Deterministic drag timings inside the required human ranges. */
export function planGestureDrag(from: [number, number], to: [number, number]): GesturePlan {
  const distancePx = Math.round(Math.hypot(to[0] - from[0], to[1] - from[1]));
  return {
    distancePx,
    holdPauseMs: Math.round(Math.min(180, Math.max(80, 80 + distancePx * 0.1))),
    hoverMs: Math.round(Math.min(700, Math.max(300, 300 + distancePx * 0.4))),
    motionEvents: Math.max(8, Math.min(24, Math.ceil(distancePx / 20))),
  };
}

/** Tesseract TSV rows are word boxes; return the centre of a likely filename. */
export function locateTextCenter(
  tsv: string, needles: string[]
): { x: number; y: number; label: string; confidence: number } | null {
  const wanted = needles.map((n) => n.toLowerCase()).filter((n) => n.length > 1);
  if (!wanted.length) return null;
  let best: { x: number; y: number; label: string; confidence: number } | null = null;
  for (const line of tsv.split("\n").slice(1)) {
    const fields = line.split("\t");
    if (fields.length < 12) continue;
    const label = (fields[11] || "").trim();
    const lower = label.toLowerCase();
    if (!wanted.some((needle) => lower.includes(needle) || (needle.length >= 4 && needle.includes(lower)))) continue;
    const left = Number(fields[6]);
    const top = Number(fields[7]);
    const width = Number(fields[8]);
    const height = Number(fields[9]);
    const confidence = Number(fields[10]);
    if (![left, top, width, height, confidence].every(Number.isFinite)) continue;
    const score = confidence * Math.max(1, width * height);
    if (!best || score > best.confidence) {
      best = {
        x: Math.round(left + width / 2),
        y: Math.round(top + height / 2),
        label,
        confidence: score,
      };
    }
  }
  return best;
}

/** Create an editable profile file on first use; never guess an app silently. */
export function ensureAppProfiles(): void {
  if (existsSync(APP_PROFILES_FILE)) return;
  writeFileSync(APP_PROFILES_FILE, JSON.stringify({ version: 1, profiles: [] }, null, 2), "utf8");
}

export function loadAppProfiles(): AppProfile[] {
  ensureAppProfiles();
  try {
    const parsed = JSON.parse(readFileSync(APP_PROFILES_FILE, "utf8")) as {
      profiles?: AppProfile[];
    };
    return Array.isArray(parsed.profiles) ? parsed.profiles.filter((p) => p && p.name && p.selector) : [];
  } catch {
    return [];
  }
}

export function matchAppProfile(profiles: AppProfile[], app: string): AppProfile | null {
  const needle = app.trim().toLowerCase();
  if (!needle) return null;
  return profiles.find((profile) =>
    profile.name.toLowerCase() === needle ||
    profile.keywords?.some((word) => word.toLowerCase() === needle) ||
    profile.extensions?.some((ext) => ext.toLowerCase() === needle)
  ) || null;
}

/** Snapshot and detector used before opening a file manager or an app. */
export async function detectNewWindow(before: Set<string>, timeoutMs: number): Promise<string | null> {
  return await waitForNewWindow(before, timeoutMs);
}

export async function snapshotWindows(): Promise<Set<string>> {
  return await windowAddresses();
}

async function activeSelector(): Promise<string> {
  const r = await runCommand("hyprctl", ["activewindow", "-j"], { timeoutMs: 5000 });
  try {
    const info = parseJson<{ address?: string }>(r.stdout);
    return info.address ? `address:${info.address}` : "activewindow";
  } catch {
    return "activewindow";
  }
}

async function centerOf(selector: string): Promise<{ x: number; y: number; title: string } | string> {
  const useSelector = selector.trim().toLowerCase() === "activewindow" ? await activeSelector() : selector;
  const region = await windowRegion(useSelector);
  if (!region.ok) return region.error;
  return {
    x: region.region.x + Math.round(region.region.width / 2),
    y: region.region.y + Math.round(region.region.height / 2),
    title: region.title,
  };
}

async function ocrFilenamePoint(path: string): Promise<{ x: number; y: number } | null> {
  try {
    const image = await capture({ format: "png", scale: 1, includeCursor: false });
    const r = await runRaw("tesseract", ["stdin", "stdout", "-l", "eng", "tsv"], {
      input: image, timeoutMs: 30_000, maxBytes: 4_000_000,
      env: { OMP_THREAD_LIMIT: "1" },
    });
    if (r.code !== 0) return null;
    const name = basename(path);
    const needles = [name, name.replace(/\.[^.]+$/, "")];
    return locateTextCenter(r.stdout.toString("utf8"), needles);
  } catch {
    return null;
  }
}

/** Resolve any gesture descriptor to one logical screen point. */
export async function resolveGestureTarget(target: GestureTarget): Promise<
  { ok: true; target: ResolvedTarget } | { ok: false; error: string }
> {
  const warnings: string[] = [];
  if (target.kind === "point") {
    if (target.x === undefined || target.y === undefined) {
      return { ok: false, error: "point targets require x and y." };
    }
    const error = await checkPointerBounds(target.x, target.y);
    if (error) return { ok: false, error };
    return {
      ok: true,
      target: {
        x: target.x, y: target.y, kind: "point", warnings,
        description: target.label || `point ${target.x},${target.y}`,
      },
    };
  }

  if (target.kind === "window") {
    if (!target.selector) return { ok: false, error: "window targets require a selector." };
    const center = await centerOf(target.selector);
    if (typeof center === "string") return { ok: false, error: center };
    const error = await checkPointerBounds(center.x, center.y);
    if (error) return { ok: false, error };
    return {
      ok: true,
      target: {
        x: center.x, y: center.y, kind: "window", selector: target.selector, warnings,
        description: target.label || center.title || target.selector,
      },
    };
  }

  if (target.kind === "app") {
    if (!target.app) return { ok: false, error: "app targets require an app name." };
    const profile = matchAppProfile(loadAppProfiles(), target.app);
    if (!profile) {
      return {
        ok: false,
        error: `No app profile for "${target.app}". Add one to ${APP_PROFILES_FILE} with a strict window selector.`,
      };
    }
    const center = await centerOf(profile.selector);
    if (typeof center === "string") return { ok: false, error: center };
    return {
      ok: true,
      target: {
        x: center.x, y: center.y, kind: "app", selector: profile.selector, warnings,
        description: target.label || profile.name,
      },
    };
  }

  if (!target.path) return { ok: false, error: "path targets require a path." };
  const checked = pathAllowed(target.path!);
  if (!checked.ok) return { ok: false, error: checked.reason };
  const info = await stat(checked.path).catch(() => null);
  if (!info) return { ok: false, error: `Path does not exist: ${checked.path}` };
  const before = await snapshotWindows();
  const revealed = await revealPaths([checked.path], info.isDirectory());
  if (!revealed.ok) return { ok: false, error: revealed.error || "Could not reveal the path" };
  const newWindow = await detectNewWindow(before, 2500);
  const selector = target.selector || (newWindow ? `address:${newWindow}` : await activeSelector());
  const center = await centerOf(selector);
  if (typeof center === "string") return { ok: false, error: center };
  let x = center.x;
  let y = center.y;
  const labelPoint = info.isDirectory() ? null : await ocrFilenamePoint(checked.path);
  if (labelPoint) {
    x = labelPoint.x;
    y = labelPoint.y;
  } else if (!info.isDirectory()) {
    warnings.push("Filename label was not found by OCR; used the file-manager window centre.");
  }
  const error = await checkPointerBounds(x, y);
  if (error) return { ok: false, error };
  return {
    ok: true,
    target: {
      x, y, kind: "path", selector, warnings,
      description: target.label || basename(checked.path),
    },
  };
}

const activeModifiers = new Set<string>();
let cleanupInstalled = false;

/** Release modifiers and every virtual button if the process is interrupted. */
export async function releaseGestureInputs(): Promise<void> {
  if (activeModifiers.size) {
    await setVirtualModifiers([...activeModifiers], false).catch(() => {});
    activeModifiers.clear();
  }
  await virtualPointer(["button 1 0", "button 2 0", "button 3 0"]).catch(() => {});
}

export function installGestureCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void releaseGestureInputs();
    });
  }
}

export interface DragGestureOptions {
  source: GestureTarget;
  destination: GestureTarget;
  button?: "left" | "middle" | "right";
  duration_ms?: number;
  hover_ms?: number;
  modifiers?: string[];
  mode?: InputMode;
  context?: string;
  wait_ms?: number;
  /** Pause between button press and motion; defaults to the planned value. */
  hold_pause_ms?: number;
  /** Set false for non-destructive gestures such as text selection. */
  checkConflict?: boolean;
}

/** Resolve both ends, hold modifiers, then run the shared registered drag engine. */
export async function runDragGesture(options: DragGestureOptions): Promise<{
  ok: boolean;
  error?: string;
  from?: ResolvedTarget;
  to?: ResolvedTarget;
  plan?: GesturePlan;
  fallback?: string;
  conflict?: ClipboardConflict;
}> {
  const fromResult = await resolveGestureTarget(options.source);
  if (!fromResult.ok) return { ok: false, error: fromResult.error };
  const toResult = await resolveGestureTarget(options.destination);
  if (!toResult.ok) return { ok: false, error: toResult.error };
  const from = fromResult.target;
  const to = toResult.target;
  const plan = planGestureDrag([from.x, from.y], [to.x, to.y]);
  if (plan.distancePx < DRAG_MIN_DISTANCE_PX) {
    return {
      ok: false,
      error: `Drag distance ${plan.distancePx}px is below the ${DRAG_MIN_DISTANCE_PX}px minimum; use distinct targets.`,
      from, to, plan,
    };
  }
  const modifiers = [...new Set((options.modifiers || []).map((m) => m.trim()).filter(Boolean))];
  const held = await setVirtualModifiers(modifiers, true);
  if (!held.ok) return { ok: false, error: held.error || "could not hold modifiers", from, to, plan };
  for (const modifier of modifiers) activeModifiers.add(modifier);
  try {
    const dragged = await performMouseDrag({
      from_x: from.x,
      from_y: from.y,
      to_x: to.x,
      to_y: to.y,
      button: options.button || "left",
      duration_ms: options.duration_ms ?? Math.max(400, Math.min(1800, plan.distancePx * 2)),
      hover_ms: options.hover_ms ?? plan.hoverMs,
      hold_pause_ms: options.hold_pause_ms ?? plan.holdPauseMs,
      mode: options.mode ?? getMode(),
    });
    if (!dragged.ok) return { ok: false, error: dragged.error, from, to, plan, fallback: dragged.fallback };
    await sleep(options.wait_ms ?? 700);
    const conflict = options.checkConflict === false ? null : await checkScreenConflict();
    return { ok: true, from, to, plan, fallback: dragged.fallback, conflict: conflict || undefined };
  } finally {
    await setVirtualModifiers(modifiers, false).catch(() => {});
    for (const modifier of modifiers) activeModifiers.delete(modifier);
  }
}

/** Re-export rarely used extension helper from a single gesture module. */
export function extensionOf(path: string): string {
  return extname(path).toLowerCase();
}
