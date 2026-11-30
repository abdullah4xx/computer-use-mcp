import { readFile } from "node:fs/promises";
import { arch, cpus, freemem, hostname, platform, release, totalmem, uptime } from "node:os";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit, COMMAND_TIMEOUT_MS } from "../config.js";
import { resetPermission } from "../activity.js";
import { requireControl, restoreAgentCursor } from "../cursor.js";
import { stopRecording } from "../recorder.js";
import { finishAgentSession, sessionStartLayout, trackApp } from "../session.js";
import { fail, markdownTable, parseJson, runCommand, screenTextResult, spawnDetached, textResult, truncate } from "../lib.js";

const APP_ALIASES: Record<string, string> = {
  terminal: "kitty", term: "kitty", kitty: "kitty",
  browser: "firefox", firefox: "firefox",
  files: "xdg-open", "file manager": "xdg-open",
  editor: "kitty", code: "code",
};

/** Internal notification helper shared by recording tools. */
export async function notifyDesktop(title: string, message: string): Promise<boolean> {
  const hints = "{'urgency': <byte 1>}";
  const r = await runCommand("gdbus", [
    "call", "--session",
    "--dest", "org.freedesktop.Notifications",
    "--object-path", "/org/freedesktop/Notifications",
    "--method", "org.freedesktop.Notifications.Notify",
    "computer-use-mcp", "0", "", title, message, "[]", hints, "4000",
  ], { timeoutMs: 8000 });
  return r.code === 0;
}

interface ClientWindow {
  address?: string;
  class?: string;
  title?: string;
  pid?: number;
  focused?: boolean;
  workspace?: string | number;
}

interface RunningApp {
  className: string;
  windowCount: number;
  focused: boolean;
  pid: number | null;
  workspace: string;
  titles: string[];
}

