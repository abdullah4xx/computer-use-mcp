import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit } from "../config.js";
import { fail, runCommand, runRaw, sleep, spawnDetachedWithInput, textResult, truncate } from "../lib.js";

export function registerClipboardTools(server: McpServer): void {
  server.registerTool(
    "get_clipboard",
    {
      title: "Read clipboard",
      description: "Read the current Wayland clipboard text (or the primary selection with selection='primary').",
      inputSchema: z.strictObject({
        selection: z.enum(["clipboard", "primary"]).default("clipboard").describe("Which selection to read"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ selection }) => {
      const args = ["--no-newline"];
      if (selection === "primary") args.push("--primary");
      const r = await runRaw("wl-paste", args, { timeoutMs: 5000, maxBytes: 2_000_000 });
      await audit("get_clipboard", { selection, bytes: r.stdout.length }, r.code === 0);
      if (r.code !== 0) return fail(r.stderr.trim() || `wl-paste exit ${r.code}`);
      const buffer = r.stdout;
      const text = buffer.toString("utf8");
      if (buffer.includes(0) || text.includes("\uFFFD")) {
        return textResult(`(clipboard contains ${buffer.length} bytes of non-text data)`);
      }
      return textResult(truncate(text) || "(clipboard is empty)");
    }
  );

  server.registerTool(
    "set_clipboard",
    {
      title: "Write clipboard",
      description: "Set the Wayland clipboard text. Example: set_clipboard({text: 'hello'}).",
      inputSchema: z.strictObject({
        text: z.string().max(200_000).describe("Text to place on the clipboard"),
        selection: z.enum(["clipboard", "primary"]).default("clipboard").describe("Which selection to write"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ text, selection }) => {
      const args = selection === "primary" ? ["--primary"] : [];
      const pid = spawnDetachedWithInput("wl-copy", args, text);
      // wl-copy forks into the background; give it a moment to take ownership.
      if (pid > 0) await sleep(150);
      await audit("set_clipboard", { selection, bytes: text.length }, pid > 0);
      if (pid < 0) return fail("Could not start wl-copy");
      return textResult(`Clipboard set to ${text.length} character(s).`);
    }
  );

  server.registerTool(
    "clear_clipboard",
    {
      title: "Clear clipboard",
      description: "Clear the Wayland clipboard.",
      inputSchema: z.strictObject({}),
      annotations: { destructiveHint: true },
    },
    async () => {
      const r = await runCommand("wl-copy", ["--clear"], { timeoutMs: 5000 });
      await audit("clear_clipboard", {}, r.code === 0);
      if (r.code !== 0) return fail(r.stderr.trim() || `wl-copy exit ${r.code}`);
      return textResult("Clipboard cleared.");
    }
  );
}
