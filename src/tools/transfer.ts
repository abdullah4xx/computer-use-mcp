import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit, getMode, pathAllowed, type InputMode } from "../config.js";
import { conflictSummary } from "../fileclip.js";
import { runDragGesture, type GestureTarget } from "../gestures.js";
import {
  fail, markdownTable, textResult,
} from "../lib.js";
import { safeCopy, verifyTransferItem, type TransferCheck, type SourceExpectation } from "../transfer.js";
import {
  checkScreenConflict, pasteFileClipboard, revealPaths, writeFileUris,
} from "./fileclipboard.js";

type Strategy = "gui_drag" | "gui_clipboard" | "fs";

const TARGET = z.strictObject({
  kind: z.enum(["point", "window", "path", "app"]).describe("How to locate this end of the gesture"),
  x: z.number().int().optional().describe("Logical X for kind:'point'"),
  y: z.number().int().optional().describe("Logical Y for kind:'point'"),
  selector: z.string().min(1).optional().describe("Strict Hyprland selector for kind:'window' or a path override"),
  path: z.string().min(1).optional().describe("Allowed file/folder for kind:'path'"),
  app: z.string().min(1).optional().describe("Name from app-profiles.json for kind:'app'"),
  label: z.string().max(200).optional().describe("Optional human-readable label"),
});

function userActive(error?: string): boolean {
  return /user is active|action skipped/i.test(error || "");
}

function retryLater(): ReturnType<typeof fail> {
  return fail("User is active; action skipped. No input was sent. Retry when the user is idle.");
}

type ScreenConflict = NonNullable<Awaited<ReturnType<typeof checkScreenConflict>>>;

function conflictResult(conflict: ScreenConflict) {
  return textResult(conflictSummary(conflict));
}

function autoStrategies(mode: InputMode, show: boolean): Strategy[] {
  return mode === "human" && show ? ["gui_drag", "gui_clipboard", "fs"] : ["fs"];
}

