import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit, OCR_LANGUAGE, pathAllowed, type InputMode } from "../config.js";
import { restoreClipboard, saveClipboard, writeClipboard } from "../clipboard.js";
import { requireControl } from "../cursor.js";
import {
  conflictSummary, isUriList, normaliseUriList, parseTesseractButtons,
  parseUriList, tesseractText, uriList, type ClipboardConflict,
} from "../fileclip.js";
import { dependencyMissing, hasCommand } from "../deps.js";
import {
  fail, parseJson, runCommand, runRaw, screenTextResult,
  sleep, spawnDetachedWithInput, textResult, truncate,
} from "../lib.js";
import { focusSelector } from "./window.js";
import { performKeyPress } from "./input.js";
import { capture } from "./screen.js";
import { waitForNewWindow, windowAddresses } from "../session.js";
import { detectConflictDialog } from "../transfer.js";

/** Compiled native helper; falls back to wl-copy when a rebuild is not present. */
const WLCLIP = fileURLToPath(new URL("../wlclip", import.meta.url));

interface UriRead {
  ok: boolean;
  raw?: string;
  error?: string;
}

async function setUris(raw: string, primary: boolean): Promise<{ ok: boolean; backend: string; error?: string }> {
  if (existsSync(WLCLIP)) {
    const args = [...(primary ? ["--primary"] : []), "text/uri-list"];
    const pid = spawnDetachedWithInput(WLCLIP, args, raw);
    if (pid > 0) return { ok: true, backend: "wlclip" };
  }
  if (!await hasCommand("wl-copy")) return { ok: false, backend: "none", error: dependencyMissing("wl-copy") };
  const args = [...(primary ? ["--primary"] : []), "-t", "text/uri-list"];
  const pid = spawnDetachedWithInput("wl-copy", args, raw);
  return {
    ok: pid > 0,
    backend: pid > 0 ? "wl-copy" : "none",
    error: pid > 0 ? undefined : "Could not start wl-copy",
  };
}

/** Shared clipboard writer used by copy_files_to_clipboard and transfer_files. */
export async function writeFileUris(
  paths: string[], selection: "clipboard" | "primary" = "clipboard", verify = true
): Promise<{
  ok: boolean;
  backend: string;
  paths: string[];
  uris: string[];
  verification: string;
  error?: string;
}> {
  const valid = await validatePaths(paths);
  if (!valid.ok) return { ok: false, backend: "none", paths: [], uris: [], verification: "skipped", error: valid.error };
  const payload = uriList(valid.paths);
  const written = await setUris(payload, selection === "primary");
  if (!written.ok) {
    return { ok: false, backend: written.backend, paths: valid.paths, uris: [], verification: "skipped", error: written.error };
  }
  await sleep(200);
  if (verify) {
    const read = await readUris(selection === "primary");
    if (!read.ok) {
      return {
        ok: false, backend: written.backend, paths: valid.paths, uris: [], verification: "failed",
        error: read.error || "Could not read the clipboard",
      };
    }
    if (normaliseUriList(read.raw || "") !== payload) {
      return {
        ok: false, backend: written.backend, paths: valid.paths, uris: [], verification: "mismatch",
        error: "Clipboard URI list did not match the requested files",
      };
    }
  }
  return {
    ok: true, backend: written.backend, paths: valid.paths,
    uris: parseUriList(payload).uris, verification: verify ? "verified" : "skipped",
  };
}

async function readUris(primary: boolean): Promise<UriRead> {
  if (!await hasCommand("wl-paste")) return { ok: false, error: dependencyMissing("wl-paste") };
  const args = [...(primary ? ["--primary"] : []), "-t", "text/uri-list", "--no-newline"];
  const r = await runRaw("wl-paste", args, { timeoutMs: 5000, maxBytes: 4_000_000 });
  if (r.code !== 0) {
    return { ok: false, error: r.stderr.trim() || `wl-paste exit ${r.code}` };
  }
  return { ok: true, raw: r.stdout.toString("utf8") };
}

