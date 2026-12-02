import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { fail } from "../lib.js";
import { type ToolGroup } from "../registry.js";

const ALLOWED: ReadonlySet<string> = new Set([
  "take_screenshot", "screenshot_select", "screenshot_regions", "ocr_screen", "annotate_image",
  "start_recording", "stop_recording", "get_recording_status", "recording_frames",
  "trim_recording", "get_video_info",
]);

export function registerScreenCtlTools(
  server: McpServer,
  captureGroup: ToolGroup,
  screenGroup: ToolGroup,
  recordingGroup: ToolGroup
): void {
  const targetFor = (action: string): { group: ToolGroup; tool: string } | null => {
    if (action === "take_screenshot") return { group: screenGroup, tool: "take_screenshot" };
    if (action === "screenshot_select" || action === "screenshot_regions" || action === "annotate_image") {
      return { group: captureGroup, tool: action };
    }
    if (
      action === "start_recording" || action === "stop_recording" || action === "get_recording_status" ||
      action === "recording_frames" || action === "trim_recording" || action === "get_video_info"
    ) {
      return { group: recordingGroup, tool: action };
    }
    if (action === "ocr_screen") return { group: screenGroup, tool: "ocr_screen" };
    return null;
  };

  server.registerTool(
    "screen_ctl",
    {
      title: "Screen, capture and recording commands (preferred group)",
      description: "WHAT: run one screen, capture or recording action in a single call. WHEN: capture, inspect or record screens. RETURNS: the selected action's result.",
      inputSchema: z.strictObject({
        action: z.string().min(1).max(60),
        params: z.record(z.string(), z.unknown()),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const action = args.action;
      if (!ALLOWED.has(action)) return fail("Unknown screen_ctl action.");
      const target = targetFor(action);
      if (!target) return fail("Unknown screen_ctl action.");
      return target.group.dispatch(target.tool, args.params ?? {});
    }
  );
}
