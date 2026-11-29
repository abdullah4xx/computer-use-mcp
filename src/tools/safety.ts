import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  ALLOW_WINDOW_MAXIMIZE, ALLOWED_ROOTS, AUDIT_ENABLED, AUDIT_FILE, EDITAGENT_DIR,
  CONFIG_DIR, DISABLE_FILE, DRIFT_CHECK, DRIFT_STRIKES, DRIFT_TOLERANCE_PX,
  HELPER_CHUNK_MS, HUMAN_IDLE, HUMAN_MAX_TOTAL_MS, HUMAN_PASTE_THRESHOLD, HUMAN_PATH_MODEL,
  HUMAN_PERSONA_NAME, HUMAN_SEED, HUMAN_TYPOS, POINTER_MODE, REQUIRE_CONFIRM, SCREEN_EXTENT_CACHE_MS,
  SHELL_ALLOWLIST, USER_IDLE_MS, AGENT_APP_IDLE_MS, PERMISSION_NOTIFY_ENABLED,
  WINDOW_MAX_WIDTH_RATIO, audit, getMode, humanDataStatus, isDisabled,
} from "../config.js";
import { FULL_GUIDE } from "../guide.js";
import { fail, runCommand, textResult, truncate } from "../lib.js";

const COMMANDS = ["hyprctl", "grim", "import", "slurp", "wl-copy", "wl-paste", "pactl", "playerctl", "tesseract", "gdbus", "gsettings", "python3", "xdotool", "ydotool", "wtype"];

async function capabilities(): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  await Promise.all(COMMANDS.map(async (cmd) => {
    const r = await runCommand("sh", ["-c", `command -v ${cmd} >/dev/null 2>&1`]);
    out[cmd] = r.code === 0;
  }));
  return out;
}

export function registerSafetyTools(server: McpServer): void {
  server.registerTool(
    "get_status",
    {
      title: "Get computer-use status",
      description: "Report whether the server is enabled, its safety settings, allowed file roots and tool capabilities.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const caps = await capabilities();
      const status = {
        server: "computer-use-mcp-server",
        version: "1.0.0",
        disabled: isDisabled(),
        mode: getMode(),
        config_dir: CONFIG_DIR,
        audit_enabled: AUDIT_ENABLED,
        audit_file: AUDIT_FILE,
        editagent_dir: EDITAGENT_DIR,
        user_idle_ms: USER_IDLE_MS,
        agent_app_idle_ms: AGENT_APP_IDLE_MS,
        permission_notification: PERMISSION_NOTIFY_ENABLED,
        require_confirm: REQUIRE_CONFIRM,
        confirmation_owner: "client_permissions",
        seed: HUMAN_SEED,
        persona: HUMAN_PERSONA_NAME,
        path_model: HUMAN_PATH_MODEL,
        pointer_mode: POINTER_MODE,
        human_data: humanDataStatus(),
        flags: {
          drift_check: DRIFT_CHECK,
          drift_tolerance_px: DRIFT_TOLERANCE_PX,
          drift_strikes: DRIFT_STRIKES,
          helper_chunk_ms: HELPER_CHUNK_MS,
          paste_threshold: HUMAN_PASTE_THRESHOLD,
          human_typos: HUMAN_TYPOS,
          human_idle: HUMAN_IDLE,
          human_max_total_ms: HUMAN_MAX_TOTAL_MS,
          screen_extent_cache_ms: SCREEN_EXTENT_CACHE_MS,
          allow_maximize: ALLOW_WINDOW_MAXIMIZE,
          window_max_width_ratio: WINDOW_MAX_WIDTH_RATIO,
        },
        shell_allowlist: SHELL_ALLOWLIST ?? null,
        allowed_roots: ALLOWED_ROOTS,
        distinct_agent_cursor: caps.gsettings,
        capabilities: caps,
      };
      await audit("get_status", {});
      return textResult(JSON.stringify(status, null, 2));
    }
  );

  server.registerTool(
    "get_guide",
    {
      title: "Get computer-use guide",
      description: "Fallback only: return the full behavior and settings guide. Short instructions arrive at initialize.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      await audit("get_guide", {});
      return textResult(FULL_GUIDE);
    }
  );

  server.registerTool(
    "set_enabled",
    {
      title: "Disable computer control",
      description:
        "Global kill switch. Disable blocks every tool except status, audit and this one. " +
        "Only enabled:false is accepted; re-enable by deleting the disabled file manually.",
      inputSchema: z.strictObject({ enabled: z.boolean().describe("false to block all control tools immediately") }),
      annotations: { destructiveHint: true },
    },
    async ({ enabled }) => {
      try {
        if (enabled) {
          return fail(`Re-enable manually: delete ${DISABLE_FILE}`);
        }
        await writeFile(DISABLE_FILE, `disabled at ${new Date().toISOString()}\n`, "utf8");
        await audit("set_enabled", { enabled });
        return textResult(`Computer control disabled. Re-enable manually: delete ${DISABLE_FILE}`);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.registerTool(
    "get_audit_log",
    {
      title: "Read audit log",
      description: "Read the most recent audit entries. Returns both JSON text and entry count.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(500).default(50).describe("Number of recent entries"),
        tool: z.string().optional().describe("Optional exact tool name filter"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, tool }) => {
      try {
        if (!existsSync(AUDIT_FILE)) return textResult("Audit log is empty.");
        const lines = (await readFile(AUDIT_FILE, "utf8")).split("\n").filter(Boolean);
        const filtered = tool ? lines.filter((l) => l.includes(`"tool":"${tool}"`)) : lines;
        const page = filtered.slice(-limit);
        await audit("get_audit_log", { limit, tool });
        return textResult(truncate(`${page.length} of ${filtered.length} entries:\n${page.join("\n")}`));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );
}
