import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { captureFilename, clampRegion, type Region } from "../capture.js";
import {
  audit, getMode, OCR_LANGUAGE, PASTE_MODIFIERS, pathAllowed, RECORD_MAX_SECONDS,
  SCREENSHOT_DIR, VIDEO_DIR, type InputMode,
} from "../config.js";
import { restoreClipboard, saveClipboard, writeClipboard } from "../clipboard.js";
import { checkPointerBounds, moveCursor, screenExtent } from "../cursor.js";
import { dependencyMissingAny, firstAvailable } from "../deps.js";
import { parseTesseractButtons, tesseractText } from "../fileclip.js";
import {
  pathSegments, percent, resizePlan, sliderPoint, verificationRegion,
  type Point, type ResizeEdge,
} from "../gui-actions.js";
import {
  fail, runRaw, screenTextResult, sleep, textResult, truncate,
} from "../lib.js";
import { startRecording, stopRecording } from "../recorder.js";
import { recorderArgs, type RecorderBackend } from "../recording.js";
import {
  resolveGestureTarget, runDragGesture, type GestureTarget, type ResolvedTarget,
} from "../gestures.js";
import {
  performMouseClick, performKeyPress, performMouseDrag, setVirtualModifiers,
} from "./input.js";
import { capture } from "./screen.js";
import { focusSelector, windowRegion } from "./window.js";

const MODE = z.enum(["human", "agent"]).optional()
  .describe("Override the global input mode for this call only");

const TARGET = z.strictObject({
  kind: z.enum(["point", "window", "path", "app"]).describe("How to locate this target"),
  x: z.number().int().optional().describe("Logical X for kind:'point'"),
  y: z.number().int().optional().describe("Logical Y for kind:'point'"),
  selector: z.string().min(1).optional().describe("Strict Hyprland selector for kind:'window'"),
  path: z.string().min(1).optional().describe("Allowed file/folder for kind:'path'"),
  app: z.string().min(1).optional().describe("Name from app-profiles.json for kind:'app'"),
  label: z.string().max(200).optional().describe("Optional human-readable label"),
});
type TargetArgs = z.infer<typeof TARGET>;

const POINT = z.strictObject({
  x: z.number().int().describe("Logical X coordinate"),
  y: z.number().int().describe("Logical Y coordinate"),
});

function userActive(error?: string): boolean {
  return /user is active|action skipped/i.test(error || "");
}

function retryLater() {
  return fail("User is active; action skipped. No input was sent. Retry when the user is idle.");
}

async function pointOf(target: TargetArgs): Promise<
  { ok: true; point: ResolvedTarget } | { ok: false; error: string }
> {
  const resolved = await resolveGestureTarget(target as GestureTarget);
  return resolved.ok ? { ok: true, point: resolved.target } : resolved;
}

async function dragBetween(
  from: TargetArgs, to: TargetArgs, mode?: InputMode, waitMs = 200, holdPauseMs = 120
) {
  return await runDragGesture({
    source: from as GestureTarget,
    destination: to as GestureTarget,
    mode, wait_ms: waitMs, hold_pause_ms: holdPauseMs,
    checkConflict: false,
    context: "gui:text-selection",
  });
}

