import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  AGENT_CURSOR_STEPS,
  AGENT_MOVE_DURATION_MS,
  audit,
  getMode,
  HUMAN_IDLE,
  HUMAN_PATH_MODEL,
  HUMAN_TYPOS,
  PASTE_MODIFIERS,
  setMode,
  TYPE_GAP_MS,
  USER_IDLE_MAX_WAIT_MS,
  USER_IDLE_MS,
  type InputMode,
} from "../config.js";
import { guardUserInput, noteAgentMotion, waitForUserIdle } from "../activity.js";
import { restoreClipboard, saveClipboard, writeClipboard } from "../clipboard.js";
import {
  hickReactionMs, hoverPoints, modifierGapMs, parkPoints, planClickTimings,
  planMove, planTyping, scrollNotches, type HumanPoint, type TypingHow,
} from "../human.js";
import { loadMotionCorpus } from "../motion-data.js";
import {
  advanceSession, humanSession, microBreakMs, practiceFactorFor,
} from "../persona.js";
import { loadPersonalTyping, loadTypingModel } from "../typing-data.js";
import { focusSelector } from "./window.js";
import { captureLayout, restoreLayout } from "../session.js";
import {
  checkPointerBounds,
  currentCursorPosition,
  requireControl,
  getCursorState,
  humanMoveLines,
  movementLines,
  runHumanMotion,
  moveCursor,
  pointerCoords,
  screenExtent,
  setAgentCursorEnabled,
  virtualKeyboard,
  virtualPointer,
  xtest,
} from "../cursor.js";
import { fail, retryLaterError, sleep, textResult } from "../lib.js";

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

/**
 * F2: timed variant used by human typing. Every down/up gets a planned offset
 * from the batch `reset`, so Node scheduling delays cannot distort IKI rhythm.
 * Modifiers are pressed 30ms before the main key and released with it (F4).
 */
