/**
 * Operator layer: one canonical action vocabulary mapped onto the server's
 * existing, guarded input engines. No input bypasses the idle guard, focus
 * rules, human timing or verification path.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { captureFilename } from "../capture.js";
import { audit, pathAllowed, SCREENSHOT_DIR, type InputMode } from "../config.js";
import { currentCursorPosition, moveCursor, requireControl, screenExtent } from "../cursor.js";
import {
  fail, imagesResult, isUserActive, sleep, textResult, UNTRUSTED_SCREEN_NOTE, USER_ACTIVE_MESSAGE,
} from "../lib.js";
import {
  normalizeAction, OPERATOR_ACTIONS, operatorResult, orderActions, resizeCoordinates, screenshotHash,
  verifyFrames, type OperatorActionName, type OperatorResult,
} from "../operator-actions.js";
import { dependencyMissingAny, firstAvailable } from "../deps.js";
import { capture } from "./screen.js";
import {
  performMouseButton, performMouseClick, performMouseDrag, performMouseScroll,
  performKeyPress, performTypeText,
} from "./input.js";
import { focusSelector, windowRegion } from "./window.js";

const MODE = z.enum(["human", "agent"]).optional().describe("Override the global input mode for this");

const POINT = z.union([
  z.tuple([z.number(), z.number()]),
  z.string().min(1).max(100),
]);

const REGION = z.strictObject({
  x: z.number(), y: z.number(),
  width: z.number().min(1), height: z.number().min(1),
});

const SCHEMA = z.strictObject({
  action: z.string().min(1).max(60),
  window: z.string().min(1).default("activewindow"),
  x: z.number().optional(),
  y: z.number().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  point: POINT.optional(),
  end_point: POINT.optional(),
  normalized: z.boolean().default(false),
  region: REGION.optional(),
  button: z.enum(["left", "middle", "right"]).default("left"),
  count: z.number().int().min(1).max(5).default(1),
  text: z.string().max(10_000).optional(),
  keys: z.array(z.string().min(1)).max(6).optional(),
  direction: z.enum(["up", "down", "left", "right"]).default("down"),
  amount: z.number().int().min(1).max(20).default(3),
  hold_ms: z.number().int().min(0).max(5000).default(0),
  choices: z.number().int().min(1).max(64).default(1),
  path_model: z.enum(["sigma", "minjerk", "curved"]).optional(),
  verify: z.boolean().default(false),
  include_cursor: z.boolean().default(false),
  verify_delay_ms: z.number().int().min(0).max(2000).default(250),
  save_path: z.string().min(1).max(1000).optional(),
  seconds: z.number().int().min(0).max(3600).default(1),
  mode: MODE,
});

type Args = z.infer<typeof SCHEMA>;

function userActive(error?: string): boolean {
  return isUserActive(error);
}

/** Honest "no input was sent" result, including the unified retry-later answer. */
function skipped(action: string, error?: string): OperatorResult {
  return operatorResult(action, "No input was sent.", { error: error || USER_ACTIVE_MESSAGE });
}

function retryLater(error?: string): OperatorResult {
  return skipped("operator", error);
}

/** Operator actions that send input or change focus; screenshot and wait stay side-effect free. */
const CONTROL_ACTIONS: ReadonlySet<OperatorActionName> = new Set(
  OPERATOR_ACTIONS.filter((name) => name !== "screenshot" && name !== "wait")
);

/** Focus the intended window; 'activewindow' is verified without refocusing. */
async function bindWindow(selector: string): Promise<string | null> {
  if (selector.trim().toLowerCase() !== "activewindow") {
    return await focusSelector(selector);
  }
  const active = await windowRegion("activewindow");
  return active.ok ? null : active.error;
}

