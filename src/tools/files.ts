import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ALLOWED_ROOTS, audit, checkConfirm, pathAllowed } from "../config.js";
import { fail, markdownTable, textResult, truncate } from "../lib.js";

async function sizeOf(path: string): Promise<string> {
  try {
    const s = await stat(path);
    return s.isDirectory() ? "<dir>" : String(s.size);
  } catch {
    return "?";
  }
}

export function registerFileTools(server: McpServer): void {
  server.registerTool(
    "list_directory",
    {
      title: "List directory",
      description:
        "List files in an allowed root. Roots: Desktop, Documents, Downloads, Pictures, Videos, Music, /tmp, " +
        "and the server config directory. Example: list_directory({path: '~/Downloads'}).",
      inputSchema: z.strictObject({
        path: z.string().min(1).describe("Directory path inside an allowed root"),
        limit: z.number().int().min(1).max(500).default(100).describe("Maximum entries"),
        offset: z.number().int().min(0).default(0).describe("Entries to skip"),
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

  server.registerTool(
    "read_file",
    {
      title: "Read a text file",
      description: "Read a UTF-8 text file from an allowed root with byte offset and size limits.",
      inputSchema: z.strictObject({
        path: z.string().min(1).describe("File path inside an allowed root"),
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

  server.registerTool(
    "write_file",
    {
      title: "Write a text file",
      description: "Create or overwrite a text file inside an allowed root. Parent directories are created.",
      inputSchema: z.strictObject({
        path: z.string().min(1).describe("Destination path inside an allowed root"),
        content: z.string().max(2_000_000).describe("Text content to write"),
        append: z.boolean().default(false).describe("Append instead of overwrite"),
        confirm_token: z.string().optional().describe("Required only when COMPUTER_USE_REQUIRE_CONFIRM=1"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, content, append, confirm_token }) => {
      const confirmation = checkConfirm(confirm_token);
      if (confirmation) return fail(confirmation);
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

  server.registerTool(
    "copy_file",
    {
      title: "Copy a file",
      description: "Copy a file between allowed roots.",
      inputSchema: z.strictObject({
        source: z.string().min(1).describe("Source path inside an allowed root"),
        destination: z.string().min(1).describe("Destination path inside an allowed root"),
        confirm_token: z.string().optional().describe("Required only when COMPUTER_USE_REQUIRE_CONFIRM=1"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ source, destination, confirm_token }) => {
      const confirmation = checkConfirm(confirm_token);
      if (confirmation) return fail(confirmation);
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

  server.registerTool(
    "delete_file",
    {
      title: "Delete a file or directory",
      description: "Permanently delete a path inside an allowed root. Destructive.",
      inputSchema: z.strictObject({
        path: z.string().min(1).describe("Path inside an allowed root"),
        recursive: z.boolean().default(false).describe("Allow deleting a non-empty directory"),
        confirm_token: z.string().optional().describe("Required only when COMPUTER_USE_REQUIRE_CONFIRM=1"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, recursive, confirm_token }) => {
      const confirmation = checkConfirm(confirm_token);
      if (confirmation) return fail(confirmation);
      const checked = pathAllowed(path);
      if (!checked.ok) return fail(checked.reason);
      if (ALLOWED_ROOTS.some((root) => checked.path === root)) {
        return fail(`Refusing to delete an allowed root itself: ${checked.path}`);
      }
      try {
        await rm(checked.path, { recursive, force: false });
        await audit("delete_file", { path: checked.path, recursive });
        return textResult(`Deleted ${checked.path}.`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "get_file_info",
    {
      title: "Get file information",
      description: "Return type, size and timestamps for a path inside an allowed root.",
      inputSchema: z.strictObject({ path: z.string().min(1).describe("Path inside an allowed root") }),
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
}
