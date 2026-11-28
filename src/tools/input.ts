import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  AGENT_CURSOR_STEPS,
  AGENT_MOVE_DURATION_MS,
  audit,
  getMode,
  PASTE_MODIFIERS,
  setMode,
  TYPE_GAP_MS,
  USER_IDLE_MAX_WAIT_MS,
  USER_IDLE_MS,
  type InputMode,
} from "../config.js";
import { guardUserInput, noteAgentMotion, waitForUserIdle } from "../activity.js";
import { restoreClipboard, saveClipboard, writeClipboard } from "../clipboard.js";
import { clickTimings, scrollNotches, typingDelaysMs } from "../human.js";
import { focusSelector } from "./window.js";
import { captureLayout, restoreLayout } from "../session.js";
import {
  currentCursorPosition,
  requireControl,
  getCursorState,
  humanMoveLines,
  movementLines,
  moveCursor,
  pointerCoords,
  screenExtent,
  setAgentCursorEnabled,
  virtualKeyboard,
  virtualPointer,
  xtest,
} from "../cursor.js";
import { fail, sleep, textResult } from "../lib.js";

const MODS = new Set(["ctrl", "control", "shift", "alt", "super", "meta", "mod"]);

// Hyprland 0.55's Lua send_shortcut/send_key_state expect libinput-style key
// names. Bare letters are inconsistent (A works, V does not), so always use
// the canonical KEY_* form.
const KEY_ALIASES: Record<string, string> = {
  enter: "KEY_ENTER", return: "KEY_ENTER", esc: "KEY_ESC", escape: "KEY_ESC",
  del: "KEY_DELETE", delete: "KEY_DELETE", backspace: "KEY_BACKSPACE",
  tab: "KEY_TAB", space: "KEY_SPACE", up: "KEY_UP", down: "KEY_DOWN",
  left: "KEY_LEFT", right: "KEY_RIGHT", home: "KEY_HOME", end: "KEY_END",
  pageup: "KEY_PAGEUP", pagedown: "KEY_PAGEDOWN", pgup: "KEY_PAGEUP",
  pgdn: "KEY_PAGEDOWN", insert: "KEY_INSERT", capslock: "KEY_CAPSLOCK",
  numlock: "KEY_NUMLOCK", scrolllock: "KEY_SCROLLLOCK",
  f1: "KEY_F1", f2: "KEY_F2", f3: "KEY_F3", f4: "KEY_F4", f5: "KEY_F5",
  f6: "KEY_F6", f7: "KEY_F7", f8: "KEY_F8", f9: "KEY_F9", f10: "KEY_F10",
  f11: "KEY_F11", f12: "KEY_F12",
  equal: "KEY_EQUAL", minus: "KEY_MINUS", comma: "KEY_COMMA",
  period: "KEY_DOT", dot: "KEY_DOT", slash: "KEY_SLASH", backslash: "KEY_BACKSLASH",
  semicolon: "KEY_SEMICOLON", quote: "KEY_APOSTROPHE", apostrophe: "KEY_APOSTROPHE",
  grave: "KEY_GRAVE", bracketleft: "KEY_LEFTBRACE", bracketright: "KEY_RIGHTBRACE",
  print: "KEY_PRINT", pause: "KEY_PAUSE", menu: "KEY_MENU",
};

/** Aliases whose symbol needs SHIFT on a normal US layout. */
const SHIFTED_ALIASES: Record<string, string> = {
  exclam: "KEY_1", at: "KEY_2", hash: "KEY_3", dollar: "KEY_4", percent: "KEY_5",
  ampersand: "KEY_7", asterisk: "KEY_8", parenleft: "KEY_9", parenright: "KEY_0",
  underscore: "KEY_MINUS", plus: "KEY_EQUAL", braceleft: "KEY_LEFTBRACE",
  braceright: "KEY_RIGHTBRACE", bar: "KEY_BACKSLASH", colon: "KEY_SEMICOLON",
  quotedbl: "KEY_APOSTROPHE", less: "KEY_COMMA", greater: "KEY_DOT",
  question: "KEY_SLASH", tilde: "KEY_GRAVE",
};

