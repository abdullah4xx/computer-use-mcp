/**
 * Pure action vocabulary, aliases, coordinate conversion and result contract
 * for the operator layer. This file performs no desktop input and spawns no
 * processes; the dispatcher in tools/operator.ts owns all I/O.
 *
 * Attribution (see NOTICE):
 *   bytedance/UI-TARS-desktop — unified action names and ordering.
 *     Copyright (c) 2025 Bytedance, Inc. and its affiliates, Apache-2.0.
 *   simular-ai/Agent-S — resize_coordinates() idea (1000x1000 grid -> pixels).
 *     Apache-2.0. Only the coordinate idea is used here; no exec/pyautogui/wmctrl.
 */
import { createHash } from "node:crypto";

/** Canonical operator actions, in the order UI-TARS applies a bounded batch. */
export const OPERATOR_ACTIONS = [
  "mouse_move", "click", "double_click", "right_click", "middle_click", "mouse_down",
  "mouse_up", "drag", "select", "scroll", "type", "press", "hotkey", "screenshot", "wait",
] as const;

export type OperatorActionName = (typeof OPERATOR_ACTIONS)[number];

const ALIASES: Record<string, OperatorActionName> = {
  move: "mouse_move", mousemove: "mouse_move", pointer_move: "mouse_move",
  left_click: "click", leftclick: "click", single_click: "click", tap: "click",
  doubleclick: "double_click", double: "double_click",
  rightclick: "right_click", context_click: "right_click", contextclick: "right_click",
  middleclick: "middle_click", middlebutton: "middle_click",
  down: "mouse_down", mousedown: "mouse_down", press_mouse: "mouse_down",
  up: "mouse_up", mouseup: "mouse_up", release_mouse: "mouse_up",
  mousedrag: "drag", drag_to: "drag",
  textselect: "select", text_select: "select", select_text: "select", select: "select",
  wheel: "scroll", scroll_by: "scroll",
  input_text: "type", inputtext: "type", write: "type", enter_text: "type",
  key: "press", keypress: "press", key_press: "press",
  key_combination: "hotkey", shortcut: "hotkey", keys: "hotkey",
  capture_screen: "screenshot", capture_screenshot: "screenshot",
};

function canonicalKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, "_");
}

/** Normalize an action name without guessing unknown actions. */
export function normalizeAction(raw: string): OperatorActionName | null {
  const key = canonicalKey(raw);
  if ((OPERATOR_ACTIONS as readonly string[]).includes(key)) return key as OperatorActionName;
  return ALIASES[key] ?? null;
}

export interface PointInput {
  x: number;
  y: number;
}

export interface ScreenBox {
  width: number;
  height: number;
}

export type ResizeResult =
  | {
      ok: true;
      point: { x: number; y: number };
      /** How the source coordinates were interpreted, for honest reporting. */
      source: "normalized-1000" | "normalized-ratio" | "pixels";
    }
  | { ok: false; error: string };

function coordinate(raw: number | string | undefined, label: string): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

/**
 * Agent-S resize_coordinates() equivalent: a 0..1000 grid maps to the target
 * box; values in 0..1 are treated as ratios. Pixel input passes through
 * unchanged. Coordinates are clamped into the box so a model cannot aim offscreen.
 */
export function resizeCoordinates(
  raw: PointInput | [number, number] | string | undefined | null,
  screen: ScreenBox,
  options: { normalized?: boolean; box?: { x?: number; y?: number } } = {}
): ResizeResult {
  if (!raw || screen.width <= 0 || screen.height <= 0) {
    return { ok: false, error: "resizeCoordinates needs a point and a positive screen size." };
  }
  let xValue: number | string | undefined;
  let yValue: number | string | undefined;
  if (Array.isArray(raw)) {
    [xValue, yValue] = raw;
  } else if (typeof raw === "string") {
    const parts = raw.split(/[\s,]+/).filter(Boolean);
    if (parts.length !== 2) return { ok: false, error: `Point must be "x,y", got ${JSON.stringify(raw)}.` };
    [xValue, yValue] = parts;
  } else {
    xValue = raw.x;
    yValue = raw.y;
  }
  const x = coordinate(xValue, "x");
  const y = coordinate(yValue, "y");
  if (x === null || y === null) return { ok: false, error: "Point coordinates must be finite numbers." };

  const originX = options.box?.x ?? 0;
  const originY = options.box?.y ?? 0;
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(value)));
  if (options.normalized === false) {
    return {
      ok: true,
      point: { x: originX + clamp(x, screen.width - 1), y: originY + clamp(y, screen.height - 1) },
      source: "pixels",
    };
  }
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) {
    return {
      ok: true,
      point: { x: originX + clamp(x * screen.width, screen.width - 1), y: originY + clamp(y * screen.height, screen.height - 1) },
      source: "normalized-ratio",
    };
  }
  if (x < 0 || x > 1000 || y < 0 || y > 1000) {
    return { ok: false, error: "Normalized coordinates must be in 0..1000 (or 0..1 ratios)." };
  }
  return {
    ok: true,
    point: { x: originX + clamp((x / 1000) * screen.width, screen.width - 1), y: originY + clamp((y / 1000) * screen.height, screen.height - 1) },
    source: "normalized-1000",
  };
}

/** Stable action ordering for a batch, with unknown names rejected. */
export function orderActions(raw: string[]): { ok: true; actions: OperatorActionName[] } | { ok: false; error: string } {
  const actions: OperatorActionName[] = [];
  for (const item of raw) {
    const action = normalizeAction(item);
    if (!action) return { ok: false, error: `Unknown operator action: ${JSON.stringify(item)}` };
    actions.push(action);
  }
  const rank = new Map(OPERATOR_ACTIONS.map((name, index) => [name, index]));
  actions.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  return { ok: true, actions };
}

export interface OperatorVerification {
  hashBefore: string;
  hashAfter: string;
  visibleChange: boolean;
  reason?: "no_visible_change" | "capture_failed";
}

export interface OperatorResult {
  success: boolean;
  action: string;
  effect: string;
  error?: string;
  verification?: OperatorVerification;
}

export function operatorResult(
  action: string,
  effect: string,
  options: { error?: string; verification?: OperatorVerification } = {}
): OperatorResult {
  return {
    success: !options.error,
    action,
    effect,
    ...(options.error ? { error: options.error } : {}),
    ...(options.verification ? { verification: options.verification } : {}),
  };
}

/** Hash a captured frame; equal hashes mean no visible change in that capture. */
export function screenshotHash(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function verifyFrames(before: Buffer, after: Buffer): OperatorVerification {
  const hashBefore = screenshotHash(before);
  const hashAfter = screenshotHash(after);
  const visibleChange = hashBefore !== hashAfter;
  return { hashBefore, hashAfter, visibleChange, ...(visibleChange ? {} : { reason: "no_visible_change" as const }) };
}