export function timedKeyCommands(
  specs: KeySpec[], startMs = 0, modGapMs = 30, holdMs = 12
): { lines: string[]; endMs: number } {
  const lines: string[] = [];
  let time = Math.max(0, Math.round(startMs));
  const hold = Math.max(1, Math.round(holdMs));
  for (const spec of specs) {
    const downs = modDowns(spec.mods);
    if (downs.length) {
      const gap = Math.max(0, Math.round(modGapMs));
      lines.push(`time ${time}`, ...downs, `sleep ${gap}`);
      time += gap;
    }
    lines.push(`time ${time}`, `down ${spec.key}`, `sleep ${hold}`);
    time += hold;
    lines.push(`time ${time}`, `up ${spec.key}`);
    for (const down of [...downs].reverse()) lines.push(down.replace(/^down /, "up "));
  }
  return { lines, endMs: time };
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

/** Hold or release modifier keys for the whole duration of a GUI gesture. */
export async function setVirtualModifiers(
  keys: string[], down: boolean
): Promise<{ ok: boolean; error?: string }> {
  const unique = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
  if (!unique.length) return { ok: true };
  const lines = unique.map((key) => `${down ? "down" : "up"} ${pressKeySpec([key]).key}`);
  const result = await virtualKeyboard(lines);
  return { ok: result.ok, error: result.error };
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
  const paste = await virtualKeyboard(timedKeyCommands([{ key: "KEY_V", mods: pasteMods }], 0).lines);
  if (!paste.ok) {
    errors.push(paste.error || "paste failed");
    return 0;
  }
  return text.length;
}

/** Human-mode typing: seeded QWERTY/bigram timing, word paste and opt-in typos. */
async function typeHuman(
  text: string,
  paste_modifiers: string,
  how: TypingHow,
  humanizeErrors: boolean
) {
  const savedLayout = await captureLayout();
  const session = humanSession();
  await humanMicroBreak();
  const plan = planTyping(text, {
    rng: session.rng.fork(0x48554d41),
    persona: session.persona,
    factor: session.factor * practiceFactorFor("typing", session.rng),
    how,
    errors: humanizeErrors,
    typingModel: loadTypingModel(),
    personalTyping: loadPersonalTyping(),
  });
  advanceSession(session);
  const errors: string[] = [];
  let typed = 0;
  let pasted = 0;
  let batch: string[] = ["reset"];
  let batchElapsed = 0;
  let batchChars = 0;
  const savedClipboard = plan.action === "paste" ? await saveClipboard() : null;

  const flushBatch = async (): Promise<boolean> => {
    if (batch.length <= 1) return true;
    const guard = await guardUserInput();
    if (!guard.ok) return false;
    const r = await virtualKeyboard(batch);
    if (!r.ok) errors.push(r.error || "typing batch failed");
    else typed += batchChars;
    batch = ["reset"];
    batchElapsed = 0;
    batchChars = 0;
    return r.ok;
  };

  let stopped = false;
  const modRng = session.rng.fork(0x4d4f44);
  try {
    if (plan.action === "paste") {
      const guard = await guardUserInput();
      if (!guard.ok) stopped = true;
      else pasted = await pasteUnicodeText(text, paste_modifiers, errors);
    } else {
      for (const step of plan.steps) {
        const spec = step.ch === "\b" ? { key: "KEY_BACKSPACE", mods: "" } : charSpec(step.ch);
        if (!spec.key) continue;
        const gap = spec.mods ? modifierGapMs(modRng) : 30;
        const timed = timedKeyCommands([spec], batchElapsed, gap, step.holdMs ?? 12);
        batch.push(...timed.lines, `sleep ${step.delayMs}`);
        batchElapsed = timed.endMs + step.delayMs;
        if (step.ch !== "\b" && !step.isCorrection) batchChars += 1;
        if (batchChars >= 200 || batch.length >= 600) {
          if (!(await flushBatch())) { stopped = true; break; }
        }
      }
      if (!stopped) stopped = !(await flushBatch());
    }
  } finally {
    if (savedClipboard && !(await restoreClipboard(savedClipboard))) {
      errors.push("could not restore the previous clipboard");
    }
    await restoreLayout(savedLayout);
  }

  await audit("type_text", {
    chars: text.length, typed, pasted, mode: "human", action: plan.action,
    chunks: plan.chunks, planned_ms: plan.totalMs, errors_enabled: humanizeErrors,
    output_exact: plan.output === text, interrupted: stopped, typing_model: plan.source,
  }, !stopped && errors.length === 0 && plan.output === text);
  if (stopped) return fail(`Stopped because the user became active after ${typed} character(s).`);
  if (errors.length) return fail(errors.join("; "));
  return textResult(
    `Typed ${typed} character(s) directly in ${plan.chunks} chunk(s).` +
    (pasted ? ` Pasted ${pasted} character(s) with the clipboard restored.` : "")
  );
}

interface NavigateResult {
  ok: boolean;
  error?: string;
  durationMs: number;
  steps: number;
  fallback?: string;
}

export interface DragRequest {
  from_x: number;
  from_y: number;
  to_x: number;
  to_y: number;
  button?: "left" | "middle" | "right";
  duration_ms?: number;
  mode?: InputMode;
  /** Human mode: pause after pressing and before releasing (planDrag). */
  hold_pause_ms?: number;
  /** Hover at the source before pressing the button; 0 disables it. */
  hover_ms?: number;
}

/**
 * Shared drag implementation used by mouse_drag, screenshot_select and every
 * gesture tool. It always releases the button in a finally block, so a cancelled
 * gesture can never leave a held virtual button behind.
 */
export async function performMouseDrag(request: DragRequest): Promise<{ ok: boolean; error?: string; fallback?: string }> {
  const { from_x, from_y, to_x, to_y, button = "left", duration_ms = 500 } = request;
  const useMode = effectiveMode(request.mode);
  const control = await requireControl();
  if (!control.ok) return { ok: false, error: control.error };
  const startBounds = await checkPointerBounds(from_x, from_y);
  if (startBounds) return { ok: false, error: startBounds };
  const endBounds = await checkPointerBounds(to_x, to_y);
  if (endBounds) return { ok: false, error: endBounds };
  const code = MOUSE_BUTTON[button]! + 271;
  const extent = await screenExtent();

  if (useMode === "human") {
    await humanMicroBreak();
    const start = await checkedTarget(from_x, from_y);
    if (typeof start === "string") return { ok: false, error: start };
    const end = await checkedTarget(to_x, to_y);
    if (typeof end === "string") return { ok: false, error: end };
    const approach = await humanNavigate(start, extent, 16);
    if (!approach.ok) return { ok: false, error: approach.error || "move to drag start failed" };
    const hover = Math.max(0, Math.min(1000, request.hover_ms ?? 0));
    if (hover > 0) await sleep(hover);
    let drag: NavigateResult | null = null;
    try {
      const down = await virtualPointer([`button ${code} 1`]);
      if (!down.ok) return { ok: false, error: down.error || "button down failed" };
      const pause = request.hold_pause_ms ?? 120;
      if (pause > 0) await sleep(pause);
      drag = await humanNavigate(end, extent, 16, [code]);
      if (pause > 0) await sleep(pause);
      const up = await virtualPointer([`button ${code} 0`]);
      if (!drag.ok) return { ok: false, error: drag.error || "drag failed", fallback: drag.fallback };
      if (!up.ok) return { ok: false, error: up.error || "button release failed" };
      return { ok: true, fallback: drag.fallback };
    } finally {
      // A throw or abort must not leave the virtual button held down.
      if (!drag?.ok) await virtualPointer([`button ${code} 0`]).catch(() => {});
    }
  }

  const moved = await moveCursor(from_x, from_y, { smooth: true });
  if (moved.error) return { ok: false, error: moved.error };
  const hover = Math.max(0, Math.min(1000, request.hover_ms ?? 0));
  if (hover > 0) await sleep(hover);
  const path = movementLines(
    await pointerCoords(from_x, from_y),
    await pointerCoords(to_x, to_y),
    20,
    duration_ms,
    extent
  );
  try {
    const down = await virtualPointer([`button ${code} 1`, ...path]);
    if (!down.ok) return { ok: false, error: down.error || "drag failed" };
    const up = await virtualPointer([`button ${code} 0`]);
    if (!up.ok) return { ok: false, error: up.error || "button release failed" };
    return { ok: true };
  } finally {
    await virtualPointer([`button ${code} 0`]).catch(() => {});
  }
}

/** Human navigation with small-target approach and automatic agent fallback. */
async function humanNavigate(
  target: [number, number],
  extent: [number, number],
  targetRadius = 16,
  heldButtons: number[] = [],
  factorOverride?: number
): Promise<NavigateResult> {
  const from = await currentCursorPosition();
  const fromPointer = await pointerCoords(from[0], from[1]);
  const toPointer = await pointerCoords(target[0], target[1]);
  try {
    const session = humanSession();
    const plan = planMove(
      { x: fromPointer[0], y: fromPointer[1] },
      { x: toPointer[0], y: toPointer[1] },
      {
        rng: session.rng, persona: session.persona,
        factor: factorOverride ?? session.factor,
        targetRadius, pathModel: HUMAN_PATH_MODEL,
        corpus: loadMotionCorpus(),
        bounds: { minX: 0, minY: 0, maxX: extent[0], maxY: extent[1] },
      }
    );
    advanceSession(session);
    const result = await runHumanMotion(plan.points, extent, { heldButtons });
    noteAgentMotion(target[0], target[1], plan.durationMs);
    return {
      ok: result.ok, error: result.error, durationMs: plan.durationMs, steps: plan.steps,
      fallback: result.aborted ? "motion aborted; no further input sent" : undefined,
    };
  } catch (error) {
    const legacy = humanMoveLines(fromPointer, toPointer, extent);
    const result = await virtualPointer(legacy.lines);
    noteAgentMotion(target[0], target[1], legacy.durationMs);
    return {
      ok: result.ok, error: result.error, durationMs: legacy.durationMs, steps: legacy.steps,
      fallback: `human planner failed (${(error as Error).message}); used agent motion`,
    };
  }
}

/** E4: idle parking drift; disabled by COMPUTER_USE_HUMAN_IDLE=0. */
async function humanIdleDrift(center: [number, number], extent: [number, number]): Promise<NavigateResult> {
  if (!HUMAN_IDLE) {
    return { ok: true, error: undefined, durationMs: 0, steps: 0 };
  }
  const session = humanSession();
  const rng = session.rng.fork(0x49444c45);
  const p = await pointerCoords(center[0], center[1]);
  const points = parkPoints(
    { x: p[0], y: p[1] }, rng,
    { minX: 0, minY: 0, maxX: extent[0], maxY: extent[1] }, HUMAN_IDLE
  );
  const result = await runHumanMotion(points, extent);
  const duration = points[points.length - 1]!.dtMs;
  noteAgentMotion(center[0], center[1], duration);
  return {
    ok: result.ok, error: result.error, durationMs: duration,
    steps: points.length, fallback: result.aborted ? "idle drift aborted" : undefined,
  };
}

/** E3: a tiny 120–300ms hover adjustment at the target before clicking. */
async function humanHover(center: [number, number], extent: [number, number]): Promise<NavigateResult> {
  const session = humanSession();
  const rng = session.rng.fork(0x484f5645);
  const p = await pointerCoords(center[0], center[1]);
  const points = hoverPoints(
    { x: p[0], y: p[1] }, rng,
    { minX: 0, minY: 0, maxX: extent[0], maxY: extent[1] }
  );
  const result = await runHumanMotion(points, extent);
  const duration = points[points.length - 1]!.dtMs;
  return {
    ok: result.ok, error: result.error, durationMs: duration,
    steps: points.length, fallback: result.aborted ? "hover aborted" : undefined,
  };
}

/** E6: micro-break on the relaxed preset only; never during agent mode. */
async function humanMicroBreak(): Promise<void> {
  const session = humanSession();
  const ms = microBreakMs(session.persona, session.actions, session.rng);
  if (ms > 0) await sleep(ms);
}

async function checkedTarget(x: number | undefined, y: number | undefined): Promise<[number, number] | string> {
  if (x === undefined || y === undefined) return "Both x and y are required for this action.";
  const error = await checkPointerBounds(x, y);
  return error ?? [x, y];
}

export interface KeyPressRequest {
  keys: string[];
  hold_ms?: number;
  window?: string;
  choices?: number;
  context?: string;
  mode?: InputMode;
}

/**
 * Shared key implementation used by press_key and every GUI/file-manager tool.
 * It honours the same idle guard, focus rules and human timing as press_key.
 */
export async function performKeyPress(request: KeyPressRequest): Promise<{
  ok: boolean;
  error?: string;
  decision_ms?: number;
  combo?: string;
}> {
  const { keys, hold_ms = 0, window = "activewindow", choices = 1, context, mode } = request;
  const control = await requireControl();
  if (!control.ok) return { ok: false, error: control.error };
  if (window.trim().toLowerCase() !== "activewindow") {
    const focusError = await focusSelector(window);
    if (focusError) return { ok: false, error: focusError };
  }
  const { key, mods } = pressKeySpec(keys);
  const useMode = effectiveMode(mode);
  let commands: string[];
  let decisionMs = 0;
  if (useMode === "human") {
    const session = humanSession();
    await humanMicroBreak();
    const rng = session.rng.fork(0x4b4559);
    const practice = practiceFactorFor(context || "global", rng);
    decisionMs = hickReactionMs(choices, rng, session.persona);
    const modGap = Math.round(modifierGapMs(rng) * practice);
    const hold = Math.max(1, Math.round((hold_ms > 0 ? hold_ms : 12) * (practice > 1 ? practice : 1)));
    const lines: string[] = ["reset"];
    let elapsed = 0;
    if (decisionMs > 0) {
      lines.push(`sleep ${decisionMs}`);
      elapsed += decisionMs;
    }
    const timed = timedKeyCommands([{ key, mods }], elapsed, modGap, hold);
    lines.push(...timed.lines);
    commands = lines;
    advanceSession(session);
  } else {
    commands = keyCommands([{ key, mods }], hold_ms);
  }
  const result = await virtualKeyboard(commands);
  return {
    ok: result.ok,
    error: result.error,
    decision_ms: decisionMs,
    combo: [mods, key].filter(Boolean).join("+"),
  };
}

export interface ClickRequest {
  button?: "left" | "middle" | "right";
  x?: number;
  y?: number;
  count?: number;
  backend?: "auto" | "hyprland" | "xtest";
  choices?: number;
  context?: string;
  mode?: InputMode;
  /** Hold the button for this many milliseconds; 0 uses the modelled dwell. */
  hold_ms?: number;
}

/**
 * Shared click implementation used by mouse_click and every GUI action tool.
 * It keeps the same idle guard, focus rules, human timing and audit entry.
 */
export async function performMouseClick(request: ClickRequest): Promise<{
  ok: boolean;
  error?: string;
  fallback?: string;
  useXtest?: boolean;
  decision_ms?: number;
  hover_ms?: number;
  link_ms?: number;
  hold_ms?: number;
}> {
  const {
    button = "left", x, y, count = 1, backend = "auto",
    choices = 1, context, mode, hold_ms = 0,
  } = request;
  const useMode = effectiveMode(mode);
  const explicitHold = Math.max(0, Math.min(5000, Math.round(hold_ms)));

  if (useMode === "agent") {
    if (x !== undefined && y !== undefined) {
      const moved = await moveCursor(x, y, { smooth: true, mode: useMode });
      if (moved.error) return { ok: false, error: moved.error };
    }
    const control = await requireControl();
    if (!control.ok) return { ok: false, error: control.error };
    const useXtest = backend === "xtest";
    const errors: string[] = [];
    const hold = explicitHold > 0 ? explicitHold : 55;
    if (useXtest) {
      for (let i = 0; i < count; i++) {
        const r = await xtest("button", [MOUSE_BUTTON[button]!, "click"]);
        if (!r.ok) errors.push(r.error || "XTEST click failed");
        if (i < count - 1) await sleep(90);
      }
    } else {
      const code = MOUSE_BUTTON[button]! + 271; // left=1 -> BTN_LEFT=272
      const lines: string[] = ["reset"];
      let elapsed = 0;
      for (let i = 0; i < count; i++) {
        if (i > 0) { lines.push("sleep 90"); elapsed += 90; }
        lines.push(`time ${elapsed}`, `button ${code} 1`, `sleep ${hold}`);
        elapsed += hold;
        lines.push(`time ${elapsed}`, `button ${code} 0`);
      }
      const r = await virtualPointer(lines);
      if (!r.ok) errors.push(r.error || "virtual pointer click failed");
    }
    await audit("mouse_click", {
      button, x, y, count, backend, useXtest, mode: useMode, hold_ms: explicitHold,
    }, errors.length === 0);
    return {
      ok: errors.length === 0,
      error: errors.length ? errors.join("; ") : undefined,
      useXtest, hold_ms: hold,
    };
  }

  const control = await requireControl();
  if (!control.ok) return { ok: false, error: control.error };
  await humanMicroBreak();
  const session = humanSession();
  const practice = practiceFactorFor(context || "global", session.rng);
  const from = await currentCursorPosition();
  const extent = await screenExtent();
  const targetResult = x !== undefined && y !== undefined ? await checkedTarget(x, y) : from;
  if (typeof targetResult === "string") return { ok: false, error: targetResult };
  const target: [number, number] = targetResult;
  const moved = x !== undefined && y !== undefined
    ? await humanNavigate(target, extent, 14, [], session.factor * practice)
    : await humanIdleDrift(from, extent);
  if (!moved.ok) return { ok: false, error: moved.error || "move before click failed" };
  const hovered = x !== undefined && y !== undefined ? await humanHover(target, extent) : null;
  if (hovered && !hovered.ok) return { ok: false, error: hovered.error || "hover before click failed" };
  const contextRng = session.rng.fork(0x434c4943);
  const t = planClickTimings(contextRng, session.persona, choices);
  const linkMs = contextRng.int(100, 250);
  const hold = explicitHold > 0 ? explicitHold : t.holdMs;
  const code = MOUSE_BUTTON[button]! + 271;
  const lines: string[] = ["reset"];
  let elapsed = 0;
  lines.push(`sleep ${linkMs}`);
  elapsed += linkMs;
  for (let i = 0; i < count; i++) {
    if (i > 0) { lines.push(`sleep ${t.doubleGapMs}`); elapsed += t.doubleGapMs; }
    lines.push(`sleep ${t.preMs}`);
    elapsed += t.preMs;
    lines.push(`time ${elapsed}`, `button ${code} 1`, `sleep ${hold}`);
    elapsed += hold;
    lines.push(`time ${elapsed}`, `button ${code} 0`, `sleep ${t.postMs}`);
    elapsed += t.postMs;
  }
  const r = await virtualPointer(lines);
  noteAgentMotion(target[0], target[1], moved.durationMs);
  if (x === undefined || y === undefined) advanceSession(session);
  await audit("mouse_click", {
    button, x, y, count, mode: useMode, fallback: moved.fallback,
    choices, context, decision_ms: t.preMs, hover_ms: hovered?.durationMs ?? 0,
    link_ms: linkMs, hold_ms: hold,
  }, r.ok);
  return {
    ok: r.ok,
    error: r.ok ? undefined : (r.error || "virtual pointer click failed"),
    fallback: moved.fallback,
    decision_ms: t.preMs,
    hover_ms: hovered?.durationMs ?? 0,
    link_ms: linkMs,
    hold_ms: hold,
  };
}

export interface ScrollRequest {
  direction: "up" | "down" | "left" | "right";
  amount?: number;
  x?: number;
  y?: number;
  mode?: InputMode;
}

/** Shared scroll implementation used by mouse_scroll and the operator layer. */
export async function performMouseScroll(request: ScrollRequest): Promise<{ ok: boolean; error?: string }> {
  const { direction, amount = 3, x, y, mode } = request;
  const useMode = effectiveMode(mode);
  if (useMode === "agent") {
    if (x !== undefined && y !== undefined) {
      const moved = await moveCursor(x, y, { smooth: true });
      if (moved.error) return { ok: false, error: moved.error };
    }
    const control = await requireControl();
    if (!control.ok) return { ok: false, error: control.error };
    const axis = direction === "up" || direction === "down" ? 0 : 1;
    const signed = direction === "down" || direction === "right" ? amount : -amount;
    const r = await virtualPointer(["reset", "time 0", `axis ${axis} ${signed}`, `axis_stop ${axis}`]);
    await audit("mouse_scroll", { direction, amount, x, y, mode: useMode }, r.ok);
    return { ok: r.ok, error: r.ok ? undefined : (r.error || "scroll failed") };
  }

  const control = await requireControl();
  if (!control.ok) return { ok: false, error: control.error };
  await humanMicroBreak();
  if (x !== undefined && y !== undefined) {
    const target = await checkedTarget(x, y);
    if (typeof target === "string") return { ok: false, error: target };
    const moved = await humanNavigate(target, await screenExtent(), 18);
    if (!moved.ok) return { ok: false, error: moved.error || "move before scroll failed" };
  }
  const axis = direction === "up" || direction === "down" ? 0 : 1;
  const step = direction === "down" || direction === "right" ? 1 : -1;
  const gaps = scrollNotches(amount);
  const lines: string[] = ["reset"];
  let elapsed = 0;
  for (let i = 0; i < amount; i++) {
    if (i > 0) {
      const gap = gaps[i - 1] ?? 100;
      lines.push(`sleep ${gap}`);
      elapsed += gap;
    }
    lines.push(`time ${elapsed}`, `axis ${axis} ${step}`);
  }
  // F3: one axis_stop for the whole batch, never after each notch.
  elapsed += 12;
  lines.push(`time ${elapsed}`, `axis_stop ${axis}`);
  const r = await virtualPointer(lines);
  advanceSession(humanSession());
  await audit("mouse_scroll", { direction, amount, x, y, mode: useMode }, r.ok);
  return { ok: r.ok, error: r.ok ? undefined : (r.error || "scroll failed") };
}

export interface TypeRequest {
  text: string;
  chunk_size?: number;
  paste_modifiers?: string;
  how?: TypingHow;
  humanize_errors?: boolean;
  mode?: InputMode;
}

/** Shared type_text implementation used by the public tool and operator layer. */
export async function performTypeText(request: TypeRequest): Promise<{
  ok: boolean; error?: string; typed?: number; pasted?: number; mode: InputMode;
}> {
  const {
    text, chunk_size = 12, paste_modifiers = PASTE_MODIFIERS,
    how, humanize_errors, mode,
  } = request;
  const control = await requireControl();
  if (!control.ok) return { ok: false, error: control.error, mode: effectiveMode(mode) };
  const useMode = effectiveMode(mode);
  if (useMode === "human") {
    const result = await typeHuman(text, paste_modifiers, how ?? "auto", humanize_errors ?? HUMAN_TYPOS);
    // typeHuman returns an MCP tool result; map it back to the shared contract.
    const message = result.content.map((c) => ("text" in c ? c.text : "")).join(" ");
    return {
      ok: !("isError" in result && result.isError),
      error: "isError" in result && result.isError ? message : undefined,
      mode: useMode,
    };
  }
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
      if (unicodeBuffer) {
        pasted += await pasteUnicodeText(unicodeBuffer, paste_modifiers, errors);
        unicodeBuffer = "";
      }
    };
    for (const ch of text) {
      const spec = charSpec(ch);
      if (spec.key) {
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
    await restoreLayout(savedLayout);
  }
  await audit("type_text", {
    chars: text.length, typed, pasted, layout_restored: savedLayout,
    clipboard_restored: !errors.some((e) => e.includes("clipboard")), mode: useMode,
  }, errors.length === 0);
  return {
    ok: errors.length === 0,
    error: errors.length ? errors.join("; ") : undefined,
    typed, pasted, mode: useMode,
  };
}

/** Press or release one mouse button without a click; exits always clean up. */
export async function performMouseButton(button: "left" | "middle" | "right", down: boolean): Promise<{ ok: boolean; error?: string }> {
  const control = await requireControl();
  if (!control.ok) return { ok: false, error: control.error };
  const code = MOUSE_BUTTON[button]! + 271;
  const result = await virtualPointer([`button ${code} ${down ? 1 : 0}`]);
  await audit("mouse_button", { button, down }, result.ok);
  return { ok: result.ok, error: result.ok ? undefined : (result.error || "mouse button failed") };
}

export function registerInputTools(server: McpServer): void {
  server.registerTool(
    "set_mode",
    {
      title: "Set input mode",
      description:
        "Switch between fast 'agent' input and human-like 'human' timing for this process. " +
        "Set persist:true to also save the choice in the config directory for future processes.",
      inputSchema: z.strictObject({
        mode: z.enum(["human", "agent"]).describe("Input mode to use for later calls"),
        persist: z.boolean().default(false).describe("Save the mode to CONFIG_DIR/mode for future processes"),
      }),
      annotations: { destructiveHint: false },
    },
    async ({ mode, persist }) => {
      setMode(mode, persist);
      await audit("set_mode", { mode, persist });
      return textResult(`Input mode set to ${mode}${persist ? " and saved for future processes" : " for this process only"}.`);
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
      if (result.error) return fail(retryLaterError(result.error));
      return textResult(`Moved cursor ${result.from.join(",")} → ${result.to.join(",")} in ${result.steps} step(s).`);
    }
  );

  server.registerTool(
    "mouse_click",
    {
      title: "Click mouse",
      description:
        "WHAT: click a mouse button, optionally after moving to a position. WHEN: activating a control or choosing a visible item. " +
        "RETURNS: button count, backend and any motion fallback. NEXT: read the screen or call the relevant GUI action tool. " +
        "Uses a real Wayland virtual pointer so native Wayland and Xwayland windows both receive the click. " +
        "Example: mouse_click({button:'left', x:100, y:200, hold_ms:120}).",
      inputSchema: z.strictObject({
        button: z.enum(["left", "middle", "right"]).default("left").describe("Mouse button to click"),
        x: z.number().int().min(0).optional().describe("Optional X coordinate to move to before clicking"),
        y: z.number().int().min(0).optional().describe("Optional Y coordinate to move to before clicking"),
        count: z.number().int().min(1).max(5).default(1).describe("Number of clicks"),
        backend: z.enum(["auto", "hyprland", "xtest"]).default("auto").describe("Input backend override (agent mode)"),
        choices: z.number().int().min(1).max(64).default(1).describe("Optional number of visible choices for Hick-Hyman decision time (human mode)"),
        context: z.string().max(200).optional().describe("Optional stable app|role|element key for E2 practice memory (human mode)"),
        hold_ms: z.number().int().min(0).max(5000).default(0).describe("Optional button hold duration; 0 uses the modelled dwell"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      const result = await performMouseClick(args);
      if (!result.ok) return fail(retryLaterError(result.error));
      const mode = effectiveMode(args.mode);
      return textResult(
        `${args.count ?? 1} × ${args.button ?? "left"} click sent ` +
        `${mode === "human" ? "with human-like timing" : `via ${result.useXtest ? "XTEST" : "Wayland virtual pointer"}`}.` +
        (result.hold_ms ? ` Hold: ${result.hold_ms}ms.` : "") +
        (result.fallback ? ` (${result.fallback})` : "")
      );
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
      const result = await performMouseScroll({ direction, amount, x, y, mode });
      if (!result.ok) return fail(retryLaterError(result.error));
      return textResult(
        `Scrolled ${direction} ${amount} step(s)` +
        (effectiveMode(mode) === "human" ? " with human-like pauses." : ".")
      );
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
      const result = await performMouseDrag({ from_x, from_y, to_x, to_y, button, duration_ms, mode });
      await audit("mouse_drag", {
        from_x, from_y, to_x, to_y, button, mode: effectiveMode(mode), fallback: result.fallback,
      }, result.ok);
      if (!result.ok) return fail(retryLaterError(result.error));
      return textResult(
        `Dragged ${button} button from ${from_x},${from_y} to ${to_x},${to_y}` +
        (effectiveMode(mode) === "human" ? " with a human-like path." : ".") +
        (result.fallback ? ` (${result.fallback})` : "")
      );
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
        choices: z.number().int().min(1).max(64).default(1).describe("Optional number of visible choices for Hick-Hyman decision time (human mode)"),
        context: z.string().max(200).optional().describe("Optional stable app|role|element key for E2 practice memory (human mode)"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ keys, hold_ms, window, choices, context, mode }) => {
      const result = await performKeyPress({ keys, hold_ms, window, choices, context, mode });
      await audit("press_key", {
        keys, hold_ms, window, mode: effectiveMode(mode), choices, context,
        decision_ms: result.decision_ms,
      }, result.ok);
      if (!result.ok) return fail(retryLaterError(result.error));
      return textResult(`Sent ${result.combo || "key"} to the focused window.`);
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
        how: z.enum(["auto", "type", "paste"]).optional()
          .describe("Force typing or clipboard paste; auto picks from text, length and the time budget"),
        humanize_errors: z.boolean().optional()
          .describe("Opt in to self-corrected typos; final text is always exact"),
        mode: MODE_PARAM,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ text, chunk_size, paste_modifiers, how, humanize_errors, mode }) => {
      const result = await performTypeText({
        text, chunk_size, paste_modifiers, how, humanize_errors, mode,
      });
      if (!result.ok) return fail(retryLaterError(result.error));
      if (result.mode === "human") {
        return textResult(`Typed ${text.length} character(s) with human-like timing.`);
      }
      return textResult(`Typed ${result.typed ?? 0} character(s) directly and pasted ${result.pasted ?? 0} non-Latin character(s).`);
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
      if (!control.ok) return fail(retryLaterError(control.error));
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
