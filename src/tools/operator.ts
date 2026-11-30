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

const MODE = z.enum(["human", "agent"]).optional()
  .describe("Override the global input mode for this call only");

const POINT = z.union([
  z.tuple([z.number().int(), z.number().int()]),
  z.string().min(1).max(100),
]).describe("Target point as [x,y] or 'x,y'");

const REGION = z.strictObject({
  x: z.number().int(), y: z.number().int(),
  width: z.number().int().min(1), height: z.number().int().min(1),
});

const SCHEMA = z.strictObject({
  action: z.string().min(1).max(60).describe("Canonical or aliased action name"),
  window: z.string().min(1).default("activewindow")
    .describe("Strict Hyprland selector to focus and bind this action to"),
  x: z.number().int().optional().describe("Absolute or normalized X"),
  y: z.number().int().optional().describe("Absolute or normalized Y"),
  x2: z.number().int().optional().describe("Drag destination X"),
  y2: z.number().int().optional().describe("Drag destination Y"),
  point: POINT.optional().describe("Target point; takes precedence over x/y"),
  end_point: POINT.optional().describe("Drag destination point"),
  normalized: z.boolean().default(false)
    .describe("Interpret points as a 0..1000 grid (or 0..1 ratios) relative to window/region"),
  region: REGION.optional().describe("Logical box used when converting normalized coordinates"),
  button: z.enum(["left", "middle", "right"]).default("left").describe("Mouse button"),
  count: z.number().int().min(1).max(5).default(1).describe("Click count"),
  text: z.string().max(10_000).optional().describe("Text for action:'type'"),
  keys: z.array(z.string().min(1)).max(6).optional().describe("Keys for action:'press' or 'hotkey'"),
  direction: z.enum(["up", "down", "left", "right"]).default("down")
    .describe("Scroll direction"),
  amount: z.number().int().min(1).max(20).default(3).describe("Scroll steps"),
  hold_ms: z.number().int().min(0).max(5000).default(0).describe("Key or button hold time"),
  choices: z.number().int().min(1).max(64).default(1)
    .describe("Visible choices for human decision timing"),
  path_model: z.enum(["sigma", "minjerk", "curved"]).optional()
    .describe("Optional mouse trajectory model for this action"),
  verify: z.boolean().default(false)
    .describe("Hash a frame before and after and report no_visible_change honestly"),
  include_cursor: z.boolean().default(false)
    .describe("Include the pointer in captured frames; needed to verify mouse_move"),
  verify_delay_ms: z.number().int().min(0).max(2000).default(250)
    .describe("Wait this long after the action before the verification capture"),
  save_path: z.string().min(1).max(1000).optional()
    .describe("Optional path for the screenshot returned by action:'screenshot'"),
  seconds: z.number().int().min(0).max(3600).default(1)
    .describe("Seconds to wait for (action:'wait')"),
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
      return { ok: true, x: fallbackX, y: fallbackY, source: "pixels" };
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

async function dispatch(action: OperatorActionName, args: Args): Promise<DispatchResult> {
  const mode = args.mode;
  if (CONTROL_ACTIONS.has(action)) {
    // The idle guard runs before any focus change, so a strict window selector
    // cannot slip past the user-activity gate either.
    const control = await requireControl();
    if (!control.ok) return skipped(action, control.error);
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
        text: args.text!, mode, humanize_errors: false,
      });
      return operatorResult(action, r.ok ? "Typed into the bound window." : "Typing failed.", {
        error: r.error,
      });
    }
    const r = await performKeyPress({
      keys: args.keys!, hold_ms: args.hold_ms, choices: args.choices,
      window: asActive.window, mode,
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
      const r = await moveCursor(point.x, point.y, { pathModel: args.path_model, mode });
      return operatorResult(action, `Moved cursor ${r.from.join(",")} → ${r.to.join(",")}.`, {
        error: r.error,
      });
    }
    if (action === "mouse_down") {
      const moved = await moveCursor(point.x, point.y, { pathModel: args.path_model, mode });
      if (moved.error) return operatorResult(action, "No input was sent.", { error: moved.error });
      const r = await performMouseButton(args.button, true);
      return operatorResult(action, `${args.button} button held until mouse_up or process cleanup.`, {
        error: r.error,
      });
    }
    const r = await performMouseClick({
      button: action === "right_click" ? "right" : action === "middle_click" ? "middle" : args.button,
      x: point.x, y: point.y, count: action === "double_click" ? 2 : args.count,
      choices: args.choices, mode, hold_ms: args.hold_ms,
    });
    if (userActive(r.error)) return retryLater(r.error);
    return operatorResult(
      action,
      `${action === "double_click" ? "Double" : action === "right_click" ? "Right" : action === "middle_click" ? "Middle" : "Left"} click sent at ${point.x},${point.y}.`,
      { error: r.error }
    );
  }

  if (action === "mouse_up") {
    const r = await performMouseButton(args.button, false);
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
      button: args.button, mode,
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
      button: args.button, mode,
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
      x: point?.ok ? point.x : undefined, y: point?.ok ? point.y : undefined, mode,
    });
    if (userActive(r.error)) return retryLater(r.error);
    return operatorResult(action, `Scrolled ${args.direction} ${args.amount} step(s).`, { error: r.error });
  }

  return operatorResult(action, "No input was sent.", { error: `No dispatcher for ${action}.` });
}

async function execute(args: Args): Promise<DispatchResult> {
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
  const result = await dispatch(action, args);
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
        "Dispatch one UI-TARS-style action through the existing guarded input engines. " +
        "Supports mouse_move, click, double_click, right_click, middle_click, mouse_down/up, drag, " +
        "select, scroll, type, press, hotkey, screenshot and wait. " +
        "Set normalized:true for 0..1000 coordinates and verify:true for honest before/after frame hashing. " +
        "Example: operator_action({action:'click', point:[500,500], normalized:true, window:'activewindow'}).",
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