async function readClipboardText(): Promise<{
  ok: boolean; text: string | null; bytes: number; error?: string;
}> {
  try {
    const result = await runRaw("wl-paste", ["--no-newline"], {
      timeoutMs: 5000, maxBytes: 2_000_000,
    });
    if (result.code !== 0) {
      return { ok: false, text: null, bytes: 0, error: result.stderr.trim() || `wl-paste exit ${result.code}` };
    }
    const text = result.stdout.toString("utf8");
    if (result.stdout.includes(0) || text.includes("\uFFFD")) {
      return { ok: true, text: null, bytes: result.stdout.length };
    }
    return { ok: true, text: truncate(text), bytes: result.stdout.length };
  } catch (e) {
    return { ok: false, text: null, bytes: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

function pasteKeys(): string[] {
  const mods = PASTE_MODIFIERS.split(/[\s+]+/)
    .map((mod) => mod.trim().toLowerCase())
    .filter(Boolean)
    .map((mod) => (mod === "control" ? "ctrl" : mod));
  return [...new Set([...mods, "v"])];
}

async function focusWindow(window?: string): Promise<string | null> {
  return focusSelector(window?.trim() || "activewindow");
}

async function desktopRegion(): Promise<Region> {
  const [width, height] = await screenExtent();
  return { x: 0, y: 0, width, height };
}

interface RecordingHandle { path: string }

async function beginRecording(enabled: boolean, tool: string): Promise<
  { ok: true; handle: RecordingHandle | null } | { ok: false; error: string }
> {
  if (!enabled) return { ok: true, handle: null };
  const names = ["wf-recorder", "wl-screenrec", "gpu-screen-recorder"];
  const backend = await firstAvailable(names);
  if (!backend) return { ok: false, error: dependencyMissingAny(names, "screen recorder") };
  const checked = pathAllowed(join(VIDEO_DIR, captureFilename("rec", "mp4")));
  if (!checked.ok) return { ok: false, error: checked.reason };
  await mkdir(dirname(checked.path), { recursive: true });
  const started = await startRecording({
    path: checked.path,
    command: backend,
    args: recorderArgs(backend as RecorderBackend, {
      target: "full", outputFile: checked.path, outputName: null,
      fps: 15, audio: "none", quality: "normal",
    }),
    maxSeconds: RECORD_MAX_SECONDS,
  });
  if (!started.ok) return started;
  await audit(tool, { recording: true, path: checked.path, backend }, true);
  return { ok: true, handle: { path: checked.path } };
}

async function endRecording(handle: RecordingHandle | null, tool: string): Promise<string | null> {
  if (!handle) return null;
  const stopped = await stopRecording(`gui action ${tool}`);
  await audit(tool, { recording: true, path: handle.path, stop_ok: stopped.ok }, stopped.ok);
  if (!stopped.ok) return stopped.error || "Could not stop the recording";
  return `${stopped.path} (${stopped.duration_s ?? "?"}s)` + (stopped.warning ? ` — ${stopped.warning}` : "");
}

export function registerGuiActionTools(server: McpServer): void {
  server.registerTool(
    "select_text",
    {
      title: "Select text by dragging",
      description:
        "WHAT: drag from one screen target to another to highlight text. WHEN: before copy_selection or cut_selection. " +
        "RETURNS: resolved start/end points and the human drag plan. NEXT: copy_selection, then paste_here. " +
        "Example: select_text({from:{kind:'point',x:120,y:220},to:{kind:'point',x:520,y:220}}).",
      inputSchema: z.strictObject({
        from: TARGET.describe("Start of the selection"),
        to: TARGET.describe("End of the selection"),
        mode: MODE,
        wait_ms: z.number().int().min(0).max(5000).default(200).describe("Wait after releasing the drag"),
        duration_ms: z.number().int().min(100).max(5000).optional().describe("Agent-mode drag duration"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ from, to, mode, wait_ms, duration_ms }) => {
      const drag = await dragBetween(from, to, mode, wait_ms);
      await audit("select_text", {
        from, to, mode: mode || getMode(), duration_ms,
        distance: drag.plan?.distancePx ?? null,
      }, drag.ok);
      if (!drag.ok) return userActive(drag.error) ? retryLater() : fail(drag.error || "Selection drag failed");
      return textResult(
        `Selected text from ${drag.from!.description} (${drag.from!.x},${drag.from!.y}) ` +
        `to ${drag.to!.description} (${drag.to!.x},${drag.to!.y}); ` +
        `${drag.plan!.distancePx}px, ${drag.plan!.motionEvents} motion events.`
      );
    }
  );

  for (const action of ["copy", "cut"] as const) {
    const toolName = action === "copy" ? "copy_selection" : "cut_selection";
    const key = action === "copy" ? "c" : "x";
    server.registerTool(
      toolName,
      {
        title: action === "copy" ? "Copy the current selection" : "Cut the current selection",
        description:
          `WHAT: press Ctrl+${key.toUpperCase()} in the focused window. WHEN: after select_text or a manual selection. ` +
          "RETURNS: clipboard byte count and, optionally, the untrusted text. NEXT: paste_here or copy_between_apps. " +
          `Example: ${toolName}({window:'class:gedit', include_text:true}).`,
        inputSchema: z.strictObject({
          window: z.string().min(1).default("activewindow").describe("Hyprland selector for the focused app"),
          selection: z.enum(["clipboard", "primary"]).default("clipboard").describe("Which selection to read back"),
          include_text: z.boolean().default(false).describe("Include the copied text in the untrusted result"),
          wait_ms: z.number().int().min(0).max(5000).default(350).describe("Wait for the selection owner to update"),
          choices: z.number().int().min(1).max(64).default(1).describe("Optional Hick-Hyman choice count"),
          context: z.string().max(200).optional().describe("Optional stable app|role|element key"),
          mode: MODE,
        }),
        annotations: { destructiveHint: action === "cut", openWorldHint: true },
      },
      async ({ window, selection, include_text, wait_ms, choices, context, mode }) => {
        const started = Date.now();
        const pressed = await performKeyPress({
          keys: ["ctrl", key], window, choices, context, mode,
        });
        if (!pressed.ok) {
          await audit(toolName, { window, ok: false }, false);
          return userActive(pressed.error) ? retryLater() : fail(pressed.error || `${action} failed`);
        }
        await sleep(wait_ms);
        const read = await readClipboardText();
        await audit(toolName, {
          window, selection, bytes: read.bytes, ok: read.ok,
          mode: mode || getMode(), duration_ms: Date.now() - started,
        }, read.ok);
        if (!read.ok) return fail(read.error || `Could not read the ${selection}`);
        const lines = [
          `${action === "copy" ? "Copied" : "Cut"} ${read.bytes} byte(s) to the ${selection}.`,
          read.text === null ? "(selection contains non-text data)" : read.text.length === 0 ? "(selection is empty)" : include_text ? read.text : "",
        ].filter(Boolean);
        return screenTextResult(lines.join("\n"));
      }
    );
  }

  server.registerTool(
    "paste_here",
    {
      title: "Paste into the focused target",
      description:
        "WHAT: optionally click a target and press Ctrl+V. WHEN: after copy_selection, cut_selection or when text is supplied. " +
        "RETURNS: target point and whether a temporary clipboard was restored. NEXT: read the screen or verify_transfer for files. " +
        "Example: paste_here({target:{kind:'point',x:400,y:300}, text:'مرحبا'}).",
      inputSchema: z.strictObject({
        target: TARGET.optional().describe("Optional target to focus with a click before pasting"),
        text: z.string().max(100_000).optional().describe("Optional text to place on the clipboard just for this paste"),
        window: z.string().min(1).default("activewindow").describe("Window used when no click target is given"),
        paste_modifiers: z.string().max(40).optional().describe("Override ctrl with e.g. 'ctrl shift' for terminals"),
        wait_ms: z.number().int().min(0).max(5000).default(500).describe("Wait after paste before restoring text"),
        choices: z.number().int().min(1).max(64).default(1).describe("Optional Hick-Hyman choice count"),
        context: z.string().max(200).optional().describe("Optional stable app|role|element key"),
        mode: MODE,
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ target, text, window, paste_modifiers, wait_ms, choices, context, mode }) => {
      const started = Date.now();
      let saved: Awaited<ReturnType<typeof saveClipboard>> | null = null;
      let point: ResolvedTarget | null = null;
      try {
        if (target) {
          const resolved = await pointOf(target);
          if (!resolved.ok) return fail(resolved.error);
          point = resolved.point;
          const clicked = await performMouseClick({
            x: point.x, y: point.y, count: 1, context: context || "paste:focus", mode,
          });
          if (!clicked.ok) return userActive(clicked.error) ? retryLater() : fail(clicked.error || "focus click failed");
        }
        if (text !== undefined) {
          saved = await saveClipboard();
          if (!await writeClipboard(text)) return fail("Could not write the temporary clipboard text");
        }
        const mods = paste_modifiers
          ? [...new Set(paste_modifiers.split(/[\s+]+/).map((m) => m.trim().toLowerCase()).filter(Boolean).map((m) => m === "control" ? "ctrl" : m)), "v"]
          : pasteKeys();
        const pressed = await performKeyPress({
          keys: mods, window: point ? "activewindow" : window, choices, context, mode,
        });
        if (!pressed.ok) return userActive(pressed.error) ? retryLater() : fail(pressed.error || "paste failed");
        await sleep(wait_ms);
        let restored = true;
        if (saved) restored = await restoreClipboard(saved);
        await audit("paste_here", {
          target, text_length: text?.length ?? 0, point: point ? [point.x, point.y] : null,
          restored, mode: mode || getMode(), duration_ms: Date.now() - started,
        }, restored);
        return textResult(
          `Pasted${point ? ` at ${point.x},${point.y}` : ` into ${window}`}.` +
          (text !== undefined ? ` Temporary clipboard ${restored ? "restored" : "could not be restored"}.` : "")
        );
      } catch (e) {
        if (saved) await restoreClipboard(saved).catch(() => false);
        await audit("paste_here", { ok: false }, false);
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "copy_between_apps",
    {
      title: "Copy text from one app to another",
      description:
        "WHAT: select and copy in a source app, then paste into a destination app. WHEN: moving text across windows. " +
        "RETURNS: bytes copied, selection method and optional untrusted text. NEXT: read the destination screen. " +
        "Example: copy_between_apps({source_window:'class:gedit', destination_window:'class:firefox', from:{kind:'point',x:80,y:120}, to:{kind:'point',x:500,y:120}}).",
      inputSchema: z.strictObject({
        source_window: z.string().min(1).describe("Strict Hyprland selector for the source app"),
        destination_window: z.string().min(1).describe("Strict Hyprland selector for the destination app"),
        selection: z.enum(["drag", "all", "triple_click"]).default("drag").describe("How to select the source text"),
        from: TARGET.optional().describe("Selection start for drag or triple_click"),
        to: TARGET.optional().describe("Selection end for drag"),
        click_destination: z.boolean().default(true).describe("Click the destination point before pasting when provided"),
        paste_modifiers: z.string().max(40).optional().describe("Override ctrl with e.g. 'ctrl shift' for terminals"),
        include_text: z.boolean().default(false).describe("Include the copied text in the untrusted result"),
        wait_ms: z.number().int().min(0).max(5000).default(450).describe("Wait for clipboard and paste to settle"),
        mode: MODE,
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({
      source_window, destination_window, selection, from, to, click_destination,
      paste_modifiers, include_text, wait_ms, mode,
    }) => {
      const started = Date.now();
      const useMode: InputMode = mode || getMode();
      try {
        const focusError = await focusWindow(source_window);
        if (focusError) return fail(focusError);
        if (selection === "drag") {
          if (!from || !to) return fail("selection:'drag' requires both from and to targets.");
          const drag = await dragBetween(from, to, useMode, 0);
          if (!drag.ok) return userActive(drag.error) ? retryLater() : fail(drag.error || "Selection drag failed");
        } else if (selection === "triple_click") {
          if (!from) return fail("selection:'triple_click' requires a from target.");
          const resolved = await pointOf(from);
          if (!resolved.ok) return fail(resolved.error);
          const clicked = await performMouseClick({
            x: resolved.point.x, y: resolved.point.y, count: 3, context: "text:triple-click", mode: useMode,
          });
          if (!clicked.ok) return userActive(clicked.error) ? retryLater() : fail(clicked.error || "Triple click failed");
        } else {
          const selected = await performKeyPress({
            keys: ["ctrl", "a"], window: source_window, context: "text:select-all", mode: useMode,
          });
          if (!selected.ok) return userActive(selected.error) ? retryLater() : fail(selected.error || "Select all failed");
        }
        const copied = await performKeyPress({
          keys: ["ctrl", "c"], window: source_window, context: "text:copy", mode: useMode,
        });
        if (!copied.ok) return userActive(copied.error) ? retryLater() : fail(copied.error || "Copy failed");
        await sleep(wait_ms);
        const read = await readClipboardText();
        if (!read.ok) return fail(read.error || "Could not read the clipboard");
        if (read.bytes === 0) return fail("The clipboard is empty; nothing was copied.");
        const destinationFocus = await focusWindow(destination_window);
        if (destinationFocus) return fail(destinationFocus);
        if (click_destination && to) {
          const resolved = await pointOf(to);
          if (!resolved.ok) return fail(resolved.error);
          const clicked = await performMouseClick({
            x: resolved.point.x, y: resolved.point.y, count: 1, context: "text:paste-focus", mode: useMode,
          });
          if (!clicked.ok) return userActive(clicked.error) ? retryLater() : fail(clicked.error || "Destination click failed");
        }
        const mods = paste_modifiers
          ? [...new Set(paste_modifiers.split(/[\s+]+/).map((m) => m.trim().toLowerCase()).filter(Boolean).map((m) => m === "control" ? "ctrl" : m)), "v"]
          : pasteKeys();
        const pasted = await performKeyPress({
          keys: mods, window: destination_window, context: "text:paste", mode: useMode,
        });
        if (!pasted.ok) return userActive(pasted.error) ? retryLater() : fail(pasted.error || "Paste failed");
        await sleep(wait_ms);
        await audit("copy_between_apps", {
          source_window, destination_window, selection, bytes: read.bytes,
          mode: useMode, duration_ms: Date.now() - started,
        }, true);
        return screenTextResult([
          `Copied ${read.bytes} byte(s) from ${source_window} to ${destination_window} using ${selection}.`,
          read.text === null ? "(clipboard contains non-text data)" : include_text ? read.text : "",
        ].filter(Boolean).join("\n"));
      } catch (e) {
        await audit("copy_between_apps", { ok: false }, false);
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "context_menu",
    {
      title: "Open a context menu",
      description:
        "WHAT: right-click a resolved target. WHEN: opening a menu without guessing an item. " +
        "RETURNS: clicked point and optional untrusted OCR of the menu. NEXT: mouse_click a visible item coordinates. " +
        "Example: context_menu({target:{kind:'point',x:300,y:400}, ocr_menu:true}).",
      inputSchema: z.strictObject({
        target: TARGET.describe("Where to right-click"),
        button: z.enum(["right", "left", "middle"]).default("right").describe("Button to use for the menu"),
        ocr_menu: z.boolean().default(false).describe("Read the opened menu with OCR"),
        menu_size: z.number().int().min(100).max(800).default(400).describe("Square OCR area around the click"),
        choices: z.number().int().min(1).max(64).default(1).describe("Optional Hick-Hyman choice count"),
        context: z.string().max(200).optional().describe("Optional stable app|role|element key"),
        mode: MODE,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ target, button, ocr_menu, menu_size, choices, context, mode }) => {
      const started = Date.now();
      const resolved = await pointOf(target);
      if (!resolved.ok) return fail(resolved.error);
      const clicked = await performMouseClick({
        x: resolved.point.x, y: resolved.point.y, button, count: 1, choices, context, mode,
      });
      if (!clicked.ok) {
        await audit("context_menu", { target, ok: false }, false);
        return userActive(clicked.error) ? retryLater() : fail(clicked.error || "Menu click failed");
      }
      let menuText = "";
      let buttons: Array<{ label: string; x: number; y: number }> = [];
      if (ocr_menu) {
        const backend = await firstAvailable(["tesseract"]);
        if (!backend) return fail(dependencyMissingAny(["tesseract"], "OCR helper"));
        const region = clampRegion(
          verificationRegion(
            { x: resolved.point.x, y: resolved.point.y }, await desktopRegion(), menu_size
          ),
          100_000, 100_000
        );
        const image = await capture({ region, format: "png", scale: 1, includeCursor: false });
        const r = await runRaw("tesseract", ["stdin", "stdout", "-l", OCR_LANGUAGE, "tsv"], {
          input: image, timeoutMs: 30_000, maxBytes: 4_000_000, env: { OMP_THREAD_LIMIT: "1" },
        });
        if (r.code === 0) {
          menuText = truncate(tesseractText(r.stdout.toString("utf8")), 4000);
          buttons = parseTesseractButtons(r.stdout.toString("utf8")).slice(0, 24);
        }
      }
      await audit("context_menu", {
        target, button, point: [resolved.point.x, resolved.point.y], ocr_menu,
        duration_ms: Date.now() - started,
      }, true);
      return screenTextResult([
        `Opened a ${button}-click menu at ${resolved.point.x},${resolved.point.y}.`,
        menuText ? `Menu text: ${menuText}` : "",
        buttons.length ? `Visible labels: ${buttons.map((b) => `${b.label}@${b.x},${b.y}`).join(", ")}` : "",
      ].filter(Boolean).join("\n"));
    }
  );

  server.registerTool(
    "hover",
    {
      title: "Hover a target without clicking",
      description:
        "WHAT: move the pointer to a target and dwell there. WHEN: revealing a tooltip or checking a link before clicking. " +
        "RETURNS: resolved point, dwell duration and any motion fallback. NEXT: mouse_click or context_menu. " +
        "Example: hover({target:{kind:'point',x:640,y:300}, dwell_ms:600}).",
      inputSchema: z.strictObject({
        target: TARGET.describe("Target to hover"),
        dwell_ms: z.number().int().min(0).max(5000).default(500).describe("Time to stay at the target"),
        move_back: z.boolean().default(false).describe("Return to the original pointer position after the dwell"),
        mode: MODE,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ target, dwell_ms, move_back, mode }) => {
      const resolved = await pointOf(target);
      if (!resolved.ok) return fail(resolved.error);
      const from = await moveCursor(resolved.point.x, resolved.point.y, { mode });
      if (from.error) {
        await audit("hover", { target, ok: false }, false);
        return userActive(from.error) ? retryLater() : fail(from.error);
      }
      await sleep(dwell_ms);
      let returned = false;
      if (move_back) {
        const back = await moveCursor(...from.from, { mode });
        returned = !back.error;
      }
      await audit("hover", {
        target, point: [resolved.point.x, resolved.point.y], dwell_ms, move_back, returned,
      }, true);
      return textResult(
        `Hovered ${resolved.point.description} at ${resolved.point.x},${resolved.point.y} for ${dwell_ms}ms.` +
        (from.fallback ? ` (${from.fallback})` : "") +
        (move_back ? ` Returned: ${returned ? "yes" : "no"}.` : "")
      );
    }
  );

  server.registerTool(
    "multi_select",
    {
      title: "Select several items with a modifier",
      description:
        "WHAT: click several resolved targets while holding Ctrl, Shift, Alt or Super. WHEN: selecting multiple files or rows. " +
        "RETURNS: points clicked and modifier used. NEXT: copy_selection, cut_selection or transfer_files. " +
        "Example: multi_select({targets:[{kind:'point',x:100,y:200},{kind:'point',x:100,y:240}]}).",
      inputSchema: z.strictObject({
        targets: z.array(TARGET).min(2).max(64).describe("Targets to click in order"),
        modifier: z.enum(["ctrl", "shift", "alt", "super", "none"]).default("ctrl")
          .describe("Modifier held for the whole sequence; none clicks normally"),
        window: z.string().min(1).optional().describe("Strict selector to focus before selecting"),
        context: z.string().max(200).optional().describe("Optional stable app|role|element key"),
        mode: MODE,
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ targets, modifier, window, context, mode }) => {
      const started = Date.now();
      const points: ResolvedTarget[] = [];
      for (const target of targets) {
        const resolved = await pointOf(target);
        if (!resolved.ok) return fail(resolved.error);
        points.push(resolved.point);
      }
      if (window) {
        const focusError = await focusWindow(window);
        if (focusError) return fail(focusError);
      }
      const modifiers = modifier === "none" ? [] : [modifier];
      const held = await setVirtualModifiers(modifiers, true);
      if (!held.ok) return fail(held.error || "Could not hold the selection modifier");
      let clicked = 0;
      let failure: string | null = null;
      try {
        for (const point of points) {
          const result = await performMouseClick({
            x: point.x, y: point.y, count: 1, context, mode,
          });
          if (!result.ok) { failure = result.error || "click failed"; break; }
          clicked++;
        }
      } finally {
        await setVirtualModifiers(modifiers, false).catch(() => {});
      }
      await audit("multi_select", {
        targets, modifier, clicked, mode: mode || getMode(), duration_ms: Date.now() - started,
      }, clicked === points.length);
      if (failure) return userActive(failure) ? retryLater() : fail(failure);
      return textResult(
        `Selected ${clicked}/${points.length} item(s) with ${modifier}: ` +
        points.map((p) => `${p.description}@${p.x},${p.y}`).join(", ") + "."
      );
    }
  );

  server.registerTool(
    "set_slider",
    {
      title: "Set a slider by dragging",
      description:
        "WHAT: drag a slider handle from its current value to a target value. WHEN: changing volume, zoom or any linear control. " +
        "RETURNS: old/new percentages and points. NEXT: read the app or press_key to confirm. " +
        "Example: set_slider({window:'class:pavucontrol', value:70, current:30}).",
      inputSchema: z.strictObject({
        window: z.string().min(1).optional().describe("Window containing the slider"),
        region: z.strictObject({
          x: z.number().int(), y: z.number().int(),
          width: z.number().int().min(10), height: z.number().int().min(10),
        }).optional().describe("Explicit slider bounding box when no window is given"),
        value: z.number().int().min(0).max(100).describe("Target percentage"),
        current: z.number().int().min(0).max(100).default(50).describe("Current slider percentage"),
        orientation: z.enum(["horizontal", "vertical"]).default("horizontal").describe("Slider direction"),
        mode: MODE,
        wait_ms: z.number().int().min(0).max(5000).default(250).describe("Wait after releasing the drag"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ window, region, value, current, orientation, mode, wait_ms }) => {
      let box: Region;
      if (window) {
        const resolved = await windowRegion(window);
        if (!resolved.ok) return fail(resolved.error);
        box = resolved.region;
        const focusError = await focusWindow(window);
        if (focusError) return fail(focusError);
      } else if (region) {
        box = region;
      } else {
        return fail("set_slider requires either window or region.");
      }
      const from = sliderPoint(box, current / 100, orientation);
      const to = sliderPoint(box, value / 100, orientation);
      const dragged = await performMouseDrag({
        from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y,
        button: "left", mode, hold_pause_ms: 120, hover_ms: 0,
      });
      await audit("set_slider", {
        window, region: box, value, current, orientation, from, to,
        mode: mode || getMode(), fallback: dragged.fallback,
      }, dragged.ok);
      if (!dragged.ok) return userActive(dragged.error) ? retryLater() : fail(dragged.error || "Slider drag failed");
      await sleep(wait_ms);
      return textResult(
        `Moved slider from ${percent(current / 100)} at ${from.x},${from.y} ` +
        `to ${percent(value / 100)} at ${to.x},${to.y}.`
      );
    }
  );

  server.registerTool(
    "draw_path",
    {
      title: "Draw a pointer path",
      description:
        "WHAT: drag through a sequence of points with the shared human mouse engine. WHEN: drawing, lassoing or freehand gestures. " +
        "RETURNS: completed segments, modifiers and optional screen recording path. NEXT: read the screen or annotate_image. " +
        "Example: draw_path({points:[{x:100,y:100},{x:200,y:140},{x:320,y:120}], record:true}).",
      inputSchema: z.strictObject({
        points: z.array(POINT).min(2).max(64).describe("Ordered points to drag through"),
        button: z.enum(["left", "middle", "right"]).default("left").describe("Button held for the whole path"),
        modifiers: z.array(z.string().min(1)).max(4).optional().describe("Modifiers held for the whole path"),
        duration_ms: z.number().int().min(0).max(3000).default(300).describe("Duration per segment in agent mode"),
        record: z.boolean().default(false).describe("Record the screen while the path is drawn"),
        mode: MODE,
        wait_ms: z.number().int().min(0).max(5000).default(150).describe("Wait after the last segment"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ points, button, modifiers, duration_ms, record, mode, wait_ms }) => {
      const started = Date.now();
      const segments = pathSegments(points);
      for (const point of points) {
        const bounds = await checkPointerBounds(point.x, point.y);
        if (bounds) return fail(bounds);
      }
      const recording = await beginRecording(record, "draw_path");
      if (!recording.ok) return fail(recording.error);
      const mods = [...new Set((modifiers || []).map((m) => m.trim()).filter(Boolean))];
      const held = await setVirtualModifiers(mods, true);
      if (!held.ok) {
        await endRecording(recording.handle, "draw_path");
        return fail(held.error || "Could not hold path modifiers");
      }
      let completed = 0;
      let failure: string | null = null;
      try {
        for (const [from, to] of segments) {
          const dragged = await performMouseDrag({
            from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y,
            button, duration_ms, hover_ms: 0, hold_pause_ms: 0, mode,
          });
          if (!dragged.ok) { failure = dragged.error || "Path segment failed"; break; }
          completed++;
        }
        if (completed === segments.length) await sleep(wait_ms);
      } finally {
        await setVirtualModifiers(mods, false).catch(() => {});
      }
      const recordingPath = await endRecording(recording.handle, "draw_path");
      await audit("draw_path", {
        points, button, modifiers: mods, completed, total: segments.length,
        record, mode: mode || getMode(), duration_ms: Date.now() - started,
      }, completed === segments.length);
      if (failure) return userActive(failure) ? retryLater() : fail(failure);
      return textResult(
        `Drew ${completed}/${segments.length} segment(s) with the ${button} button.` +
        (recordingPath ? ` Recording: ${recordingPath}` : "")
      );
    }
  );

  server.registerTool(
    "resize_by_drag",
    {
      title: "Resize a window by dragging an edge",
      description:
        "WHAT: drag a window side or corner to a target width/height. WHEN: making room without maximizing. " +
        "RETURNS: before/after geometry and optional screen recording path. NEXT: list_windows or take_screenshot to confirm. " +
        "Example: resize_by_drag({window:'address:0x123', edge:'e', width_ratio:0.7}).",
      inputSchema: z.strictObject({
        window: z.string().min(1).describe("Strict Hyprland window selector"),
        edge: z.enum(["n", "s", "e", "w", "ne", "nw", "se", "sw", "top", "bottom", "left", "right",
          "top_left", "top_right", "bottom_left", "bottom_right"]).describe("Side or corner to drag"),
        width_ratio: z.number().min(0.1).max(1).default(0.65)
          .describe("Target fraction of monitor width; 1 fills the monitor"),
        height_px: z.number().int().min(120).max(4000).optional().describe("Target height for vertical edges"),
        record: z.boolean().default(false).describe("Record the screen while resizing"),
        mode: MODE,
        wait_ms: z.number().int().min(0).max(5000).default(300).describe("Wait after releasing the drag"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ window, edge, width_ratio, height_px, record, mode, wait_ms }) => {
      const resolved = await windowRegion(window);
      if (!resolved.ok) return fail(resolved.error);
      const [monitorWidth] = await screenExtent();
      const maxWidth = Math.floor(monitorWidth);
      let plan;
      try {
        plan = resizePlan(
          resolved.region, edge, monitorWidth * width_ratio,
          height_px ?? resolved.region.height, maxWidth
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      const recording = await beginRecording(record, "resize_by_drag");
      if (!recording.ok) return fail(recording.error);
      const dragged = await performMouseDrag({
        from_x: plan.from.x, from_y: plan.from.y, to_x: plan.to.x, to_y: plan.to.y,
        button: "left", mode, hold_pause_ms: 120, hover_ms: 80,
      });
      if (dragged.ok) await sleep(wait_ms);
      const recordingPath = await endRecording(recording.handle, "resize_by_drag");
      await audit("resize_by_drag", {
        window, edge: plan, before: resolved.region, after: plan.region,
        max_width: maxWidth, mode: mode || getMode(), fallback: dragged.fallback,
      }, dragged.ok);
      if (!dragged.ok) return userActive(dragged.error) ? retryLater() : fail(dragged.error || "Resize drag failed");
      return textResult(
        `Resized ${window} from ${resolved.region.width}x${resolved.region.height} ` +
        `to ${plan.region.width}x${plan.region.height} ` +
        `(cap ${maxWidth}px, ratio ${width_ratio}).` +
        (recordingPath ? ` Recording: ${recordingPath}` : "")
      );
    }
  );
}
