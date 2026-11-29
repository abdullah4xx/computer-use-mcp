import { writeFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit, OCR_LANGUAGE, OCR_THREAD_LIMIT, pathAllowed } from "../config.js";
import {
  fail, imageResult, markdownTable, parseJson, runRaw, runCommand,
  screenTextResult, UNTRUSTED_SCREEN_NOTE, truncate,
} from "../lib.js";

interface Monitor {
  id: number;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scale?: number;
  refreshRate?: number;
  activeWorkspace?: { name?: string; id?: number };
}

export async function monitors(): Promise<Monitor[]> {
  const r = await runCommand("hyprctl", ["monitors", "-j"]);
  return parseJson<Monitor[]>(r.stdout);
}

/** Logical size of the whole desktop, including monitors to the left/above. */
async function desktopExtent(): Promise<[number, number]> {
  const list = await monitors();
  if (list.length === 0) return [1366, 768];
  const minX = Math.min(...list.map((m) => m.x));
  const minY = Math.min(...list.map((m) => m.y));
  const maxX = Math.max(...list.map((m) => m.x + m.width));
  const maxY = Math.max(...list.map((m) => m.y + m.height));
  return [maxX - minX, maxY - minY];
}

export async function capture(opts: {
  region?: { x: number; y: number; width: number; height: number };
  format: "png" | "jpeg";
  scale: number;
  includeCursor?: boolean;
}): Promise<Buffer> {
  // Include the pointer so agent screenshots show the distinct cursor and its movement.
  const args = opts.includeCursor === false ? ["-t", opts.format] : ["-c", "-t", opts.format];
  if (opts.scale !== 1) args.push("-s", String(opts.scale));
  if (opts.region) {
    args.push("-g", `${opts.region.x},${opts.region.y} ${opts.region.width}x${opts.region.height}`);
  }
  args.push("-");
  const grim = await runRaw("grim", args, { maxBytes: 16_000_000, timeoutMs: 20_000 });
  if (grim.code === 0 && grim.stdout.length > 0) return grim.stdout;

  const fallbackArgs = ["-window", "root", opts.format === "png" ? "png:-" : "jpeg:-"];
  const fallback = await runRaw("import", fallbackArgs, { maxBytes: 16_000_000, timeoutMs: 20_000 });
  if (fallback.code !== 0 || fallback.stdout.length === 0) {
    throw new Error(`grim: ${grim.stderr.trim() || "no output"}; import: ${fallback.stderr.trim() || "no output"}`);
  }
  return fallback.stdout;
}

