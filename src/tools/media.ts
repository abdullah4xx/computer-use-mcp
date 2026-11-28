import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit } from "../config.js";
import { fail, markdownTable, runCommand, textResult, truncate } from "../lib.js";

function parsePercent(raw: string): number | null {
  const match = raw.match(/(\d+)%/);
  return match ? Number(match[1]) : null;
}

export function registerMediaTools(server: McpServer): void {
  server.registerTool(
    "get_volume",
    {
      title: "Get audio volume",
      description: "Read the default sink volume and mute state via PulseAudio/PipeWire.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const vol = await runCommand("pactl", ["get-sink-volume", "@DEFAULT_SINK@"]);
      const mute = await runCommand("pactl", ["get-sink-mute", "@DEFAULT_SINK@"]);
      await audit("get_volume", {});
      if (vol.code !== 0) return fail(vol.stderr.trim() || "could not read volume");
      const percent = parsePercent(vol.stdout) ?? "?";
      const muted = (mute.stdout.match(/Mute:\s*(\S+)/) || [])[1] || "unknown";
      return textResult(`Volume: ${percent}% | Mute: ${muted}`);
    }
  );

  server.registerTool(
    "set_volume",
    {
      title: "Set audio volume",
      description:
        "Set or adjust the default sink volume. Use percent for absolute, delta_percent for relative. " +
        "Example: set_volume({percent: 40}) or set_volume({delta_percent: -10}).",
      inputSchema: z.strictObject({
        percent: z.number().int().min(0).max(150).optional().describe("Absolute volume percentage"),
        delta_percent: z.number().int().min(-100).max(100).optional().describe("Relative change"),
        mute: z.boolean().optional().describe("Set mute state"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ percent, delta_percent, mute }) => {
      const errors: string[] = [];
      if (percent !== undefined) {
        const r = await runCommand("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${percent}%`]);
        if (r.code !== 0) errors.push(r.stderr.trim() || "set volume failed");
      }
      if (delta_percent !== undefined) {
        const sign = delta_percent >= 0 ? "+" : "";
        const r = await runCommand("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${sign}${delta_percent}%`]);
        if (r.code !== 0) errors.push(r.stderr.trim() || "adjust volume failed");
      }
      if (mute !== undefined) {
        const r = await runCommand("pactl", ["set-sink-mute", "@DEFAULT_SINK@", mute ? "1" : "0"]);
        if (r.code !== 0) errors.push(r.stderr.trim() || "set mute failed");
      }
      await audit("set_volume", { percent, delta_percent, mute });
      if (errors.length) return fail(errors.join("; "));
      const check = await runCommand("pactl", ["get-sink-volume", "@DEFAULT_SINK@"]);
      return textResult(`Volume now ${parsePercent(check.stdout) ?? "?"}% (${check.stdout.trim()}).`);
    }
  );

  server.registerTool(
    "list_audio_devices",
    {
      title: "List audio devices",
      description: "List sinks (playback) or sources (capture) known to PulseAudio/PipeWire.",
      inputSchema: z.strictObject({
        kind: z.enum(["sinks", "sources"]).default("sinks").describe("Which device class to list"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ kind }) => {
      const r = await runCommand("pactl", ["list", "short", kind]);
      await audit("list_audio_devices", { kind });
      if (r.code !== 0) return fail(r.stderr.trim() || `pactl exit ${r.code}`);
      return textResult(truncate(r.stdout.trim() || "(no devices)"));
    }
  );

  server.registerTool(
    "list_media_players",
    {
      title: "List media players",
      description: "List players currently exporting MPRIS over D-Bus.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const r = await runCommand("playerctl", ["-l"]);
      await audit("list_media_players", {});
      if (r.code !== 0) return fail(r.stderr.trim() || `playerctl exit ${r.code}`);
      return textResult(r.stdout.trim() || "(no active players)");
    }
  );

  server.registerTool(
    "get_playback",
    {
      title: "Get current playback",
      description: "Read MPRIS metadata and playback status from the active player.",
      inputSchema: z.strictObject({
        player: z.string().optional().describe("Player name, e.g. firefox; omit for the active player"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ player }) => {
      const args = player ? ["-p", player] : [];
      const fmt = "{{artist}} - {{title}} | {{status}} | {{position}} / {{length}}";
      const r = await runCommand("playerctl", [...args, "metadata", "--format", fmt], { timeoutMs: 8000 });
      await audit("get_playback", { player });
      const detail = (r.stderr || "").trim();
      if (/no players found|no player could be chosen/i.test(detail)) {
        return textResult("(no active players)");
      }
      if (r.code !== 0) return fail(detail || "no playback information");
      return textResult(r.stdout.trim() || "(no metadata)");
    }
  );

  server.registerTool(
    "media_control",
    {
      title: "Control media playback",
      description: "Send a playback command: play, pause, play-pause, next, previous, stop.",
      inputSchema: z.strictObject({
        action: z.enum(["play", "pause", "play-pause", "next", "previous", "stop"]).describe("Playback action"),
        player: z.string().optional().describe("Optional player name"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ action, player }) => {
      const args = player ? ["-p", player] : [];
      const r = await runCommand("playerctl", [...args, action], { timeoutMs: 8000 });
      await audit("media_control", { action, player }, r.code === 0);
      const detail = (r.stderr || "").trim();
      if (/no players found|no player could be chosen/i.test(detail)) {
        return textResult("(no active players)");
      }
      if (r.code !== 0) return fail(detail || `playerctl exit ${r.code}`);
      return textResult(`Media action '${action}' sent${player ? ` to ${player}` : ""}.`);
    }
  );
}