interface WindowInfo {
  address: string;
  class?: string;
  title?: string;
  at?: number[];
  size?: number[];
}

async function windows(): Promise<WindowInfo[]> {
  const r = await runCommand("hyprctl", ["clients", "-j"], { timeoutMs: 5000 });
  try {
    return parseJson<WindowInfo[]>(r.stdout);
  } catch {
    return [];
  }
}

/** Inspect the current screen for a conflict dialog without sending any input. */
export async function checkScreenConflict(): Promise<ClipboardConflict | null> {
  const list = await windows();
  let tsv = "";
  if (await hasCommand("tesseract")) {
    try {
      const image = await capture({ format: "png", scale: 1, includeCursor: false });
      const r = await runRaw("tesseract", ["stdin", "stdout", "-l", OCR_LANGUAGE, "tsv"], {
        input: image, timeoutMs: 30_000, maxBytes: 4_000_000,
        env: { OMP_THREAD_LIMIT: "1" },
      });
      if (r.code === 0) tsv = r.stdout.toString("utf8");
    } catch {
      // Window-title detection alone is still useful when OCR is unavailable.
    }
  }
  const text = tesseractText(tsv);
  const detected = detectConflictDialog(list, text);
  if (!detected) return null;
  const dialogWindow = list.find((w) => (w.title || "").toLowerCase().includes(detected.matched.toLowerCase()));
  const region = dialogWindow?.at && dialogWindow.size && dialogWindow.size.length >= 2
    ? {
        x: dialogWindow.at[0] ?? 0,
        y: dialogWindow.at[1] ?? 0,
        width: dialogWindow.size[0] ?? 0,
        height: dialogWindow.size[1] ?? 0,
      }
    : undefined;
  return {
    title: detected.title,
    matched: detected.matched,
    text: truncate(text || detected.title, 1200),
    buttons: parseTesseractButtons(tsv),
    region,
  };
}

async function validatePaths(paths: string[]): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
  const checked: string[] = [];
  for (const path of paths) {
    const allowed = pathAllowed(path);
    if (!allowed.ok) return { ok: false, error: allowed.reason };
    const info = await stat(allowed.path).catch(() => null);
    if (!info) return { ok: false, error: `Path does not exist: ${allowed.path}` };
    checked.push(allowed.path);
  }
  return { ok: true, paths: checked };
}

/** Use the standard FileManager1 D-Bus API to reveal or select items. */
export async function revealPaths(paths: string[], foldersOnly: boolean): Promise<{
  ok: boolean;
  error?: string;
  newWindow?: string | null;
  method: string;
}> {
  if (!await hasCommand("gdbus")) return { ok: false, error: dependencyMissing("gdbus"), method: "none" };
  const before = await windowAddresses();
  const uris = paths.map((p) => pathToFileURL(p).href);
  const array = `[${uris.map((u) => JSON.stringify(u)).join(",")}]`;
  const method = foldersOnly ? "ShowFolders" : "ShowItems";
  const r = await runCommand("gdbus", [
    "call", "--session",
    "--dest", "org.freedesktop.FileManager1",
    "--object-path", "/org/freedesktop/FileManager1",
    "--method", `org.freedesktop.FileManager1.${method}`,
    array, "",
  ], { timeoutMs: 10_000 });
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 400) || `gdbus exit ${r.code}`, method };
  }
  return { ok: true, newWindow: await waitForNewWindow(before, 2500), method };
}

async function pasteName(name: string, window: string): Promise<{
  ok: boolean;
  error?: string;
  clipboard_warning?: string;
}> {
  const saved = await saveClipboard();
  const previousWasUris = isUriList(saved.data?.toString("utf8") || "");
  if (!await writeClipboard(name)) {
    return { ok: false, error: "Could not place the name on the clipboard" };
  }
  try {
    const paste = await performKeyPress({
      keys: ["ctrl", "v"], window, context: "file-manager:name:paste",
    });
    if (!paste.ok) return { ok: false, error: paste.error || "paste failed" };
    const enter = await performKeyPress({
      keys: ["enter"], window, context: "file-manager:name:confirm",
    });
    if (!enter.ok) return { ok: false, error: enter.error || "enter failed" };
  } finally {
    if (!await restoreClipboard(saved)) {
      audit("file_manager_clipboard_restore", { ok: false }, false);
    }
  }
  return {
    ok: true,
    clipboard_warning: previousWasUris
      ? "Previous clipboard contained file URIs; restoring it as text may lose file-paste metadata."
      : undefined,
  };
}