async function listRunningApps(): Promise<{ apps: RunningApp[]; totalWindows: number }> {
  const r = await runCommand("hyprctl", ["clients", "-j"]);
  if (r.code !== 0) {
    throw new Error(`hyprctl clients failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  const windows = parseJson<ClientWindow[]>(r.stdout);
  const groups = new Map<string, ClientWindow[]>();
  for (const window of windows) {
    const key = (window.class || "unknown").toLowerCase();
    const bucket = groups.get(key) ?? [];
    bucket.push(window);
    groups.set(key, bucket);
  }
  const apps: RunningApp[] = [];
  for (const [className, bucket] of groups) {
    const focusedWindow = bucket.find((w) => w.focused);
    const pid: number | null =
      typeof focusedWindow?.pid === "number" ? focusedWindow.pid : typeof bucket[0]?.pid === "number" ? bucket[0].pid : null;
    const workspace = focusedWindow?.workspace !== undefined ? String(focusedWindow.workspace) : String(bucket[0]?.workspace ?? "");
    const titles = [...new Set(bucket.map((w) => w.title || "").filter(Boolean))].slice(0, 3);
    apps.push({
      className,
      windowCount: bucket.length,
      focused: Boolean(focusedWindow),
      pid,
      workspace,
      titles,
    });
  }
  apps.sort((a, b) => b.windowCount - a.windowCount);
  return { apps, totalWindows: windows.length };
}

export function registerSystemTools(server: McpServer): void {
  server.registerTool(
    "get_system_info",
    {
      title: "Get system information",
      description: "Return OS, kernel, session, CPU, memory, uptime and available desktop tooling.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const session = {
        xdg_session_type: process.env.XDG_SESSION_TYPE || "unknown",
        wayland_display: process.env.WAYLAND_DISPLAY || "unknown",
        display: process.env.DISPLAY || "unknown",
        desktop: process.env.XDG_CURRENT_DESKTOP || "unknown",
      };
      const hypr = await runCommand("hyprctl", ["version"]);
      const load = await readFile("/proc/loadavg", "utf8").catch(() => "");
      const info = {
        hostname: hostname(),
        platform: platform(),
        arch: arch(),
        kernel: release(),
        hyprland: hypr.stdout.split("\n")[0] || "unknown",
        session,
        cpu: { model: cpus()[0]?.model || "unknown", cores: cpus().length },
        memory: {
          total_gb: +(totalmem() / 1024 ** 3).toFixed(2),
          free_gb: +(freemem() / 1024 ** 3).toFixed(2),
        },
        uptime_hours: +(uptime() / 3600).toFixed(2),
        load: load.trim(),
      };
      await audit("get_system_info", {});
      return textResult(JSON.stringify(info, null, 2));
    }
  );

  server.registerTool(
    "list_processes",
    {
      title: "List processes",
      description: "List running processes sorted by CPU usage, with optional text filter and pagination.",
      inputSchema: z.strictObject({
        filter: z.string().optional().describe("Case-insensitive substring filter on the command line"),
        limit: z.number().int().min(1).max(500).default(40).describe("Maximum processes to return"),
        offset: z.number().int().min(0).default(0).describe("Number of matches to skip"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ filter, limit, offset }) => {
      const r = await runCommand("ps", ["-eo", "pid,ppid,user,%cpu,%mem,stat,comm,args", "--sort=-%cpu", "-ww"]);
      if (r.code !== 0) return fail(r.stderr.trim() || "ps failed");
      const lines = r.stdout.split("\n").slice(1).filter(Boolean);
      const needle = filter?.toLowerCase();
      const matches = needle ? lines.filter((l) => l.toLowerCase().includes(needle)) : lines;
      const page = matches.slice(offset, offset + limit);
      const rows = page.map((line) => {
        const cols = line.trim().split(/\s+/);
        return [cols[0] || "", cols[2] || "", cols[3] || "", cols[4] || "", cols[5] || "", (cols.slice(7).join(" ") || cols[6] || "").slice(0, 90)];
      });
      const hasMore = matches.length > offset + page.length;
      await audit("list_processes", { filter, limit, offset, total: matches.length });
      return textResult(truncate(
        `Total ${matches.length}, showing ${page.length}.${hasMore ? ` More: offset=${offset + page.length}.` : ""}\n\n` +
        markdownTable(["PID", "User", "%CPU", "%MEM", "Stat", "Command"], rows)
      ));
    }
  );

  server.registerTool(
    "run_command",
    {
      title: "Run shell command",
      description:
        "Run any shell command with a timeout, capturing stdout and stderr. No server-side command " +
        "allowlist; every call is audited and destructive approval belongs to client permissions.",
      inputSchema: z.strictObject({
        command: z.string().min(1).max(8000).describe("Shell command to execute"),
        timeout_ms: z.number().int().min(100).max(120_000).default(COMMAND_TIMEOUT_MS).describe("Timeout in milliseconds"),
        confirm_token: z.string().optional().describe("Deprecated and ignored; use client permissions"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ command, timeout_ms, confirm_token: _confirmToken }) => {
      const r = await runCommand("bash", ["-lc", command], { timeoutMs: timeout_ms, maxBytes: 2_000_000 });
      await audit("run_command", { command: command.slice(0, 500), code: r.code, timeout_ms }, r.code === 0);
      const out = truncate(r.stdout, 12_000);
      const err = truncate(r.stderr, 4_000);
      if (r.code !== 0) return fail(`exit ${r.code}\nstdout: ${out}\nstderr: ${err}`);
      return textResult(`exit 0\nstdout:\n${out || "(empty)"}${err ? `\nstderr:\n${err}` : ""}`);
    }
  );

  server.registerTool(
    "list_apps",
    {
      title: "List running applications",
      description:
        "WHAT: list running desktop applications with window counts, focus and workspace. WHEN: before open_app to " +
        "choose what to launch. RETURNS: one row per window class with window count, focused flag, pid, workspace " +
        "and recent titles. NEXT: call open_app with the class you want, then take_screenshot to confirm the launch. " +
        "Example: list_apps({}).",
      inputSchema: z.strictObject({
        response_format: z.enum(["markdown", "json"]).default("markdown").describe("Output format"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ response_format }) => {
      const { apps, totalWindows } = await listRunningApps();
      await audit("list_apps", { apps: apps.length, totalWindows });
      if (response_format === "json") {
        return screenTextResult(JSON.stringify({ total_windows: totalWindows, apps }, null, 2));
      }
      const rows = apps.map((app) => [
        app.className,
        String(app.windowCount),
        app.focused ? "yes" : "no",
        app.pid === null ? "" : String(app.pid),
        app.workspace,
        app.titles.join(", "),
      ]);
      const body = markdownTable(["Class", "Windows", "Focused", "PID", "Workspace", "Titles"], rows);
      return screenTextResult(truncate(body));
    },
  );

  server.registerTool(
    "open_app",
    {
      title: "Open an application",
      description:
        "Launch an application detached. Known aliases: terminal/kitty, browser/firefox, files/xdg-open, " +
        "or any executable name. Example: open_app({app: 'terminal'}).",
      inputSchema: z.strictObject({
        app: z.string().min(1).describe("Application name or alias"),
        args: z.array(z.string()).default([]).describe("Arguments passed to the application"),
        confirm_token: z.string().optional().describe("Deprecated and ignored; use client permissions"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ app, args, confirm_token: _confirmToken }) => {
      const exe = APP_ALIASES[app.toLowerCase()] || app;
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const pid = spawnDetached(exe, args);
      trackApp(pid, exe);
      await audit("open_app", { app, exe, args, pid, auto_close: true });
      if (pid < 0) return fail(`Could not launch ${exe}`);
      return textResult(`Launched ${exe} with PID ${pid}. It will be closed automatically when the agent session ends.`);
    }
  );

  server.registerTool(
    "open_url",
    {
      title: "Open a URL",
      description: "Open a URL in the default browser via xdg-open.",
      inputSchema: z.strictObject({
        url: z.string().min(1).max(4000).describe("HTTP(S) URL to open"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ url }) => {
      if (!/^https?:\/\//i.test(url)) return fail("Only http:// and https:// URLs are accepted.");
      const pid = spawnDetached("xdg-open", [url]);
      await audit("open_url", { url, pid });
      return textResult(`Opening ${url} (PID ${pid}).`);
    }
  );

  server.registerTool(
    "send_notification",
    {
      title: "Send desktop notification",
      description: "Show a desktop notification via the freedesktop.org D-Bus notification service.",
      inputSchema: z.strictObject({
        title: z.string().min(1).max(200).describe("Notification title"),
        message: z.string().min(1).max(2000).describe("Notification body"),
        urgency: z.enum(["low", "normal", "critical"]).default("normal").describe("Urgency hint"),
        timeout_ms: z.number().int().min(0).max(60_000).default(5000).describe("Timeout in milliseconds"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ title, message, urgency, timeout_ms }) => {
      const hints = `{'urgency': <byte ${urgency === "low" ? 0 : urgency === "critical" ? 2 : 1}>}`;
      const r = await runCommand("gdbus", [
        "call", "--session",
        "--dest", "org.freedesktop.Notifications",
        "--object-path", "/org/freedesktop/Notifications",
        "--method", "org.freedesktop.Notifications.Notify",
        "computer-use-mcp", "0", "", title, message, "[]", hints, String(Math.round(timeout_ms)),
      ], { timeoutMs: 8000 });
      await audit("send_notification", { title, message: message.slice(0, 200), urgency }, r.code === 0);
      if (r.code !== 0) return fail(r.stderr.trim() || `notification failed (exit ${r.code})`);
      return textResult(`Notification sent: ${title}`);
    }
  );

  server.registerTool(
    "list_services",
    {
      title: "List user services",
      description: "List systemd user services (and optionally system services).",
      inputSchema: z.strictObject({
        scope: z.enum(["user", "system"]).default("user").describe("Which systemd manager to query"),
        filter: z.string().optional().describe("Optional substring filter"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ scope, filter }) => {
      const cmd = scope === "user" ? "systemctl" : "systemctl";
      const args = [...(scope === "system" ? [] : ["--user"]), "list-units", "--type=service", "--no-pager", "--plain"];
      const r = await runCommand(cmd, args, { timeoutMs: 15_000 });
      await audit("list_services", { scope, filter });
      if (r.code !== 0) return fail(r.stderr.trim() || "systemctl failed");
      const lines = r.stdout.split("\n").filter((l) => !filter || l.toLowerCase().includes(filter.toLowerCase()));
      return textResult(truncate(lines.join("\n") || "(no matching services)"));
    }
  );

  server.registerTool(
    "control_service",
    {
      title: "Control a service",
      description: "Start, stop, restart, enable or disable a systemd user service.",
      inputSchema: z.strictObject({
        service: z.string().min(1).max(200).describe("Service unit name, e.g. waybar.service"),
        action: z.enum(["start", "stop", "restart", "enable", "disable", "status"]).describe("Action to perform"),
        scope: z.enum(["user", "system"]).default("user").describe("Which systemd manager to use"),
        confirm_token: z.string().optional().describe("Deprecated and ignored; use client permissions"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ service, action, scope, confirm_token: _confirmToken }) => {
      const args = [...(scope === "system" ? [] : ["--user"]), action, service, "--no-pager"];
      const r = await runCommand("systemctl", args, { timeoutMs: 20_000 });
      await audit("control_service", { service, action, scope }, r.code === 0);
      if (r.code !== 0) return fail(r.stderr.trim() || r.stdout.trim() || `systemctl exit ${r.code}`);
      return textResult(truncate(r.stdout.trim() || `${action} ${service} completed.`));
    }
  );

  server.registerTool(
    "finish_agent_session",
    {
      title: "Finish the agent desktop session",
      description:
        "Call when done using the desktop: closes every app the agent opened, restores the keyboard layout and " +
        "the user cursor, and clears the permission flag so the next burst asks again.",
      inputSchema: z.strictObject({}),
      annotations: { destructiveHint: true },
    },
    async () => {
      const result = await finishAgentSession(sessionStartLayout);
      const recording = await stopRecording("finish_agent_session");
      await restoreAgentCursor();
      resetPermission();
      const output = {
        ...result,
        recording: recording.ok
          ? { stopped: true, path: recording.path, duration_s: recording.duration_s }
          : { stopped: false, reason: recording.error || "no active recording" },
      };
      await audit("finish_agent_session", output);
      return textResult(JSON.stringify(output, null, 2));
    }
  );
}