/** Unshifted punctuation that shares a key with a shifted symbol. */
const PLAIN_SYMBOLS: Record<string, string> = {
  ".": "KEY_DOT", ",": "KEY_COMMA", "-": "KEY_MINUS", "=": "KEY_EQUAL",
  ";": "KEY_SEMICOLON", "'": "KEY_APOSTROPHE", "[": "KEY_LEFTBRACE",
  "]": "KEY_RIGHTBRACE", "\\": "KEY_BACKSLASH", "`": "KEY_GRAVE",
  "/": "KEY_SLASH",
};

/** Shifted punctuation: character -> unshifted key plus SHIFT modifier. */
const SYMBOL_SPECS: Record<string, { key: string; mods: string }> = {
  "!": { key: "KEY_1", mods: "SHIFT" }, "@": { key: "KEY_2", mods: "SHIFT" },
  "#": { key: "KEY_3", mods: "SHIFT" }, "$": { key: "KEY_4", mods: "SHIFT" },
  "%": { key: "KEY_5", mods: "SHIFT" }, "^": { key: "KEY_6", mods: "SHIFT" },
  "&": { key: "KEY_7", mods: "SHIFT" }, "*": { key: "KEY_8", mods: "SHIFT" },
  "(": { key: "KEY_9", mods: "SHIFT" }, ")": { key: "KEY_0", mods: "SHIFT" },
  "_": { key: "KEY_MINUS", mods: "SHIFT" }, "+": { key: "KEY_EQUAL", mods: "SHIFT" },
  "{": { key: "KEY_LEFTBRACE", mods: "SHIFT" }, "}": { key: "KEY_RIGHTBRACE", mods: "SHIFT" },
  "|": { key: "KEY_BACKSLASH", mods: "SHIFT" }, ":": { key: "KEY_SEMICOLON", mods: "SHIFT" },
  '"': { key: "KEY_APOSTROPHE", mods: "SHIFT" }, "<": { key: "KEY_COMMA", mods: "SHIFT" },
  ">": { key: "KEY_DOT", mods: "SHIFT" }, "?": { key: "KEY_SLASH", mods: "SHIFT" },
  "~": { key: "KEY_GRAVE", mods: "SHIFT" },
};

function hyprKey(key: string): string {
  const lower = key.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower]!;
  if (/^key_[a-z0-9_]+$/i.test(key)) return key.toUpperCase();
  if (/^[a-z]$/.test(lower)) return `KEY_${lower.toUpperCase()}`;
  if (/^[0-9]$/.test(lower)) return `KEY_${lower}`;
  return key.toUpperCase();
}

function hyprMod(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "ctrl" || lower === "control") return "CTRL";
  if (lower === "shift") return "SHIFT";
  if (lower === "alt") return "ALT";
  if (lower === "super" || lower === "meta" || lower === "mod") return "SUPER";
  return "";
}

interface KeySpec { key: string; mods: string }

export function charSpec(ch: string): { key: string; mods: string } {
  if (ch === " ") return { key: "KEY_SPACE", mods: "" };
  if (ch === "\n") return { key: "KEY_ENTER", mods: "" };
  if (ch === "\t") return { key: "KEY_TAB", mods: "" };
  if (/^[a-z]$/.test(ch)) return { key: `KEY_${ch.toUpperCase()}`, mods: "" };
  if (/^[A-Z]$/.test(ch)) return { key: `KEY_${ch}`, mods: "SHIFT" };
  if (/^[0-9]$/.test(ch)) return { key: `KEY_${ch}`, mods: "" };
  if (PLAIN_SYMBOLS[ch]) return { key: PLAIN_SYMBOLS[ch]!, mods: "" };
  if (SYMBOL_SPECS[ch]) return SYMBOL_SPECS[ch]!;
  return { key: "", mods: "" };
}

const MOD_KEY: Record<string, string> = {
  CTRL: "KEY_LEFTCTRL",
  SHIFT: "KEY_LEFTSHIFT",
  ALT: "KEY_LEFTALT",
  SUPER: "KEY_LEFTMETA",
};

/** Translate a Hypr-style modifier list into virtual-keyboard down commands. */
function modDowns(mods: string): string[] {
  return mods.split(/\s+/).filter(Boolean).map((m) => `down ${MOD_KEY[m] ?? m}`);
}