export function registerScreenTools(server: McpServer): void {
  server.registerTool(
    "take_screenshot",
    {
      title: "Take screenshot",
      description:
        "Capture the whole desktop or a region as an image the agent can see. Native Wayland capture via grim, " +
        "with X11 fallback. The returned note reports logical-to-image scale. " +
        "Example: take_screenshot({region: {x: 0, y: 0, width: 800, height: 600}}).",
      inputSchema: z.strictObject({
        region: z.strictObject({
          x: z.number().int().min(0).describe("Region left coordinate"),
          y: z.number().int().min(0).describe("Region top coordinate"),
          width: z.number().int().min(1).describe("Region width"),
          height: z.number().int().min(1).describe("Region height"),
        }).optional().describe("Optional capture region; omit for full screen"),
        format: z.enum(["png", "jpeg"]).default("png").describe("Image format"),
        scale: z.number().min(0.25).max(2).default(1).describe("Scale factor; lower values reduce image size"),
        save_path: z.string().optional().describe("Optional path in an allowed root to also save the image to disk"),
        include_image: z.boolean().default(true).describe("Return the image inline for the model to see"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ region, format, scale, save_path, include_image }) => {
      try {
        let target: string | undefined;
        if (save_path) {
          const checked = pathAllowed(save_path);
          if (!checked.ok) return fail(checked.reason);
          target = checked.path;
        }
        const buffer = await capture({ region, format, scale });
        if (target) await writeFile(target, buffer);
        const mime = format === "png" ? "image/png" : "image/jpeg";
        const logical: [number, number] = region
          ? [region.width, region.height]
          : await desktopExtent();
        const note = [
          `Screenshot ${region ? `${region.width}x${region.height} at ${region.x},${region.y}` : "full desktop"}`,
          `${buffer.length} bytes, ${format}, scale ${scale}`,
          `≈${Math.round(logical[0] * scale)}x${Math.round(logical[1] * scale)} image px from ` +
            `${logical[0]}x${logical[1]} logical px (all monitors)`,
          `Coordinates are logical Hyprland px; image px = logical px × ${scale}`,
          target ? `Saved: ${target}` : "",
        ].filter(Boolean).join("\n");
        await audit("take_screenshot", { region, format, scale, save_path: target, bytes: buffer.length });
        if (!include_image) return screenTextResult(note);
        return imageResult(buffer.toString("base64"), mime, `${note}\n${UNTRUSTED_SCREEN_NOTE}`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "get_screen_size",
    {
      title: "Get screen size",
      description: "Return monitor geometry, scale and refresh rate in logical pixels.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const list = await monitors();
        const rows = list.map((m) => [
          `${m.name} (#${m.id})`,
          `${m.width}x${m.height}`,
          `${m.x},${m.y}`,
          String(m.scale ?? 1),
          String(Math.round(m.refreshRate ?? 0)),
          m.activeWorkspace?.name || "-",
        ]);
        await audit("get_screen_size", { monitors: list.length });
        return screenTextResult(truncate(markdownTable(["Output", "Size", "Offset", "Scale", "Hz", "Workspace"], rows)));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "list_outputs",
    {
      title: "List displays",
      description: "List connected displays with their geometry and active workspace.",
      inputSchema: z.strictObject({
        response_format: z.enum(["markdown", "json"]).default("markdown").describe("Output format"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ response_format }) => {
      try {
        const list = await monitors();
        await audit("list_outputs", { count: list.length });
        if (response_format === "json") return screenTextResult(JSON.stringify(list, null, 2));
        return screenTextResult(
          truncate(
            markdownTable(
              ["Name", "ID", "Resolution", "Position", "Scale", "Refresh", "Active workspace"],
              list.map((m) => [
                m.name, String(m.id), `${m.width}x${m.height}`, `${m.x},${m.y}`,
                String(m.scale ?? 1), String(Math.round(m.refreshRate ?? 0)), m.activeWorkspace?.name || "-",
              ])
            )
          )
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "ocr_screen",
    {
      title: "Read text on screen",
      description:
        "Run OCR on a screenshot and return the detected text. Available languages depend on installed " +
        "Tesseract data (eng, afr, ara, osd). " +
        "Example: ocr_screen({region: {x: 0, y: 0, width: 1366, height: 768}}).",
      inputSchema: z.strictObject({
        region: z.strictObject({
          x: z.number().int().min(0).describe("Region left coordinate"),
          y: z.number().int().min(0).describe("Region top coordinate"),
          width: z.number().int().min(1).describe("Region width"),
          height: z.number().int().min(1).describe("Region height"),
        }).optional().describe("Optional region to OCR"),
        language: z.string().min(2).default(OCR_LANGUAGE).describe("Tesseract language code"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ region, language }) => {
      try {
        const buffer = await capture({ region, format: "png", scale: 1 });
        const r = await runCommand("tesseract", ["stdin", "stdout", "-l", language], {
          input: buffer,
          timeoutMs: 30_000,
          env: { OMP_THREAD_LIMIT: OCR_THREAD_LIMIT },
        });
        await audit("ocr_screen", { region, language, bytes: buffer.length });
        if (r.code !== 0) return fail(r.stderr.trim() || `tesseract exit ${r.code}`);
        return screenTextResult(truncate(r.stdout.trim() || "(no text detected)"));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );
}