/** Shared Ctrl+V paste used by fm_paste and transfer_files. */
export async function pasteFileClipboard(
  window: string, mode?: InputMode, waitMs = 700
): Promise<{ ok: boolean; error?: string; conflict?: ClipboardConflict }> {
  const pressed = await performKeyPress({
    keys: ["ctrl", "v"], window, context: "file-manager:paste", mode,
  });
  if (!pressed.ok) return { ok: false, error: pressed.error || "Ctrl+V failed" };
  await sleep(waitMs);
  const conflict = await checkScreenConflict() || undefined;
  return { ok: true, conflict };
}

/** Shared result after an action that may open a file-manager conflict dialog. */
async function finishWithConflictCheck(
  ok: boolean, summary: string, auditTool: string, details: Record<string, unknown>,
  knownConflict?: ClipboardConflict | null
): Promise<ReturnType<typeof textResult>> {
  const conflict = knownConflict !== undefined ? knownConflict : await checkScreenConflict();
  if (conflict) {
    await audit(auditTool, { ...details, conflict: true }, false);
    return textResult(conflictSummary(conflict));
  }
  await audit(auditTool, details, ok);
  return ok ? textResult(summary) : fail(summary);
}

export function registerFileClipboardTools(server: McpServer): void {
  server.registerTool(
    "copy_files_to_clipboard",
    {
      title: "Copy file URIs to clipboard",
      description:
        "WHAT: copy one or more files as a text/uri-list selection. WHEN: build a file clipboard for pasting into a file manager or app. " +
        "RETURNS: URIs, backend and verification result. NEXT: call fm_paste or paste_here. " +
        "Example: copy_files_to_clipboard({paths:['~/Downloads/ملف (1).txt']}).",
      inputSchema: z.strictObject({
        paths: z.array(z.string().min(1)).min(1).max(100).describe("Allowed file paths"),
        selection: z.enum(["clipboard", "primary"]).default("clipboard").describe("Which Wayland selection to write"),
        verify: z.boolean().default(true).describe("Read back the URI list after writing"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ paths, selection, verify }) => {
      const started = Date.now();
      try {
        const written = await writeFileUris(paths, selection, verify);
        await audit("copy_files_to_clipboard", {
          paths: written.paths, uris: written.uris, selection, backend: written.backend,
          verify, verification: written.verification, duration_ms: Date.now() - started,
        }, written.ok);
        if (!written.ok) return fail(written.error || "Could not set the clipboard");
        return textResult([
          `Copied ${written.uris.length} file URI(s) to the ${selection} via ${written.backend}.`,
          ...written.uris.map((u) => `  ${u}`),
          `Verification: ${written.verification}.`,
        ].join("\n"));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "fm_navigate",
    {
      title: "Navigate a file manager",
      description:
        "WHAT: open a folder (or reveal a file) in the desktop file manager. WHEN: before selecting or pasting files at a destination. " +
        "RETURNS: method, new window and focused selector. NEXT: fm_select, fm_paste or transfer_files. " +
        "Example: fm_navigate({path:'~/Downloads'}).",
      inputSchema: z.strictObject({
        path: z.string().min(1).describe("Allowed folder or file path"),
        reveal: z.boolean().default(false).describe("Select a file instead of opening only its folder"),
        window: z.string().min(1).default("activewindow").describe("Window to focus afterwards, or activewindow"),
        wait_ms: z.number().int().min(0).max(10_000).default(2500).describe("Maximum wait for a new window"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ path, reveal, window, wait_ms }) => {
      const started = Date.now();
      try {
        const control = await requireControl();
        if (!control.ok) return fail(control.error);
        const valid = await validatePaths([path]);
        if (!valid.ok) return fail(valid.error);
        const target = valid.paths[0]!;
        const info = await stat(target);
        const openPath = info.isDirectory() ? target : dirname(target);
        const useDbus = reveal && !info.isDirectory();
        const result = useDbus
          ? await revealPaths([target], false)
          : await revealPaths([openPath], true);
        let method = result.method;
        let newWindow = result.newWindow ?? null;
        if (!result.ok) {
          if (!await hasCommand("xdg-open")) return fail(dependencyMissing("xdg-open"));
          const before = await windowAddresses();
          const pid = spawnDetachedWithInput("xdg-open", [openPath], "");
          if (pid <= 0) return fail("Could not start xdg-open");
          newWindow = await waitForNewWindow(before, wait_ms);
          method = "xdg-open";
        }
        const selector = newWindow ? `address:${newWindow}` : window;
        let focusWarning: string | null = null;
        if (selector.trim().toLowerCase() !== "activewindow") {
          focusWarning = await focusSelector(selector) || null;
        }
        await audit("fm_navigate", {
          path: target, reveal, method, new_window: newWindow, selector,
          focus_warning: focusWarning, duration_ms: Date.now() - started,
        }, !focusWarning);
        return textResult([
          `Opened ${openPath} via ${method}.`,
          newWindow ? `New window: ${newWindow}.` : "No new window detected.",
          focusWarning ? `Focus warning: ${focusWarning}` : `Focused: ${selector}.`,
        ].join("\n"));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "fm_select",
    {
      title: "Select files in a file manager",
      description:
        "WHAT: select existing files in a file manager window. WHEN: before copy, cut, rename or drag. " +
        "RETURNS: selected paths and whether a window was opened. NEXT: fm_copy_selected or fm_cut_selected. " +
        "Example: fm_select({paths:['~/Downloads/a.txt','~/Downloads/b.txt']}).",
      inputSchema: z.strictObject({
        paths: z.array(z.string().min(1)).min(1).max(100).describe("Allowed file paths to select"),
        window: z.string().min(1).default("activewindow").describe("Window to focus afterwards, or activewindow"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ paths, window }) => {
      const started = Date.now();
      try {
        const control = await requireControl();
        if (!control.ok) return fail(control.error);
        const valid = await validatePaths(paths);
        if (!valid.ok) return fail(valid.error);
        const result = await revealPaths(valid.paths, false);
        if (!result.ok) return fail(result.error || "Could not select files");
        const selector = result.newWindow ? `address:${result.newWindow}` : window;
        const focusWarning = selector.trim().toLowerCase() === "activewindow"
          ? null
          : await focusSelector(selector);
        await audit("fm_select", {
          paths: valid.paths, method: result.method, new_window: result.newWindow || null,
          selector, focus_warning: focusWarning, duration_ms: Date.now() - started,
        }, !focusWarning);
        return textResult([
          `Selected ${valid.paths.length} item(s) via ${result.method}.`,
          ...valid.paths.map((p) => `  ${p}`),
          focusWarning ? `Focus warning: ${focusWarning}` : "",
        ].filter(Boolean).join("\n"));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "fm_copy_selected",
    {
      title: "Copy selected files",
      description:
        "WHAT: press Ctrl+C in a file manager and read its file URIs. WHEN: after fm_select or a manual selection. " +
        "RETURNS: copied paths from the clipboard. NEXT: fm_navigate then fm_paste. " +
        "Example: fm_copy_selected({window:'class:nautilus'}).",
      inputSchema: z.strictObject({
        window: z.string().min(1).default("activewindow").describe("Hyprland file-manager selector"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ window, mode }) => {
      const started = Date.now();
      const pressed = await performKeyPress({
        keys: ["ctrl", "c"], window, context: "file-manager:copy", mode,
      });
      if (!pressed.ok) return fail(pressed.error || "Ctrl+C failed");
      await sleep(350);
      const read = await readUris(false);
      if (!read.ok) return fail(read.error || "Could not read the file clipboard");
      const parsed = parseUriList(read.raw || "");
      await audit("fm_copy_selected", {
        window, paths: parsed.paths, count: parsed.paths.length,
        duration_ms: Date.now() - started,
      }, parsed.paths.length > 0);
      if (parsed.paths.length === 0) return fail("The clipboard does not contain file URIs after Ctrl+C.");
      return textResult(`Copied ${parsed.paths.length} item(s):\n${parsed.paths.map((p) => `  ${p}`).join("\n")}`);
    }
  );

  server.registerTool(
    "fm_cut_selected",
    {
      title: "Cut selected files",
      description:
        "WHAT: press Ctrl+X in a file manager and read its file URIs. WHEN: moving files through the GUI. " +
        "RETURNS: cut paths from the clipboard. NEXT: fm_navigate then fm_paste. " +
        "Example: fm_cut_selected({window:'class:nautilus'}).",
      inputSchema: z.strictObject({
        window: z.string().min(1).default("activewindow").describe("Hyprland file-manager selector"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ window, mode }) => {
      const started = Date.now();
      const pressed = await performKeyPress({
        keys: ["ctrl", "x"], window, context: "file-manager:cut", mode,
      });
      if (!pressed.ok) return fail(pressed.error || "Ctrl+X failed");
      await sleep(350);
      const read = await readUris(false);
      if (!read.ok) return fail(read.error || "Could not read the file clipboard");
      const parsed = parseUriList(read.raw || "");
      await audit("fm_cut_selected", {
        window, paths: parsed.paths, count: parsed.paths.length,
        duration_ms: Date.now() - started,
      }, parsed.paths.length > 0);
      if (parsed.paths.length === 0) return fail("The clipboard does not contain file URIs after Ctrl+X.");
      return textResult(`Cut ${parsed.paths.length} item(s):\n${parsed.paths.map((p) => `  ${p}`).join("\n")}`);
    }
  );

  server.registerTool(
    "fm_paste",
    {
      title: "Paste files in a file manager",
      description:
        "WHAT: press Ctrl+V in a file manager. WHEN: after copy_files_to_clipboard, fm_copy_selected or fm_cut_selected. " +
        "RETURNS: paste result or NEEDS_DECISION when a conflict dialog appears. NEXT: verify_transfer. " +
        "Example: fm_paste({window:'class:nautilus'}).",
      inputSchema: z.strictObject({
        window: z.string().min(1).default("activewindow").describe("Hyprland file-manager selector"),
        wait_ms: z.number().int().min(0).max(5000).default(700).describe("Wait for the copy to start"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ window, wait_ms, mode }) => {
      const started = Date.now();
      const pasted = await pasteFileClipboard(window, mode, wait_ms);
      if (!pasted.ok) return fail(pasted.error || "Ctrl+V failed");
      return await finishWithConflictCheck(
        true, "Pasted the clipboard into the focused file manager.", "fm_paste",
        { window, wait_ms, duration_ms: Date.now() - started }, pasted.conflict
      );
    }
  );

  server.registerTool(
    "fm_new_folder",
    {
      title: "Create a folder in a file manager",
      description:
        "WHAT: press Ctrl+Shift+N in a file manager and enter a folder name. WHEN: preparing a destination before a GUI paste. " +
        "RETURNS: created path or NEEDS_DECISION on conflict. NEXT: fm_paste. " +
        "Example: fm_new_folder({name:'Lockdown',window:'class:nautilus'}).",
      inputSchema: z.strictObject({
        name: z.string().min(1).max(200).describe("New folder name, not a path"),
        window: z.string().min(1).default("activewindow").describe("Hyprland file-manager selector"),
        parent: z.string().min(1).optional().describe("Optional allowed parent to verify the created folder"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ name, window, parent, mode }) => {
      const started = Date.now();
      if (/[/\\]/.test(name)) return fail("name must be a single folder name, not a path.");
      const shortcut = await performKeyPress({
        keys: ["ctrl", "shift", "n"], window, context: "file-manager:new-folder", mode,
      });
      if (!shortcut.ok) return fail(shortcut.error || "Ctrl+Shift+N failed");
      await sleep(250);
      const typed = await pasteName(name, window);
      if (!typed.ok) return fail(typed.error || "Could not enter the folder name");
      await sleep(500);
      let expected: string | null = null;
      if (parent) {
        const checked = pathAllowed(parent);
        if (!checked.ok) return fail(checked.reason);
        expected = join(checked.path, name);
      }
      const exists = expected ? !!(await stat(expected).catch(() => null)) : null;
      const summary = `Requested folder creation: ${name}.` +
        (expected ? ` Verification: ${exists ? "found" : "not found yet"} at ${expected}.` : "") +
        (typed.clipboard_warning ? ` ${typed.clipboard_warning}` : "");
      return await finishWithConflictCheck(
        exists === null || exists, summary, "fm_new_folder",
        { name, window, parent: expected, exists, duration_ms: Date.now() - started }
      );
    }
  );

  server.registerTool(
    "fm_rename",
    {
      title: "Rename a file in a file manager",
      description:
        "WHAT: select one file, press F2 and enter a new name. WHEN: renaming through the GUI instead of filesystem tools. " +
        "RETURNS: expected new path or NEEDS_DECISION. NEXT: get_file_info or verify_transfer. " +
        "Example: fm_rename({path:'~/Downloads/a.txt',name:'b.txt'}).",
      inputSchema: z.strictObject({
        path: z.string().min(1).describe("Allowed file path to rename"),
        name: z.string().min(1).max(200).describe("New name, not a path"),
        window: z.string().min(1).default("activewindow").describe("Hyprland file-manager selector"),
        mode: z.enum(["human", "agent"]).optional().describe("Override the global input mode for this call"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ path, name, window, mode }) => {
      const started = Date.now();
      if (/[/\\]/.test(name)) return fail("name must be a single file name, not a path.");
      const valid = await validatePaths([path]);
      if (!valid.ok) return fail(valid.error);
      const source = valid.paths[0]!;
      const selected = await revealPaths([source], false);
      if (!selected.ok) return fail(selected.error || "Could not select the file");
      const selector = selected.newWindow ? `address:${selected.newWindow}` : window;
      const f2 = await performKeyPress({ keys: ["f2"], window: selector, context: "file-manager:rename", mode });
      if (!f2.ok) return fail(f2.error || "F2 failed");
      await sleep(250);
      const typed = await pasteName(name, selector);
      if (!typed.ok) return fail(typed.error || "Could not enter the new name");
      await sleep(500);
      const expected = join(dirname(source), name);
      const exists = !!(await stat(expected).catch(() => null));
      const summary = `Renamed ${basename(source)} to ${name}. Verification: ${exists ? "found" : "not found yet"} at ${expected}.`;
      return await finishWithConflictCheck(
        exists, summary, "fm_rename",
        { source, expected, window: selector, exists, duration_ms: Date.now() - started }
      );
    }
  );

  server.registerTool(
    "get_file_clipboard",
    {
      title: "Read file clipboard",
      description:
        "WHAT: read text/uri-list from the Wayland clipboard. WHEN: before pasting or debugging a failed file transfer. " +
        "RETURNS: paths parsed from UTF-8 percent-encoded file URIs. NEXT: copy_files_to_clipboard or fm_paste. " +
        "Example: get_file_clipboard({}).",
      inputSchema: z.strictObject({
        selection: z.enum(["clipboard", "primary"]).default("clipboard").describe("Which Wayland selection to read"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ selection }) => {
      const read = await readUris(selection === "primary");
      if (!read.ok) return fail(read.error || "Could not read the file clipboard");
      const parsed = parseUriList(read.raw || "");
      await audit("get_file_clipboard", {
        selection, uris: parsed.uris, paths: parsed.paths,
      }, parsed.uris.length > 0);
      return screenTextResult([
        `${parsed.uris.length} file URI(s):`,
        ...parsed.uris.map((u) => `  ${u}`),
        ...parsed.paths.map((p) => `  path: ${p}`),
      ].join("\n"));
    }
  );
}