/** Build wlkey commands that physically press and release each key. */
function keyCommands(specs: KeySpec[], holdMs = 0, gapMs = 0): string[] {
  const lines: string[] = [];
  for (const [index, spec] of specs.entries()) {
    if (index > 0 && gapMs > 0) lines.push(`sleep ${gapMs}`);
    const downs = modDowns(spec.mods);
    lines.push(...downs);
    if (holdMs > 0) {
      lines.push(`down ${spec.key}`, `sleep ${holdMs}`, `up ${spec.key}`);
    } else {
      lines.push(`tap ${spec.key}`);
    }
    for (const down of [...downs].reverse()) lines.push(down.replace(/^down /, "up "));
  }
  return lines;
}

function modifierKey(lower: string): string {
  const mod = hyprMod(lower);
  return MOD_KEY[mod] ?? mod ?? `KEY_${lower.toUpperCase()}`;
}

function keySpec(raw: string): KeySpec {
  const lower = raw.toLowerCase();
  if (SHIFTED_ALIASES[lower]) return { key: SHIFTED_ALIASES[lower]!, mods: "SHIFT" };
  if (KEY_ALIASES[lower]) return { key: KEY_ALIASES[lower]!, mods: "" };
  if (MODS.has(lower)) return { key: modifierKey(lower), mods: "" };
  const char = charSpec(raw);
  if (char.key) return char;
  return { key: hyprKey(raw), mods: "" };
}

/**
 * Resolve a press_key request. The last element is always the main key, even
 * when it is a modifier, so ["shift"] presses Shift alone instead of treating
 * Shift as both a modifier and the main key.
 */
export function pressKeySpec(keys: string[]): KeySpec {
  const main = keySpec(keys[keys.length - 1]!);
  const mods = new Set<string>();
  for (const key of keys.slice(0, -1)) {
    const mod = hyprMod(key);
    if (mod) mods.add(mod);
  }
  for (const mod of main.mods.split(/\s+/).filter(Boolean)) mods.add(mod);
  return { key: main.key, mods: [...mods].join(" ") };
}

const MOUSE_BUTTON: Record<string, number> = { left: 1, middle: 2, right: 3 };

const MODE_PARAM = z.enum(["human", "agent"]).optional()
  .describe("Override the global input mode for this call only");

function effectiveMode(mode?: InputMode): InputMode {
  return mode ?? getMode();
}

/** Replace the clipboard, send the paste shortcut, and count pasted chars. */
async function pasteUnicodeText(
  text: string,
  paste_modifiers: string,
  errors: string[]
): Promise<number> {
  const ready = await writeClipboard(Buffer.from(text, "utf8"));
  if (!ready) {
    errors.push("clipboard did not update before paste");
    return 0;
  }
  const pasteMods = paste_modifiers
    .split(/[\s+]+/)
    .filter(Boolean)
    .map((mod) => (mod.toLowerCase() === "control" ? "CTRL" : mod.toUpperCase()))
    .join(" ");
  const paste = await virtualKeyboard(keyCommands([{ key: "KEY_V", mods: pasteMods }]));
  if (!paste.ok) {
    errors.push(paste.error || "paste failed");
    return 0;
  }
  return text.length;
}

