import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  AGENT_CURSOR_STEPS,
  AGENT_MOVE_DURATION_MS,
  audit,
  PASTE_MODIFIERS,
  TYPE_GAP_MS,
  USER_IDLE_MAX_WAIT_MS,
  USER_IDLE_MS,
} from "../config.js";
import { waitForUserIdle } from "../activity.js";
import { captureLayout, restoreLayout } from "../session.js";
import {
  activateAgentCursor,
  currentCursorPosition,
  getCursorState,
  movementLines,
  moveCursor,
  screenExtent,
  setAgentCursorEnabled,
  virtualKeyboard,
  virtualPointer,
  xtest,
} from "../cursor.js";
import { fail, runCommand, sleep, spawnDetachedWithInput, textResult } from "../lib.js";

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
  plus: "KEY_PLUS", equal: "KEY_EQUAL", minus: "KEY_MINUS", comma: "KEY_COMMA",
  period: "KEY_DOT", dot: "KEY_DOT", slash: "KEY_SLASH", backslash: "KEY_BACKSLASH",
  semicolon: "KEY_SEMICOLON", quote: "KEY_APOSTROPHE", apostrophe: "KEY_APOSTROPHE",
  grave: "KEY_GRAVE", tilde: "KEY_GRAVE", bracketleft: "KEY_LEFTBRACE",
  bracketright: "KEY_RIGHTBRACE", braceleft: "KEY_LEFTBRACE",
  braceright: "KEY_RIGHTBRACE", less: "KEY_LESS", greater: "KEY_GREATER",
  question: "KEY_QUESTION", exclam: "KEY_1", at: "KEY_2", hash: "KEY_3",
  dollar: "KEY_4", percent: "KEY_5", ampersand: "KEY_7", asterisk: "KEY_8",
  parenleft: "KEY_9", parenright: "KEY_0", underscore: "KEY_MINUS",
  bar: "KEY_BACKSLASH", colon: "KEY_SEMICOLON", quotedbl: "KEY_APOSTROPHE",
  print: "KEY_PRINT", pause: "KEY_PAUSE", menu: "KEY_MENU",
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
function keyCommands(specs: Array<{ key: string; mods: string }>, holdMs = 0, gapMs = 0): string[] {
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

const MOUSE_BUTTON: Record<string, number> = { left: 1, middle: 2, right: 3 };

export function registerInputTools(server: McpServer): void {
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
        duration_ms: z.number().int().min(0).max(3000).default(AGENT_MOVE_DURATION_MS).describe("Animation duration in milliseconds"),
        steps: z.number().int().min(1).max(40).default(AGENT_CURSOR_STEPS).describe("Number of animation steps"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ x, y, smooth, duration_ms, steps }) => {
      const result = await moveCursor(x, y, { smooth, durationMs: duration_ms, steps });
      await audit("mouse_move", { x, y, smooth, duration_ms }, !result.error);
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
        backend: z.enum(["auto", "hyprland", "xtest"]).default("auto").describe("Input backend override"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ button, x, y, count, backend }) => {
      if (x !== undefined && y !== undefined) {
        const moved = await moveCursor(x, y, { smooth: true });
        if (moved.error) return fail(moved.error);
      }
      await activateAgentCursor();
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
      await audit("mouse_click", { button, x, y, count, backend, useXtest }, errors.length === 0);
      if (errors.length) return fail(errors.join("; "));
      return textResult(`${count} × ${button} click sent via ${useXtest ? "XTEST" : "Wayland virtual pointer"}.`);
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
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ direction, amount, x, y }) => {
      if (x !== undefined && y !== undefined) {
        const moved = await moveCursor(x, y, { smooth: true });
        if (moved.error) return fail(moved.error);
      }
      await activateAgentCursor();
      const axis = direction === "up" || direction === "down" ? 0 : 1;
      const signed = direction === "down" || direction === "right" ? amount : -amount;
      const r = await virtualPointer([`axis ${axis} ${signed}`]);
      await audit("mouse_scroll", { direction, amount, x, y }, r.ok);
      if (!r.ok) return fail(r.error || "scroll failed");
      return textResult(`Scrolled ${direction} ${amount} step(s).`);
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
        duration_ms: z.number().int().min(0).max(3000).default(500).describe("Drag duration"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ from_x, from_y, to_x, to_y, button, duration_ms }) => {
      const moved = await moveCursor(from_x, from_y, { smooth: true });
      if (moved.error) return fail(moved.error);
      await activateAgentCursor();
      const code = MOUSE_BUTTON[button]! + 271;
      const extent = await screenExtent();
      const path = movementLines([from_x, from_y], [to_x, to_y], 20, duration_ms, extent);
      const r = await virtualPointer([`button ${code} 1`, ...path, `button ${code} 0`]);
      await audit("mouse_drag", { from_x, from_y, to_x, to_y, button }, r.ok);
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
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ keys, hold_ms, window }) => {
      await activateAgentCursor();
      const modsList = keys.filter((k) => MODS.has(k.toLowerCase())).map(hyprMod).filter(Boolean);
      const mainKey = keys[keys.length - 1]!;
      const mods = [...new Set(modsList)].join(" ");
      const key = hyprKey(mainKey);
      const result = await virtualKeyboard(keyCommands([{ key, mods }], hold_ms));
      await audit("press_key", { keys, hold_ms, window });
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
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ text, chunk_size, paste_modifiers }) => {
      const savedLayout = await captureLayout();
      await activateAgentCursor();
      try {
        const errors: string[] = [];
        let typed = 0;
        let pasted = 0;
        let buffer: Array<{ key: string; mods: string }> = [];
        let unicodeBuffer = "";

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
          const before = await runCommand("wl-paste", ["--no-newline"]);
          // wl-copy stays alive to own the selection, so launch it detached instead of awaiting it.
          const copyPid = spawnDetachedWithInput("wl-copy", [], unicodeBuffer);
          // wl-copy forks asynchronously; wait until the selection actually changes
          // before sending the paste shortcut, otherwise the old clipboard is pasted.
          let clipboardReady = false;
          for (let attempt = 0; attempt < 20; attempt++) {
            await sleep(30);
            const current = await runCommand("wl-paste", ["--no-newline"]);
            if (current.stdout === unicodeBuffer) {
              clipboardReady = true;
              break;
            }
          }
          if (!clipboardReady) errors.push("clipboard did not update before paste");
          const pasteMods = paste_modifiers
            .split(/[\s+]+/)
            .filter(Boolean)
            .map((mod) => (mod.toLowerCase() === "control" ? "CTRL" : mod.toUpperCase()))
            .join(" ");
          const paste = await virtualKeyboard(keyCommands([{ key: "KEY_V", mods: pasteMods }]));
          if (copyPid < 0) errors.push("wl-copy failed");
          if (!paste.ok) errors.push(paste.error || "paste failed");
          else pasted += unicodeBuffer.length;
          if (before.stdout) spawnDetachedWithInput("wl-copy", [], before.stdout);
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
        await audit("type_text", { chars: text.length, typed, pasted, layout_restored: savedLayout });
        if (errors.length) return fail(errors.join("; "));
        return textResult(`Typed ${typed} character(s) directly and pasted ${pasted} non-Latin character(s).`);
      } finally {
        // If a layout switch was needed for non-Latin text, put it back.
        await restoreLayout(savedLayout);
      }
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
      await activateAgentCursor();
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
