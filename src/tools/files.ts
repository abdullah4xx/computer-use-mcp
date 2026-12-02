import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit, pathAllowed } from "../config.js";
import { requireControl } from "../cursor.js";
import { createToolGroup } from "../registry.js";
import { dependencyMissing, hasCommand } from "../deps.js";
import { fail, markdownTable, runCommand, spawnDetached, textResult, truncate } from "../lib.js";
import { trackApp, waitForNewWindow, windowAddresses } from "../session.js";
import { safeMove, verifyTransferItem, type SourceExpectation, type TransferCheck } from "../transfer.js";

async function sizeOf(path: string): Promise<string> {
  try {
    const s = await stat(path);
    return s.isDirectory() ? "<dir>" : String(s.size);
  } catch {
    return "?";
  }
}

export function registerFileTools(server: McpServer): void {
  const group = createToolGroup(server);
  group.register(
    "list_directory",
    {
      title: "List directory",
      description:
        "List files in any directory; no server-side root restrictions.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        limit: z.number().int().min(1).max(500).default(100),
        offset: z.number().int().min(0).default(0),
        response_format: z.enum(["markdown", "json"]).default("markdown").describe("Output format"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, limit, offset, response_format }) => {
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      try {
        const s = await stat(checked.path);
        if (!s.isDirectory()) return fail(`Not a directory: ${checked.path}`);
        const entries = await readdir(checked.path);
        const page = entries.slice(offset, offset + limit);
        const data = await Promise.all(page.map(async (name) => ({
          name,
          type: (await stat(join(checked.path, name)).catch(() => null))?.isDirectory() ? "dir" : "file",
          size: await sizeOf(join(checked.path, name)),
        })));
        const hasMore = entries.length > offset + page.length;
        await audit("list_directory", { path: checked.path, offset, limit });
        const meta = `${entries.length} entries, showing ${page.length}.${hasMore ? ` More: offset=${offset + page.length}.` : ""}`;
        if (response_format === "json") {
          return textResult(JSON.stringify({ path: checked.path, total: entries.length, entries: data, has_more: hasMore }, null, 2));
        }
        return textResult(truncate(`${meta}\n\n${markdownTable(["Name", "Type", "Bytes"], data.map((d) => [d.name, d.type, d.size]))}`));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "read_file",
    {
      title: "Read a text file",
      description: "Read a UTF-8 text file from any path with byte offset and size limits.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        max_bytes: z.number().int().min(1).max(2_000_000).default(100_000).describe("Maximum bytes to read"),
        offset_bytes: z.number().int().min(0).default(0).describe("Byte offset to start reading from"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, max_bytes, offset_bytes }) => {
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      try {
        const buffer = await readFile(checked.path);
        const slice = buffer.subarray(offset_bytes, offset_bytes + max_bytes);
        await audit("read_file", { path: checked.path, bytes: slice.length, offset_bytes });
        return textResult(truncate(slice.toString("utf8"), 30_000));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "write_file",
    {
      title: "Write a text file",
      description: "Create or overwrite a text file at any path. Parent directories are created.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        content: z.string().max(2_000_000).describe("Text content to write"),
        append: z.boolean().default(false).describe("Append instead of overwrite"),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, content, append, confirm_token: _confirmToken }) => {
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      try {
        await mkdir(dirname(checked.path), { recursive: true });
        if (append) await writeFile(checked.path, content, { flag: "a", encoding: "utf8" });
        else await writeFile(checked.path, content, { encoding: "utf8" });
        await audit("write_file", { path: checked.path, bytes: content.length, append });
        return textResult(`Wrote ${content.length} character(s) to ${checked.path}.`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "copy_file",
    {
      title: "Copy a file",
      description: "Copy a file between any paths.",
      inputSchema: z.strictObject({
        source: z.string().min(1).describe("Source path (any location)"),
        destination: z.string().min(1).describe("Destination path (any location)"),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ source, destination, confirm_token: _confirmToken }) => {
      const src = pathAllowed(source);
      const dst = pathAllowed(destination);
      if (!src.ok) return fail(src.reason);
      if (!dst.ok) return fail(dst.reason);
      try {
        await mkdir(dirname(dst.path), { recursive: true });
        await copyFile(src.path, dst.path);
        await audit("copy_file", { source: src.path, destination: dst.path });
        return textResult(`Copied ${src.path} to ${dst.path}.`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "delete_file",
    {
      title: "Delete a file or directory",
      description: "Permanently delete any path. Destructive.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        recursive: z.boolean().default(false).describe("Allow deleting a non-empty directory"),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, recursive, confirm_token: _confirmToken }) => {
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      try {
        await rm(checked.path, { recursive, force: false });
        await audit("delete_file", { path: checked.path, recursive });
        return textResult(`Deleted ${checked.path}.`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "get_file_info",
    {
      title: "Get file information",
      description: "Return type, size and timestamps for any path.",
      inputSchema: z.strictObject({ path: z.string().min(1) }),
      annotations: { readOnlyHint: true },
    },
    async ({ path }) => {
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      try {
        const s = await stat(checked.path);
        await audit("get_file_info", { path: checked.path });
        return textResult(JSON.stringify({
          path: checked.path,
          type: s.isDirectory() ? "directory" : s.isFile() ? "file" : "other",
          size: s.size,
          created: s.birthtime.toISOString(),
          modified: s.mtime.toISOString(),
          mode: s.mode.toString(8),
        }, null, 2));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "open_path",
    {
      title: "Open a file or folder",
      description:
        "Open a path with xdg-open or a chosen app. reveal:true asks the file manager to select the file.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        app: z.string().min(1).max(200).optional(),
        reveal: z.boolean().default(false).describe("Open the parent folder and select the"),
        wait: z.boolean().default(true).describe("Wait briefly for a new window"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ path, app, reveal, wait }) => {
      const started = Date.now();
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      try {
        const s = await stat(checked.path);
        const isDirectory = s.isDirectory();
        const before = wait ? await windowAddresses() : new Set<string>();
        let pid = -1;
        let method = "xdg-open";
        if (reveal && await hasCommand("gdbus")) {
          const uri = pathToFileURL(checked.path).href;
          const r = await runCommand("gdbus", [
            "call", "--session",
            "--dest", "org.freedesktop.FileManager1",
            "--object-path", "/org/freedesktop/FileManager1",
            "--method", "org.freedesktop.FileManager1.ShowItems",
            `[${JSON.stringify(uri)}]`, "",
          ], { timeoutMs: 8000 });
          if (r.code === 0) method = "file-manager-reveal";
          else {
            pid = spawnDetached("xdg-open", [isDirectory ? checked.path : dirname(checked.path)]);
            trackApp(pid, "xdg-open");
            method = "xdg-open-parent";
          }
        } else {
          const exe = app || "xdg-open";
          pid = spawnDetached(exe, [checked.path]);
          trackApp(pid, exe);
          method = app ? `app:${app}` : "xdg-open";
        }
        const newWindow = wait ? await waitForNewWindow(before, 5000) : null;
        await audit("open_path", {
          path: checked.path, app: app || null, reveal, wait, method, pid, new_window: newWindow,
          duration_ms: Date.now() - started,
        });
        return textResult(
          `Opened ${checked.path} via ${method}${pid > 0 ? ` (PID ${pid})` : ""}.` +
          (wait ? ` New window: ${newWindow || "none detected"}.` : "")
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "move_file",
    {
      title: "Move a file or directory",
      description:
        "Copy first, verify the size, then remove the source. Any source and destination paths are accepted.",
      inputSchema: z.strictObject({
        source: z.string().min(1).describe("Source path (any location)"),
        destination: z.string().min(1).describe("Destination path (any location)"),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ source, destination, confirm_token: _confirmToken }) => {
      const started = Date.now();
      const src = pathAllowed(source);
      const dst = pathAllowed(destination);
      if (!src.ok) return fail(src.reason);
      if (!dst.ok) return fail(dst.reason);
      if (src.path === dst.path) return fail("Source and destination are the same path.");
      const moved = await safeMove(src.path, dst.path, 5000);
      await audit("move_file", {
        source: src.path, destination: dst.path, verified: moved.ok,
        duration_ms: Date.now() - started,
      }, moved.ok);
      if (!moved.ok) return fail(`Move verification failed; source kept. ${moved.reason || ""}`.trim());
      return textResult(`Moved ${src.path} to ${dst.path} after size verification.`);
    }
  );

  group.register(
    "make_directory",
    {
      title: "Create a directory",
      description: "Create a directory (and missing parents) at any path.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: false },
    },
    async ({ path, confirm_token: _confirmToken }) => {
      const started = Date.now();
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      try {
        await mkdir(checked.path, { recursive: true });
        await audit("make_directory", { path: checked.path, duration_ms: Date.now() - started });
        return textResult(`Directory ready: ${checked.path}`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "trash_file",
    {
      title: "Move a file to the trash",
      description: "Use gio trash so the item can be restored from any location.",
      inputSchema: z.strictObject({
        path: z.string().min(1),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, confirm_token: _confirmToken }) => {
      const started = Date.now();
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      if (!await hasCommand("gio")) return fail(dependencyMissing("gio"));
      try {
        const r = await runCommand("gio", ["trash", checked.path], { timeoutMs: 10_000 });
        await audit("trash_file", { path: checked.path, code: r.code, duration_ms: Date.now() - started }, r.code === 0);
        if (r.code !== 0) return fail(`gio trash failed: ${r.stderr.trim() || r.stdout.trim() || r.code}`);
        return textResult(`Moved ${checked.path} to the trash (restorable).`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "verify_transfer",
    {
      title: "Verify copied or moved files",
      description:
        "Wait for destination size to settle, then compare existence, size or sha256.",
      inputSchema: z.strictObject({
        sources: z.array(z.string().min(1)).min(1).max(100).describe("Original source paths"),
        dest_dir: z.string().min(1).describe("Destination directory (any location)"),
        check: z.enum(["exists", "size", "sha256"]).default("size").describe("Verification level"),
        expect_source: z.enum(["kept", "removed", "any"]).default("any").describe("Expected source state"),
        timeout_ms: z.number().int().min(100).max(60_000).default(15_000),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sources, dest_dir, check, expect_source, timeout_ms }) => {
      const started = Date.now();
      const dest = pathAllowed(dest_dir);
      if (!dest.ok) return fail(dest.reason);
      const checkedSources: string[] = [];
      for (const source of sources) {
        const item = pathAllowed(source);
        if (!item.ok) return fail(item.reason);
        checkedSources.push(item.path);
      }
      const destStat = await stat(dest.path).catch(() => null);
      if (!destStat?.isDirectory()) return fail(`Not a directory: ${dest.path}`);
      const rows = await Promise.all(checkedSources.map((source) =>
        verifyTransferItem(
          source, dest.path, check as TransferCheck, expect_source as SourceExpectation, timeout_ms
        )
      ));
      await audit("verify_transfer", {
        sources: checkedSources, dest_dir: dest.path, check, expect_source, timeout_ms,
        duration_ms: Date.now() - started,
      }, rows.every((row) => row.match));
      const table = markdownTable(
        ["File", "Exists", "Size/Entries", "Source", "Match", "Reason"],
        rows.map((row) => [
          row.file, row.exists ? "yes" : "no", row.size === null ? "?" : String(row.size),
          row.source, row.match ? "PASS" : "FAIL", row.reason || "",
        ])
      );
      return textResult(`${rows.every((row) => row.match) ? "TRANSFER VERIFIED" : "TRANSFER CHECK FAILED"}\n\n${table}`);
    }
  );

  server.registerTool(
    "file_ops",
    {
      title: "File commands (preferred group)",
      description:
        "WHAT: one action-based call for list/read/write/copy/delete/info/open/move/mkdir/trash/verify. " +
        "WHEN: prefer this over the individual file tools; one stable schema is faster for the agent. " +
        "RETURNS: the same result as the selected command.",
      inputSchema: z.strictObject({
        action: z.enum(["list", "read", "write", "copy", "delete", "info", "open", "move", "mkdir", "trash", "verify"]),
        path: z.string().min(1).optional(),
        source: z.string().min(1).optional(),
        destination: z.string().min(1).optional(),
        content: z.string().max(2_000_000).optional(),
        append: z.boolean().optional(),
        recursive: z.boolean().optional(),
        app: z.string().min(1).max(200).optional(),
        reveal: z.boolean().optional(),
        wait: z.boolean().optional(),
        max_bytes: z.number().int().min(1).max(2_000_000).optional(),
        offset_bytes: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
        response_format: z.enum(["markdown", "json"]).optional(),
        sources: z.array(z.string().min(1)).min(1).max(100).optional(),
        dest_dir: z.string().min(1).optional(),
        check: z.enum(["exists", "size", "sha256"]).optional(),
        expect_source: z.enum(["kept", "removed", "any"]).optional(),
        timeout_ms: z.number().int().min(100).max(60_000).optional(),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const map: Record<string, { tool: string; keys: string[] }> = {
        list: { tool: "list_directory", keys: ["path", "limit", "offset", "response_format"] },
        read: { tool: "read_file", keys: ["path", "max_bytes", "offset_bytes"] },
        write: { tool: "write_file", keys: ["path", "content", "append"] },
        copy: { tool: "copy_file", keys: ["source", "destination"] },
        delete: { tool: "delete_file", keys: ["path", "recursive"] },
        info: { tool: "get_file_info", keys: ["path"] },
        open: { tool: "open_path", keys: ["path", "app", "reveal", "wait"] },
        move: { tool: "move_file", keys: ["source", "destination"] },
        mkdir: { tool: "make_directory", keys: ["path"] },
        trash: { tool: "trash_file", keys: ["path"] },
        verify: { tool: "verify_transfer", keys: ["sources", "dest_dir", "check", "expect_source", "timeout_ms"] },
      };
      const entry = map[args.action]!;
      const payload: Record<string, unknown> = {};
      for (const key of entry.keys) {
        const value = (args as Record<string, unknown>)[key];
        if (value !== undefined) payload[key] = value;
      }
      return group.dispatch(entry.tool, payload);
    }
  );
}