/** Human-mode typing: per-character delays, large wlkey batches, user checks. */
async function typeHuman(text: string, paste_modifiers: string) {
  const savedLayout = await captureLayout();
  const chars = Array.from(text);
  const delays = typingDelaysMs(text);
  const errors: string[] = [];
  let typed = 0;
  let pasted = 0;
  let batch: string[] = [];
  let batchChars = 0;
  let unicodeBuffer = "";

  const needsPaste = chars.some((ch) => !charSpec(ch).key);
  const savedClipboard = needsPaste ? await saveClipboard() : null;

  const flushBatch = async (): Promise<boolean> => {
    if (batch.length === 0) return true;
    const guard = await guardUserInput();
    if (!guard.ok) return false;
    const r = await virtualKeyboard(batch);
    if (!r.ok) errors.push(r.error || "typing batch failed");
    else typed += batchChars;
    batch = [];
    batchChars = 0;
    return r.ok;
  };

  const pasteUnicode = async (): Promise<boolean> => {
    if (!unicodeBuffer) return true;
    const guard = await guardUserInput();
    if (!guard.ok) return false;
    pasted += await pasteUnicodeText(unicodeBuffer, paste_modifiers, errors);
    unicodeBuffer = "";
    return true;
  };

  let stopped = false;
  try {
    outer: for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const spec = charSpec(ch);
      if (spec.key) {
        if (unicodeBuffer) {
          if (!(await flushBatch()) || !(await pasteUnicode())) { stopped = true; break outer; }
        }
        batch.push(...keyCommands([spec]), `sleep ${delays[i] ?? 1}`);
        batchChars += 1;
        if (batchChars >= 200) {
          if (!(await flushBatch())) { stopped = true; break outer; }
        }
      } else {
        if (!(await flushBatch())) { stopped = true; break outer; }
        unicodeBuffer += ch;
        if (unicodeBuffer.length >= 40) {
          if (!(await pasteUnicode())) { stopped = true; break outer; }
        }
      }
    }
    if (!stopped && !(await flushBatch())) stopped = true;
    if (!stopped && !(await pasteUnicode())) stopped = true;
  } finally {
    if (savedClipboard && !(await restoreClipboard(savedClipboard))) {
      errors.push("could not restore the previous clipboard");
    }
    await restoreLayout(savedLayout);
  }

  await audit("type_text", { chars: text.length, typed, pasted, mode: "human", interrupted: stopped }, !stopped && errors.length === 0);
  if (stopped) return fail(`Stopped because the user became active after ${typed} character(s).`);
  if (errors.length) return fail(errors.join("; "));
  return textResult(`Typed ${typed} character(s) directly and pasted ${pasted} non-Latin character(s).`);
}