interface PointBox {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

async function pointBox(args: Args): Promise<PointBox> {
  if (args.region) return args.region;
  if (args.normalized && args.window.trim().toLowerCase() !== "activewindow") {
    const resolved = await windowRegion(args.window);
    if (resolved.ok) return { width: resolved.region.width, height: resolved.region.height, x: resolved.region.x, y: resolved.region.y };
  }
  const [width, height] = await screenExtent();
  return { width, height };
}

async function resolvePoint(
  raw: [number, number] | string | undefined,
  fallbackX: number | undefined,
  fallbackY: number | undefined,
  args: Args
): Promise<{ ok: true; x: number; y: number; source: string } | { ok: false; error: string }> {
  if (raw === undefined) {
    if (fallbackX !== undefined && fallbackY !== undefined) {
      if (args.normalized) {
        const box = await pointBox(args);
        const converted = resizeCoordinates({ x: fallbackX, y: fallbackY }, box, { box });
        if (!converted.ok) return converted;
        return { ok: true, ...converted.point, source: converted.source };
      }
      return { ok: true, x: Math.round(fallbackX), y: Math.round(fallbackY), source: "pixels" };
    }
    const [x, y] = await currentCursorPosition();
    return { ok: true, x, y, source: "current-pointer" };
  }
  const box = await pointBox(args);
  const converted = resizeCoordinates(raw, box, {
    normalized: args.normalized,
    box: { x: box.x, y: box.y },
  });
  return converted.ok ? { ok: true, ...converted.point, source: converted.source } : converted;
}

async function captureFrame(includeCursor: boolean): Promise<Buffer> {
  return await capture({ format: "png", scale: 1, includeCursor });
}

async function saveScreenshot(buffer: Buffer, requested?: string): Promise<string | null> {
  const path = requested || join(SCREENSHOT_DIR, captureFilename("shot", "png"));
  const checked = pathAllowed(path);
  if (!checked.ok) return `Screenshot path rejected: ${checked.reason}`;
  try {
    await mkdir(dirname(checked.path), { recursive: true });
    await writeFile(checked.path, buffer);
    return null;
  } catch (e) {
    return `Could not save screenshot: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function missing(action: OperatorActionName, field: string): OperatorResult {
  return operatorResult(action, "No input was sent.", { error: `${field} is required for ${action}.` });
}

type DispatchResult = OperatorResult & { image?: Buffer };

async function dispatch(action: OperatorActionName, args: Args, skipControl = false): Promise<DispatchResult> {
  const mode = args.mode;
  if (CONTROL_ACTIONS.has(action)) {
    // The idle guard runs before any focus change, so a strict window selector
    // cannot slip past the user-activity gate either. operator_sequence may
    // check once up front with guard_once for speed; default remains per-step.
    if (!skipControl) {
      const control = await requireControl();
      if (!control.ok) return skipped(action, control.error);
    }
    const focusError = await bindWindow(args.window);
    if (focusError) return skipped(action, focusError);
  }

  if (action === "screenshot") {
    const backend = await firstAvailable(["grim", "import"]);
    if (!backend) {
      return operatorResult(action, "Screenshot not returned.", { error: dependencyMissingAny(["grim", "import"], "screenshot") });
    }
    const frame = await captureFrame(args.include_cursor);
    const saved = args.save_path ? await saveScreenshot(frame, args.save_path) : null;
    if (saved) return operatorResult(action, "Screenshot not returned.", { error: saved });
    return {
      ...operatorResult(
        action,
        `Captured ${frame.length} PNG byte(s)${args.save_path ? ` and saved to ${args.save_path}` : ""}. Untrusted screen content.`
      ),
      image: frame,
    };
  }

  if (action === "wait") {
    const seconds = Math.max(0, Math.min(3600, Math.round(args.seconds ?? 1)));
    await sleep(seconds * 1000);
    return operatorResult(action, `Waited ${seconds} second(s).`, {});
  }

  if (action === "type" || action === "press" || action === "hotkey") {
    if (action === "type" && !args.text) return missing(action, "text");
    if (action !== "type" && (!args.keys || !args.keys.length)) return missing(action, "keys");
    // The focus was just bound/verified; do not let the shared helper refocus.
    const asActive = { ...args, window: "activewindow" };
    if (action === "type") {
      const r = await performTypeText({
        text: args.text!, mode, humanize_errors: false, skipControl: true,
      });
      return operatorResult(action, r.ok ? "Typed into the bound window." : "Typing failed.", {
        error: r.error,
      });
    }
    const r = await performKeyPress({
      keys: args.keys!, hold_ms: args.hold_ms, choices: args.choices,
      window: asActive.window, mode, skipControl: true,
    });
    return operatorResult(action, r.ok ? `Sent ${r.combo || "key"} to the bound window.` : "Key send failed.", {
      error: r.error,
    });
  }

  if (
    action === "mouse_move" || action === "click" || action === "double_click" ||
    action === "right_click" || action === "middle_click" || action === "mouse_down"
  ) {
    const point = await resolvePoint(args.point, args.x, args.y, args);
    if (!point.ok) return operatorResult(action, "No input was sent.", { error: point.error });
    if (action === "mouse_move") {
      const r = await moveCursor(point.x, point.y, { pathModel: args.path_model, mode, skipControl: true });
      return operatorResult(action, `Moved cursor ${r.from.join(",")} → ${r.to.join(",")}.`, {
        error: r.error,
      });
    }
    if (action === "mouse_down") {
      const moved = await moveCursor(point.x, point.y, { pathModel: args.path_model, mode, skipControl: true });
      if (moved.error) return operatorResult(action, "No input was sent.", { error: moved.error });
      const r = await performMouseButton(args.button, true, true);
      return operatorResult(action, `${args.button} button held until mouse_up or process cleanup.`, {
        error: r.error,
      });
    }
    const r = await performMouseClick({
      button: action === "right_click" ? "right" : action === "middle_click" ? "middle" : args.button,
      x: point.x, y: point.y, count: action === "double_click" ? 2 : args.count,
      choices: args.choices, mode, hold_ms: args.hold_ms, skipControl: true,
    });
    if (userActive(r.error)) return retryLater(r.error);
    return operatorResult(
      action,
      `${action === "double_click" ? "Double" : action === "right_click" ? "Right" : action === "middle_click" ? "Middle" : "Left"} click sent at ${point.x},${point.y}.`,
      { error: r.error }
    );
  }

  if (action === "mouse_up") {
    const r = await performMouseButton(args.button, false, true);
    return operatorResult(action, `${args.button} button released.`, { error: r.error });
  }

  if (action === "drag") {
    const from = await resolvePoint(args.point, args.x, args.y, args);
    if (!from.ok) return operatorResult(action, "No input was sent.", { error: from.error });
    if (args.end_point === undefined && args.x2 === undefined && args.y2 === undefined) {
      return operatorResult(action, "No input was sent.", {
        error: "Drag requires an explicit end point (end_point or x2/y2).",
      });
    }
    const to = await resolvePoint(args.end_point, args.x2, args.y2, args);
    if (!to.ok) return operatorResult(action, "No input was sent.", { error: to.error });
    const r = await performMouseDrag({
      from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y,
      button: args.button, mode, skipControl: true,
    });
    if (userActive(r.error)) return retryLater(r.error);
    return operatorResult(action, `Dragged ${args.button} button from ${from.x},${from.y} to ${to.x},${to.y}.`, {
      error: r.error,
    });
  }

  if (action === "select") {
    const from = await resolvePoint(args.point, args.x, args.y, args);
    if (!from.ok) return operatorResult(action, "No input was sent.", { error: from.error });
    if (args.end_point === undefined && args.x2 === undefined && args.y2 === undefined) {
      return operatorResult(action, "No input was sent.", {
        error: "Text selection requires an explicit end point (end_point or x2/y2).",
      });
    }
    const to = await resolvePoint(args.end_point, args.x2, args.y2, args);
    if (!to.ok) return operatorResult(action, "No input was sent.", { error: to.error });
    const r = await performMouseDrag({
      from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y,
      button: args.button, mode, skipControl: true,
    });
    if (userActive(r.error)) return retryLater(r.error);
    return operatorResult(action, `Selected text from ${from.x},${from.y} to ${to.x},${to.y}.`, { error: r.error });
  }

  if (action === "scroll") {
    const point = args.point || args.x !== undefined || args.y !== undefined
      ? await resolvePoint(args.point, args.x, args.y, args)
      : null;
    if (point && !point.ok) return operatorResult(action, "No input was sent.", { error: point.error });
    const r = await performMouseScroll({
      direction: args.direction, amount: args.amount,
      x: point?.ok ? point.x : undefined, y: point?.ok ? point.y : undefined, mode, skipControl: true,
    });
    if (userActive(r.error)) return retryLater(r.error);
    return operatorResult(action, `Scrolled ${args.direction} ${args.amount} step(s).`, { error: r.error });
  }

  return operatorResult(action, "No input was sent.", { error: `No dispatcher for ${action}.` });
}

async function execute(args: Args, skipControl = false): Promise<DispatchResult> {
  const action = normalizeAction(args.action);
  if (!action) {
    return operatorResult(args.action, "No input was sent.", {
      error: `Unknown operator action: ${JSON.stringify(args.action)}`,
    });
  }
  let before: Buffer | undefined;
  let hashBefore = "";
  if (args.verify && action !== "screenshot" && action !== "wait") {
    try {
      before = await captureFrame(args.include_cursor);
      hashBefore = screenshotHash(before);
    } catch (e) {
      return operatorResult(action, "No input was sent.", {
        error: `Verification capture failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  const result = await dispatch(action, args, skipControl);
  if (before && result.success && action !== "wait") {
    await sleep(args.verify_delay_ms);
    try {
      const after = await captureFrame(args.include_cursor);
      result.verification = verifyFrames(before, after);
      if (!result.verification.visibleChange) {
        result.effect += "; no_visible_change";
      }
    } catch (e) {
      const message = `Verification capture failed: ${e instanceof Error ? e.message : String(e)}`;
      // A failed post-action capture must never be reported as "no visible change".
      result.verification = { hashBefore, hashAfter: "", visibleChange: false, reason: "capture_failed" };
      result.success = false;
      result.error = message;
      result.effect += "; verification capture failed";
    }
  }
  return result;
}

const STEP = SCHEMA.omit({ window: true, mode: true, choices: true, path_model: true }).extend({
  window: z.string().min(1).optional(),
});

const SEQUENCE = z.strictObject({
  steps: z.array(STEP).min(1).max(20),
  window: z.string().min(1).default("activewindow"),
  mode: MODE,
  delay_ms: z.number().int().min(0).max(5000).default(0),
  stop_on_error: z.boolean().default(true),
  stop_on_no_change: z.boolean().default(false),
  guard_once: z.boolean().default(false),
});

type SequenceArgs = z.infer<typeof SEQUENCE>;

function renderSequence(results: DispatchResult[], stopped: string | null): string {
  const payload = {
    success: results.every((r) => r.success),
    completed: results.length,
    ...(stopped ? { stopped } : {}),
    steps: results.map((r, index) => ({
      index,
      action: r.action,
      success: r.success,
      effect: r.effect,
      ...(r.error ? { error: r.error } : {}),
      ...(r.verification ? { verification: r.verification } : {}),
    })),
  };
  const text = JSON.stringify(payload);
  const touchesScreen = results.some((r) => r.effect.includes("screen") || r.verification);
  return touchesScreen ? `${text}\n${UNTRUSTED_SCREEN_NOTE}` : text;
}

async function executeSequence(args: SequenceArgs): Promise<{ result: OperatorResult; results: DispatchResult[]; images: Buffer[]; stopped: string | null }> {
  const results: DispatchResult[] = [];
  const images: Buffer[] = [];
  let stopped: string | null = null;
  let prechecked = false;
  if (args.guard_once) {
    const control = await requireControl();
    if (!control.ok) {
      const result = skipped("sequence", control.error);
      return { result, results: [result], images, stopped: "guard once failed" };
    }
    prechecked = true;
  }
  for (let index = 0; index < args.steps.length; index++) {
    const raw = args.steps[index]!;
    const step: Args = { ...raw, window: raw.window ?? args.window, mode: args.mode, choices: 1 } as Args;
    const result = await execute(step, prechecked);
    results.push(result);
    if (result.image && images.length < 4) images.push(result.image);
    if (!result.success && args.stop_on_error) {
      stopped = `step ${index} failed`;
      break;
    }
    if (args.stop_on_no_change && result.verification && !result.verification.visibleChange) {
      stopped = `step ${index} made no visible change`;
      break;
    }
    if (args.delay_ms > 0 && index < args.steps.length - 1) await sleep(args.delay_ms);
  }
  return {
    result: { success: results.every((r) => r.success), action: "sequence", effect: `${results.length} step(s)` },
    results,
    images,
    stopped,
  };
}

function render(result: OperatorResult): string {
  const lines = [
    JSON.stringify({
      success: result.success,
      action: result.action,
      effect: result.effect,
      ...(result.error ? { error: result.error } : {}),
      ...(result.verification ? { verification: result.verification } : {}),
    }),
  ];
  if (result.effect.includes("screen") || result.verification) lines.push(UNTRUSTED_SCREEN_NOTE);
  return lines.join("\n");
}

export function registerOperatorTools(server: McpServer): void {
  server.registerTool(
    "operator_action",
    {
      title: "Run a normalized operator action",
      description:
        "WHAT: run one GUI action. WHEN: cross-app UI. RETURNS: success,effect,error,verification.",
      inputSchema: SCHEMA,
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const result = await execute(args);
      await audit("operator_action", {
        action: args.action, window: args.window, normalized: args.normalized,
        verify: args.verify, include_cursor: args.include_cursor,
        path_model: args.path_model, mode: args.mode, seconds: args.seconds,
      }, result.success);
      if (result.image) {
        return imagesResult(render(result), [{ data: result.image.toString("base64"), mimeType: "image/png" }]);
      }
      return result.success ? textResult(render(result)) : fail(render(result));
    }
  );

  server.registerTool(
    "operator_sequence",
    {
      title: "Run several operator actions in one call",
      description:
        "WHAT: run up to 20 GUI actions in order. WHEN: multi-step work. RETURNS: per-step result+screenshots.",
      inputSchema: SEQUENCE,
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const started = Date.now();
      const run = await executeSequence(args);
      await audit("operator_sequence", {
        actions: args.steps.map((step) => step.action),
        completed: run.result.effect,
        stopped: run.stopped,
        delay_ms: args.delay_ms,
        mode: args.mode,
        duration_ms: Date.now() - started,
      }, run.result.success);
      const text = renderSequence(run.results, run.stopped);
      if (run.images.length > 0) {
        return imagesResult(text, run.images.map((image) => ({ data: image.toString("base64"), mimeType: "image/png" })));
      }
      return run.result.success ? textResult(text) : fail(text);
    }
  );

  server.registerTool(
    "operator_actions",
    {
      title: "List operator actions in canonical order",
      description:
        "Return the canonical operator action registry and alias table order without sending input. " +
        "Use this to normalize model-produced action names before calling operator_action.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const ordered = orderActions([...OPERATOR_ACTIONS]);
      return textResult(JSON.stringify(ordered.ok ? ordered.actions : []));
    }
  );
}