export function registerTransferTools(server: McpServer): void {
  server.registerTool(
    "drag_and_drop",
    {
      title: "Drag and drop between screen targets",
      description:
        "WHAT: drag from one resolved screen target to another with the shared human mouse engine. " +
        "WHEN: moving an item between windows, folders or apps. RETURNS: resolved points, drag plan and any conflict dialog. " +
        "NEXT: verify_transfer or ask the user about a NEEDS_DECISION dialog. " +
        "Example: drag_and_drop({source:{kind:'path',path:'~/Downloads/a.txt'},destination:{kind:'path',path:'~/Documents'}}).",
      inputSchema: z.strictObject({
        source: TARGET.describe("Where the drag starts"),
        destination: TARGET.describe("Where the drag ends"),
        button: z.enum(["left", "middle", "right"]).default("left").describe("Pointer button to hold"),
        duration_ms: z.number().int().min(100).max(5000).optional().describe("Agent-mode drag duration"),
        hover_ms: z.number().int().min(0).max(1000).optional().describe("Hover at the source before pressing"),
        modifiers: z.array(z.string().min(1)).max(4).optional().describe("Modifiers held for the whole gesture"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
        wait_ms: z.number().int().min(0).max(5000).default(700).describe("Wait after release for the drop to settle"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ source, destination, button, duration_ms, hover_ms, modifiers, mode, wait_ms }) => {
      const started = Date.now();
      const gesture = await runDragGesture({
        source: source as GestureTarget,
        destination: destination as GestureTarget,
        button, duration_ms, hover_ms, modifiers, mode, wait_ms,
        context: "gesture:drag-and-drop",
      });
      const base = {
        source, destination, button, modifiers: modifiers || [],
        mode: mode || getMode(),
        from: gesture.from ? [gesture.from.x, gesture.from.y] : null,
        to: gesture.to ? [gesture.to.x, gesture.to.y] : null,
        plan: gesture.plan || null,
        duration_ms: Date.now() - started,
      };
      if (!gesture.ok) {
        if (userActive(gesture.error)) return retryLater();
        await audit("drag_and_drop", base, false);
        return fail(gesture.error || "Drag failed");
      }
      await audit("drag_and_drop", { ...base, fallback: gesture.fallback || null }, true);
      if (gesture.conflict) return conflictResult(gesture.conflict);
      const from = gesture.from!;
      const to = gesture.to!;
      const warnings = [...from.warnings, ...to.warnings];
      return textResult([
        `Dragged ${from.description} → ${to.description}.`,
        `From ${from.x},${from.y} to ${to.x},${to.y} ` +
          `(${gesture.plan?.distancePx ?? 0}px, ${gesture.plan?.motionEvents ?? 0} motion events).`,
        gesture.fallback ? `Fallback: ${gesture.fallback}` : "",
        ...warnings.map((warning) => `Warning: ${warning}`),
      ].filter(Boolean).join("\n"));
    }
  );

  server.registerTool(
    "transfer_files",
    {
      title: "Transfer files with GUI or filesystem backend",
      description:
        "WHAT: copy files to a folder using a visible drag, file clipboard, or verified filesystem copy. " +
        "WHEN: moving files between allowed locations. RETURNS: strategy chain, per-file verification and any conflict dialog. " +
        "NEXT: ask the user about NEEDS_DECISION; otherwise verify_transfer. " +
        "Example: transfer_files({sources:['~/Downloads/a.txt'],destination:'~/Documents'}).",
      inputSchema: z.strictObject({
        sources: z.array(z.string().min(1)).min(1).max(100).describe("Allowed source paths"),
        destination: z.string().min(1).describe("Allowed destination directory"),
        strategy: z.enum(["auto", "gui_drag", "gui_clipboard", "fs"]).default("auto")
          .describe("auto uses GUI attempts in human mode with show:true, otherwise fs"),
        show: z.boolean().default(true).describe("Allow visible GUI attempts in human mode"),
        verify: z.enum(["exists", "size", "sha256"]).default("sha256").describe("Verification level"),
        expect_source: z.enum(["kept", "removed", "any"]).default("kept").describe("Expected source state"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
        wait_ms: z.number().int().min(0).max(10_000).default(1500).describe("Wait for GUI copy to settle"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ sources, destination, strategy, show, verify, expect_source, mode, wait_ms }) => {
      const started = Date.now();
      const useMode: InputMode = mode || getMode();
      const attempts: Strategy[] = [];
      try {
        const checkedSources: string[] = [];
        for (const source of sources) {
          const checked = pathAllowed(source);
          if (!checked.ok) return fail(checked.reason);
          const info = await stat(checked.path).catch(() => null);
          if (!info) return fail(`Source does not exist: ${checked.path}`);
          checkedSources.push(checked.path);
        }
        const checkedDest = pathAllowed(destination);
        if (!checkedDest.ok) return fail(checkedDest.reason);
        const destInfo = await stat(checkedDest.path).catch(() => null);
        if (!destInfo?.isDirectory()) return fail(`Destination is not a directory: ${checkedDest.path}`);

        const chain: Strategy[] = strategy === "auto" ? autoStrategies(useMode, show) : [strategy];
        let used: Strategy | null = null;
        let conflict: ScreenConflict | null = null;

        for (const attempt of chain) {
          attempts.push(attempt);
          if (attempt === "fs") {
            for (const source of checkedSources) {
              const copied = await safeCopy(source, checkedDest.path, wait_ms);
              if (!copied.ok) {
                await audit("transfer_files", { attempts, strategy: used, ok: false }, false);
                return fail(`Filesystem copy failed for ${source}: ${copied.reason || "unknown error"}`);
              }
            }
            used = "fs";
            break;
          }

          if (attempt === "gui_drag") {
            const selected = await revealPaths(checkedSources, false);
            if (!selected.ok) continue;
            const sourceSelector = selected.newWindow ? `address:${selected.newWindow}` : undefined;
            const opened = await revealPaths([checkedDest.path], true);
            if (!opened.ok) continue;
            const destSelector = opened.newWindow ? `address:${opened.newWindow}` : undefined;
            const gesture = await runDragGesture({
              source: {
                kind: "path", path: checkedSources[0], selector: sourceSelector,
                label: `${basename(checkedSources[0])} (${checkedSources.length} selected)`,
              },
              destination: {
                kind: "path", path: checkedDest.path, selector: destSelector,
                label: basename(checkedDest.path),
              },
              mode: useMode, wait_ms,
            });
            if (!gesture.ok) {
              if (userActive(gesture.error)) return retryLater();
              continue;
            }
            used = "gui_drag";
            conflict = await checkScreenConflict();
            break;
          }

          const written = await writeFileUris(checkedSources, "clipboard", true);
          if (!written.ok) continue;
          const opened = await revealPaths([checkedDest.path], true);
          if (!opened.ok) continue;
          const selector = opened.newWindow ? `address:${opened.newWindow}` : "activewindow";
          const pasted = await pasteFileClipboard(selector, useMode, wait_ms);
          if (!pasted.ok) {
            if (userActive(pasted.error)) return retryLater();
            continue;
          }
          used = "gui_clipboard";
          conflict = pasted.conflict || null;
          break;
        }

        if (!used) {
          await audit("transfer_files", { attempts, strategy: "none", ok: false }, false);
          return fail(`No transfer strategy succeeded. Attempts: ${attempts.join(" → ")}`);
        }
        const rows = await Promise.all(checkedSources.map((source) =>
          verifyTransferItem(source, checkedDest.path, verify as TransferCheck, expect_source as SourceExpectation, wait_ms)
        ));
        const table = markdownTable(
          ["File", "Exists", "Size/Entries", "Source", "Match", "Reason"],
          rows.map((row) => [
            row.file, row.exists ? "yes" : "no", row.size === null ? "?" : String(row.size),
            row.source, row.match ? "PASS" : "FAIL", row.reason || "",
          ])
        );
        const ok = rows.every((row) => row.match);
        await audit("transfer_files", {
          sources: checkedSources, destination: checkedDest.path, attempts, used,
          verify, expect_source, ok, duration_ms: Date.now() - started,
        }, ok && !conflict);
        if (conflict) return conflictResult(conflict);
        return textResult(`${ok ? "TRANSFER VERIFIED" : "TRANSFER CHECK FAILED"} via ${used}.\n\n${table}`);
      } catch (e) {
        await audit("transfer_files", { attempts, ok: false }, false);
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );
}