export function registerInputTools(server: McpServer): void {
  server.registerTool(
    "set_mode",
    {
      title: "Set input mode",
      description:
        "Switch between fast 'agent' input and human-like 'human' timing. The choice persists in the config directory.",
      inputSchema: z.strictObject({
        mode: z.enum(["human", "agent"]).describe("Input mode to use for later calls"),
      }),
      annotations: { destructiveHint: false },
    },
    async ({ mode }) => {
      setMode(mode);
      await audit("set_mode", { mode });
      return textResult(`Input mode set to ${mode}.`);
    }
  );

  server.registerTool(
    "get_mode",
    {
      title: "Get input mode",
      description: "Return the current input mode.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const mode = getMode();
      await audit("get_mode", { mode });
      return textResult(`Input mode: ${mode}`);
    }
  );

  server.registerTool(
    "mouse_move",
    {
      title: "Move mouse",
      description:
        "Move the compositor cursor to absolute screen coordinates with a visible eased animation. " +
        "Returns the previous and new position. Example: mouse_move({x: 640, y: 400}).",
      inputSchema: z.strictObject({
        x: z.number().int().min(0).describe("Absolute X coordinate in logical screen pixels"),
        y: z.number().int().min(0).describe("Absolute Y coordinate in logical screen pixels"),
        smooth: z.boolean().default(true).describe("Animate the movement so it is visible on screen"),
        duration_ms: z.number().int().min(0).max(3000).default(AGENT_MOVE_DURATION_MS).describe("Animation duration in milliseconds (agent mode only)"),
        steps: z.number().int().min(1).max(40).default(AGENT_CURSOR_STEPS).describe("Number of animation steps (agent mode only)"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ x, y, smooth, duration_ms, steps, mode }) => {
      const result = await moveCursor(x, y, { smooth, durationMs: duration_ms, steps, mode });
      await audit("mouse_move", { x, y, smooth, duration_ms, mode: effectiveMode(mode) }, !result.error);
      if (result.error) return fail(result.error);
      return textResult(`Moved cursor ${result.from.join(",")} → ${result.to.join(",")} in ${result.steps} step(s).`);
    }
  );

  server.registerTool(
    "mouse_click",
    {
      title: "Click mouse",
      description:
        "Click a mouse button, optionally moving to a position first. Uses a real Wayland virtual pointer " +
        "device, so both native Wayland and Xwayland windows receive the click. " +
        "Example: mouse_click({button: 'left', x: 100, y: 200}).",
      inputSchema: z.strictObject({
        button: z.enum(["left", "middle", "right"]).default("left").describe("Mouse button to click"),
        x: z.number().int().min(0).optional().describe("Optional X coordinate to move to before clicking"),
        y: z.number().int().min(0).optional().describe("Optional Y coordinate to move to before clicking"),
        count: z.number().int().min(1).max(5).default(1).describe("Number of clicks"),
        backend: z.enum(["auto", "hyprland", "xtest"]).default("auto").describe("Input backend override (agent mode)"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ button, x, y, count, backend, mode }) => {
      const useMode = effectiveMode(mode);
      if (useMode === "agent") {
        if (x !== undefined && y !== undefined) {
          const moved = await moveCursor(x, y, { smooth: true });
          if (moved.error) return fail(moved.error);
        }
        const control = await requireControl();
        if (!control.ok) return fail(control.error);
        const useXtest = backend === "xtest";
        const errors: string[] = [];
        if (useXtest) {
          for (let i = 0; i < count; i++) {
            const r = await xtest("button", [MOUSE_BUTTON[button]!, "click"]);
            if (!r.ok) errors.push(r.error || "XTEST click failed");
            if (i < count - 1) await sleep(90);
          }
        } else {
          const code = MOUSE_BUTTON[button]! + 271; // left=1 -> BTN_LEFT=272
          const lines: string[] = [];
          for (let i = 0; i < count; i++) {
            lines.push(`button ${code} 1`, "sleep 55", `button ${code} 0`);
            if (i < count - 1) lines.push("sleep 90");
          }
          const r = await virtualPointer(lines);
          if (!r.ok) errors.push(r.error || "virtual pointer click failed");
        }
        await audit("mouse_click", { button, x, y, count, backend, useXtest, mode: useMode }, errors.length === 0);
        if (errors.length) return fail(errors.join("; "));
        return textResult(`${count} × ${button} click sent via ${useXtest ? "XTEST" : "Wayland virtual pointer"}.`);
      }

      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const from = await currentCursorPosition();
      const target: [number, number] = x !== undefined && y !== undefined ? [x, y] : from;
      const extent = await screenExtent();
      const moved = humanMoveLines(
        await pointerCoords(from[0], from[1]),
        await pointerCoords(target[0], target[1]),
        extent
      );
      const t = clickTimings();
      const code = MOUSE_BUTTON[button]! + 271;
      const lines: string[] = [...moved.lines];
      for (let i = 0; i < count; i++) {
        if (i > 0) lines.push(`sleep ${t.doubleGapMs}`);
        lines.push(
          `sleep ${t.preMs}`,
          `button ${code} 1`,
          `sleep ${t.holdMs}`,
          `button ${code} 0`,
          `sleep ${t.postMs}`
        );
      }
      const r = await virtualPointer(lines);
      noteAgentMotion(target[0], target[1], moved.durationMs);
      await audit("mouse_click", { button, x, y, count, mode: useMode }, r.ok);
      if (!r.ok) return fail(r.error || "virtual pointer click failed");
      return textResult(`${count} × ${button} click sent with human-like timing.`);
    }
  );

  server.registerTool(
    "mouse_scroll",
    {
      title: "Scroll mouse wheel",
      description:
        "Scroll the mouse wheel vertically or horizontally at the current pointer position using the " +
        "Wayland virtual pointer. Example: mouse_scroll({direction: 'down', amount: 3}).",
      inputSchema: z.strictObject({
        direction: z.enum(["up", "down", "left", "right"]).describe("Scroll direction"),
        amount: z.number().int().min(1).max(20).default(3).describe("Number of wheel steps"),
        x: z.number().int().min(0).optional().describe("Optional X coordinate to move to first"),
        y: z.number().int().min(0).optional().describe("Optional Y coordinate to move to first"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ direction, amount, x, y, mode }) => {
      const useMode = effectiveMode(mode);
      if (useMode === "agent") {
        if (x !== undefined && y !== undefined) {
          const moved = await moveCursor(x, y, { smooth: true });
          if (moved.error) return fail(moved.error);
        }
        const control = await requireControl();
        if (!control.ok) return fail(control.error);
        const axis = direction === "up" || direction === "down" ? 0 : 1;
        const signed = direction === "down" || direction === "right" ? amount : -amount;
        const r = await virtualPointer([`axis ${axis} ${signed}`]);
        await audit("mouse_scroll", { direction, amount, x, y, mode: useMode }, r.ok);
        if (!r.ok) return fail(r.error || "scroll failed");
        return textResult(`Scrolled ${direction} ${amount} step(s).`);
      }

      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      if (x !== undefined && y !== undefined) {
        const from = await currentCursorPosition();
        const extent = await screenExtent();
        const moved = humanMoveLines(
          await pointerCoords(from[0], from[1]),
          await pointerCoords(x, y),
          extent
        );
        const moveResult = await virtualPointer(moved.lines);
        if (!moveResult.ok) return fail(moveResult.error || "move before scroll failed");
        noteAgentMotion(x, y, moved.durationMs);
      }
      const axis = direction === "up" || direction === "down" ? 0 : 1;
      const step = direction === "down" || direction === "right" ? 1 : -1;
      const gaps = scrollNotches(amount);
      const lines: string[] = [];
      for (let i = 0; i < amount; i++) {
        if (i > 0) lines.push(`sleep ${gaps[i - 1] ?? 100}`);
        lines.push(`axis ${axis} ${step}`);
      }
      const r = await virtualPointer(lines);
      await audit("mouse_scroll", { direction, amount, x, y, mode: useMode }, r.ok);
      if (!r.ok) return fail(r.error || "scroll failed");
      return textResult(`Scrolled ${direction} ${amount} step(s) with human-like pauses.`);
    }
  );

  server.registerTool(
    "mouse_drag",
    {
      title: "Drag with mouse",
      description:
        "Press a mouse button with the Wayland virtual pointer, smoothly drag to a destination, then release. " +
        "Example: mouse_drag({from_x: 100, from_y: 100, to_x: 500, to_y: 300}).",
      inputSchema: z.strictObject({
        from_x: z.number().int().min(0).describe("Start X coordinate"),
        from_y: z.number().int().min(0).describe("Start Y coordinate"),
        to_x: z.number().int().min(0).describe("End X coordinate"),
        to_y: z.number().int().min(0).describe("End Y coordinate"),
        button: z.enum(["left", "middle", "right"]).default("left").describe("Button to hold during drag"),
        duration_ms: z.number().int().min(0).max(3000).default(500).describe("Drag duration (agent mode only)"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ from_x, from_y, to_x, to_y, button, duration_ms, mode }) => {
      const useMode = effectiveMode(mode);
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const code = MOUSE_BUTTON[button]! + 271;
      const extent = await screenExtent();

      if (useMode === "human") {
        const current = await currentCursorPosition();
        const startMove = humanMoveLines(
          await pointerCoords(current[0], current[1]),
          await pointerCoords(from_x, from_y),
          extent
        );
        const dragMove = humanMoveLines(
          await pointerCoords(from_x, from_y),
          await pointerCoords(to_x, to_y),
          extent
        );
        const r = await virtualPointer([
          ...startMove.lines,
          `button ${code} 1`,
          ...dragMove.lines,
          `button ${code} 0`,
        ]);
        noteAgentMotion(to_x, to_y, startMove.durationMs + dragMove.durationMs);
        await audit("mouse_drag", { from_x, from_y, to_x, to_y, button, mode: useMode }, r.ok);
        if (!r.ok) return fail(r.error || "drag failed");
        return textResult(`Dragged ${button} button from ${from_x},${from_y} to ${to_x},${to_y} with a human-like path.`);
      }

      const moved = await moveCursor(from_x, from_y, { smooth: true });
      if (moved.error) return fail(moved.error);
      const path = movementLines(
        await pointerCoords(from_x, from_y),
        await pointerCoords(to_x, to_y),
        20,
        duration_ms,
        extent
      );
      const r = await virtualPointer([`button ${code} 1`, ...path, `button ${code} 0`]);
      await audit("mouse_drag", { from_x, from_y, to_x, to_y, button, mode: useMode }, r.ok);
      if (!r.ok) return fail(r.error || "drag failed");
      return textResult(`Dragged ${button} button from ${from_x},${from_y} to ${to_x},${to_y}.`);
    }
  );

  server.registerTool(
    "get_mouse_position",
    {
      title: "Get cursor position",
      description: "Return the current cursor position in logical screen coordinates.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const [x, y] = await currentCursorPosition();
      return textResult(`Cursor: x=${x}, y=${y}`);
    }
  );

  server.registerTool(
    "press_key",
    {
      title: "Press key or shortcut",
      description:
        "Press a key or key combination through a real Wayland virtual keyboard, so characters appear gradually " +
        "in the focused window. Example: press_key({keys: ['ctrl', 'shift', 't']}) or press_key({keys: ['enter']}).",
      inputSchema: z.strictObject({
        keys: z.array(z.string().min(1)).min(1).max(6).describe("Keys; modifier names first, main key last"),
        hold_ms: z.number().int().min(0).max(5000).default(0).describe("Hold duration; 0 sends a normal press+release"),
        window: z.string().default("activewindow").describe("Hyprland window selector, defaults to active window"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ keys, hold_ms, window, mode }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      if (window.trim().toLowerCase() !== "activewindow") {
        const focusError = await focusSelector(window);
        if (focusError) return fail(focusError);
      }
      const spec = pressKeySpec(keys);
      const { key, mods } = spec;
      const useMode = effectiveMode(mode);
      let commands: string[];
      if (useMode === "human" && mods) {
        const downs = modDowns(mods);
        commands = [];
        for (const down of downs) {
          commands.push(down, `sleep ${40 + Math.floor(Math.random() * 81)}`);
        }
        if (hold_ms > 0) commands.push(`down ${key}`, `sleep ${hold_ms}`, `up ${key}`);
        else commands.push(`tap ${key}`);
        for (const down of [...downs].reverse()) commands.push(down.replace(/^down /, "up "));
      } else {
        commands = keyCommands([{ key, mods }], hold_ms);
      }
      const result = await virtualKeyboard(commands);
      await audit("press_key", { keys, hold_ms, window, mode: useMode });
      if (!result.ok) return fail(result.error || "key send failed");
      return textResult(`Sent ${[mods, key].filter(Boolean).join("+")} to the focused window.`);
    }
  );

  server.registerTool(
    "type_text",
    {
      title: "Type text",
      description:
        "Type text into the focused window using native key events. Latin text is typed character by character; " +
        "non-Latin text is pasted through the clipboard and the previous clipboard content is restored. " +
        "Example: type_text({text: 'hello world'}).",
      inputSchema: z.strictObject({
        text: z.string().min(1).max(10_000).describe("Text to type into the focused window"),
        chunk_size: z.number().int().min(1).max(40).default(12).describe("Characters sent per batch"),
        paste_modifiers: z
          .string()
          .max(40)
          .default(PASTE_MODIFIERS)
          .describe("Modifiers used to paste non-Latin text; use 'ctrl shift' in terminals such as kitty"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ text, chunk_size, paste_modifiers, mode }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const useMode = effectiveMode(mode);
      if (useMode === "human") return await typeHuman(text, paste_modifiers);
      const savedLayout = await captureLayout();
      const needsPaste = Array.from(text).some((ch) => !charSpec(ch).key);
      const savedClipboard = needsPaste ? await saveClipboard() : null;
      const errors: string[] = [];
      let typed = 0;
      let pasted = 0;
      let buffer: Array<{ key: string; mods: string }> = [];
      let unicodeBuffer = "";

      try {
        const flushBuffer = async () => {
          if (buffer.length === 0) return;
          const r = await virtualKeyboard(keyCommands(buffer, 0, TYPE_GAP_MS));
          if (!r.ok) errors.push(r.error || "typing batch failed");
          else typed += buffer.length;
          buffer = [];
          await sleep(25);
        };
        const flushUnicode = async () => {
          if (!unicodeBuffer) return;
          pasted += await pasteUnicodeText(unicodeBuffer, paste_modifiers, errors);
          unicodeBuffer = "";
        };

        for (const ch of text) {
          const spec = charSpec(ch);
          if (spec.key) {
            // Paste any pending unmapped characters before continuing, otherwise
            // mixed text such as "www.youtube.com" ends up with dots at the end.
            if (unicodeBuffer) await flushUnicode();
            buffer.push(spec);
            if (buffer.length >= chunk_size) await flushBuffer();
          } else {
            await flushBuffer();
            unicodeBuffer += ch;
            if (unicodeBuffer.length >= 40) await flushUnicode();
          }
        }
        await flushBuffer();
        await flushUnicode();
      } finally {
        if (savedClipboard && !(await restoreClipboard(savedClipboard))) {
          errors.push("could not restore the previous clipboard");
        }
        // If a layout switch was needed for non-Latin text, put it back.
        await restoreLayout(savedLayout);
      }
      await audit("type_text", {
        chars: text.length, typed, pasted, layout_restored: savedLayout,
        clipboard_restored: !errors.some((e) => e.includes("clipboard")), mode: useMode,
      });
      if (errors.length) return fail(errors.join("; "));
      return textResult(`Typed ${typed} character(s) directly and pasted ${pasted} non-Latin character(s).`);
    }
  );

  server.registerTool(
    "set_agent_cursor",
    {
      title: "Toggle distinct agent cursor",
      description:
        "Enable or disable the red agent cursor theme. When enabled, the pointer switches to a distinct red cursor " +
        "during agent input and returns to the user cursor after a short idle period.",
      inputSchema: z.strictObject({
        enabled: z.boolean().describe("true to use the distinct agent cursor, false to restore the user cursor"),
      }),
      annotations: { destructiveHint: false },
    },
    async ({ enabled }) => {
      await setAgentCursorEnabled(enabled);
      const state = await getCursorState();
      await audit("set_agent_cursor", { enabled });
      return textResult(`Agent cursor ${enabled ? "enabled" : "disabled"}. Theme installed: ${state.theme_installed}.`);
    }
  );

  server.registerTool(
    "get_cursor_state",
    {
      title: "Get agent cursor state",
      description: "Report whether the distinct agent cursor is installed, enabled and currently active.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const state = await getCursorState();
      return textResult(JSON.stringify(state, null, 2));
    }
  );

  server.registerTool(
    "flash_cursor",
    {
      title: "Flash agent cursor",
      description:
        "Activate the distinct agent cursor for a moment so the user can see which pointer belongs to the agent. " +
        "Useful before a sequence of mouse interactions.",
      inputSchema: z.strictObject({}),
      annotations: { destructiveHint: false },
    },
    async () => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      await audit("flash_cursor", {});
      return textResult("Agent cursor activated; it will revert to the user cursor after the idle timeout.");
    }
  );

  server.registerTool(
    "wait_for_user_idle",
    {
      title: "Wait for the user to stop typing or moving the mouse",
      description:
        "Block until the user has stopped typing and moving the mouse for the configured idle period. " +
        `Default idle: ${USER_IDLE_MS}ms, maximum wait: ${USER_IDLE_MAX_WAIT_MS}ms. ` +
        "The agent calls this automatically before taking control; you can also call it explicitly.",
      inputSchema: z.strictObject({
        max_wait_ms: z.number().int().min(100).max(60_000).default(USER_IDLE_MAX_WAIT_MS).describe("Maximum time to wait"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ max_wait_ms }) => {
      const idle = await waitForUserIdle(max_wait_ms);
      await audit("wait_for_user_idle", { max_wait_ms, idle }, idle);
      return textResult(idle ? `User idle for ${USER_IDLE_MS}ms — safe to take control.` : `Still active after ${max_wait_ms}ms; waited as long as requested.`);
    }
  );

  server.registerTool(
    "get_keyboard_layout",
    {
      title: "Get keyboard layout",
      description: "Return the current Hyprland keyboard layout string (for example `us,ara`).",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const layout = await captureLayout();
      await audit("get_keyboard_layout", { layout });
      return textResult(layout ? `Keyboard layout: ${layout}` : "Could not read the keyboard layout.");
    }
  );

}
