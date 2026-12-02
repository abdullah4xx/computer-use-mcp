import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { audit } from "../config.js";
import { requireControl } from "../cursor.js";
import { createToolGroup } from "../registry.js";
import { hyprEval, luaString } from "../hypr.js";
import {
  fail, markdownTable, parseJson, runCommand, screenTextResult, sleep, textResult, truncate,
} from "../lib.js";

interface HyprWindow {
  address: string;
  class: string;
  title: string;
  pid: number;
  xwayland: boolean;
  floating: boolean;
  fullscreen: number | boolean;
  focused?: boolean;
  at: number[];
  size: number[];
  workspace?: { id?: number; name?: string };
  monitor?: number;
}

interface HyprWorkspace {
  id: number;
  name: string;
  monitor?: string;
  windows?: number;
  hasfullscreen?: boolean;
}

async function windows(): Promise<HyprWindow[]> {
  const r = await runCommand("hyprctl", ["clients", "-j"]);
  return parseJson<HyprWindow[]>(r.stdout);
}

async function workspaces(): Promise<HyprWorkspace[]> {
  const r = await runCommand("hyprctl", ["workspaces", "-j"]);
  return parseJson<HyprWorkspace[]>(r.stdout);
}

/** Hyprland requires an `address:` prefix on window addresses in selectors. */
function normalizeSelector(selector: string): string {
  const s = selector.trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return `address:${s.toLowerCase()}`;
  if (/^address:/i.test(s)) return `address:${s.slice(8).trim().toLowerCase()}`;
  return s;
}

function selectorMatches(selector: string, w: HyprWindow): boolean {
  const s = normalizeSelector(selector).toLowerCase();
  if (s.startsWith("address:")) return w.address.toLowerCase() === s.slice(8);
  if (s.startsWith("class:")) return (w.class || "").toLowerCase().includes(s.slice(6));
  if (s.startsWith("title:")) return (w.title || "").toLowerCase().includes(s.slice(6));
  if (s.startsWith("pid:")) return String(w.pid) === s.slice(4);
  return false;
}

async function matchingWindows(selector: string): Promise<HyprWindow[]> {
  const list = await windows();
  if (normalizeSelector(selector).toLowerCase() === "activewindow") {
    const address = await activeAddress();
    const active = list.find((w) => w.address.toLowerCase() === address?.toLowerCase());
    return active ? [active] : [];
  }
  return list.filter((w) => selectorMatches(selector, w));
}

type WindowResolution =
  | { ok: true; target: HyprWindow }
  | { ok: false; error: string };

/** Never act on a vague selector that could match more than one window. */
async function resolveWindowStrict(selector: string): Promise<WindowResolution> {
  const matches = await matchingWindows(selector);
  if (matches.length === 0) return { ok: false, error: `No window matches ${selector}` };
  if (matches.length > 1) {
    const addresses = matches.map((w) => w.address).join(", ");
    return {
      ok: false,
      error: `Selector ${selector} matches ${matches.length} windows (${addresses}); use address:0x... to choose one.`,
    };
  }
  return { ok: true, target: matches[0]! };
}

async function resolveWindow(selector: string): Promise<HyprWindow | null> {
  const resolved = await resolveWindowStrict(selector);
  return resolved.ok ? resolved.target : null;
}

async function activeAddress(): Promise<string | null> {
  const r = await runCommand("hyprctl", ["activewindow", "-j"]);
  try {
    return parseJson<HyprWindow>(r.stdout).address ?? null;
  } catch {
    return null;
  }
}

/** Resolve a strict window selector and return its logical geometry. */
export async function windowRegion(selector: string): Promise<
  { ok: true; region: { x: number; y: number; width: number; height: number }; title: string } |
  { ok: false; error: string }
> {
  const resolved = await resolveWindowStrict(selector);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const [x, y] = resolved.target.at || [0, 0];
  const [width, height] = resolved.target.size || [0, 0];
  if (width <= 0 || height <= 0) return { ok: false, error: `Window ${selector} has no usable geometry` };
  return { ok: true, region: { x, y, width, height }, title: resolved.target.title || "" };
}

export async function focusSelector(selector: string): Promise<string | null> {
  const active = await activeAddress();
  const normalized = selector.trim().toLowerCase();
  if (normalized === "activewindow") {
    return active ? null : "No active window";
  }
  const resolved = await resolveWindowStrict(selector);
  if (!resolved.ok) return resolved.error;
  const target = resolved.target;
  // Fast path: already focused. Skipping the dispatch saves two hyprctl calls
  // and matters for operator_sequence batches that reuse one window.
  if (active?.toLowerCase() === target.address.toLowerCase()) return null;
  const address = normalizeSelector(target.address);
  const r = await hyprEval(`hl.dispatch(hl.dsp.focus({window = ${luaString(address)}}))`);
  if (!r.ok) return r.error || `could not focus ${selector}`;
  if ((await activeAddress())?.toLowerCase() !== target.address.toLowerCase()) {
    return `Focus did not move to ${selector}`;
  }
  return null;
}

function renderWindows(list: HyprWindow[]): string {
  return markdownTable(
    ["Address", "Class", "Title", "Workspace", "PID", "Type", "Floating", "Focused"],
    list.map((w) => [
      w.address, w.class || "-", (w.title || "-").slice(0, 60),
      w.workspace?.name ?? String(w.workspace?.id ?? "-"), String(w.pid),
      w.xwayland ? "X11" : "Wayland", w.floating ? "yes" : "no", w.focused ? "yes" : "no",
    ])
  );
}

export function registerWindowTools(server: McpServer): void {
  const group = createToolGroup(server);
  group.register(
    "list_windows",
    {
      title: "List windows",
      description: "List open windows with class, title, workspace, PID and backend. Supports pagination.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        response_format: z.enum(["markdown", "json"]).default("markdown").describe("Output format"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, offset, response_format }) => {
      try {
        const all = await windows();
        const page = all.slice(offset, offset + limit);
        const hasMore = all.length > offset + page.length;
        await audit("list_windows", { offset, limit, total: all.length });
        const meta = `Total ${all.length}, showing ${page.length} from offset ${offset}.${hasMore ? ` More: offset=${offset + page.length}.` : ""}`;
        if (response_format === "json") {
          return screenTextResult(JSON.stringify({ total: all.length, windows: page, has_more: hasMore, next_offset: hasMore ? offset + page.length : null }, null, 2));
        }
        return screenTextResult(truncate(`${meta}\n\n${renderWindows(page)}`));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "get_active_window",
    {
      title: "Get active window",
      description: "Return details of the currently focused window.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const r = await runCommand("hyprctl", ["activewindow", "-j"]);
        const w = parseJson<HyprWindow>(r.stdout);
        await audit("get_active_window", { class: w.class, title: w.title });
        return screenTextResult(JSON.stringify({
          address: w.address, class: w.class, title: w.title, pid: w.pid,
          workspace: w.workspace, xwayland: w.xwayland, floating: w.floating,
          at: w.at, size: w.size,
        }, null, 2));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "focus_window",
    {
      title: "Focus a window",
      description:
        "Focus a window by Hyprland selector: address:0x..., class:..., title:..., pid:..., or activewindow.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const error = await focusSelector(selector);
      await audit("focus_window", { selector, ok: !error }, !error);
      if (error) return fail(error);
      return textResult(`Focused window matching ${selector}.`);
    }
  );

  group.register(
    "set_window_fullscreen",
    {
      title: "Set fullscreen",
      description:
        "Toggle or set the fullscreen state of a window. Maximizing is allowed; " +
        "the client decides whether the action is destructive.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        state: z.enum(["toggle", "on", "off"]).default("toggle").describe("Desired fullscreen state"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector, state }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const resolved = await resolveWindowStrict(selector);
      if (!resolved.ok) return fail(resolved.error);
      const target = resolved.target;
      const error = await focusSelector(target.address);
      if (error) return fail(error);
      const action = state === "on" ? "set" : state === "off" ? "unset" : "toggle";
      const r = await hyprEval(
        `hl.dispatch(hl.dsp.window.fullscreen({action = ${luaString(action)}, mode = "fullscreen", window = ${luaString(normalizeSelector(target.address))}}))`
      );
      await audit("set_window_fullscreen", { selector, state }, r.ok);
      if (!r.ok) return fail(r.error || "fullscreen failed");
      return textResult(`Fullscreen ${state} for ${selector}.`);
    }
  );

  group.register(
    "close_window",
    {
      title: "Close a window",
      description: "Gracefully close a window selected by Hyprland selector.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ selector, confirm_token: _confirmToken }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const resolved = await resolveWindowStrict(selector);
      if (!resolved.ok) return fail(resolved.error);
      const target = resolved.target;
      const error = await focusSelector(target.address);
      if (error) return fail(error);
      const r = await hyprEval("hl.dispatch(hl.dsp.window.close())");
      await sleep(200);
      const stillOpen = await resolveWindow(normalizeSelector(target.address));
      const ok = r.ok && !stillOpen;
      await audit("close_window", { selector }, ok);
      if (!ok) return fail(r.error || `window ${selector} is still open`);
      return textResult(`Closed window matching ${selector}.`);
    }
  );

  group.register(
    "kill_window",
    {
      title: "Force kill a window",
      description: "Force kill a window's client. Destructive — unsaved data will be lost.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        confirm_token: z.string().optional().describe("Deprecated; client controls approval"),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ selector, confirm_token: _confirmToken }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const resolved = await resolveWindowStrict(selector);
      if (!resolved.ok) return fail(resolved.error);
      const target = resolved.target;
      const error = await focusSelector(target.address);
      if (error) return fail(error);
      const r = await hyprEval("hl.dispatch(hl.dsp.window.kill())");
      await sleep(300);
      const stillOpen = await resolveWindow(normalizeSelector(target.address));
      const ok = r.ok && !stillOpen;
      await audit("kill_window", { selector }, ok);
      if (!ok) return fail(r.error || `window ${selector} is still open`);
      return textResult(`Killed window matching ${selector}.`);
    }
  );

  group.register(
    "move_window_to_workspace",
    {
      title: "Move window to workspace",
      description: "Move a window to a workspace by ID or name.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        workspace: z.union([z.number().int(), z.string().min(1)]),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector, workspace }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const error = await focusSelector(selector);
      if (error) return fail(error);
      const value = typeof workspace === "number" ? String(workspace) : luaString(workspace);
      const r = await hyprEval(`hl.dispatch(hl.dsp.window.move({workspace = ${value}}))`);
      await audit("move_window_to_workspace", { selector, workspace }, r.ok);
      if (!r.ok) return fail(r.error || "move failed");
      return textResult(`Moved ${selector} to workspace ${workspace}.`);
    }
  );

  group.register(
    "resize_window",
    {
      title: "Resize focused window",
      description:
        "Resize the selected window by a pixel delta in a direction. No server-side maximum size; " +
        "the client decides whether a large resize is destructive.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        direction: z.enum(["left", "right", "up", "down"]),
        delta: z.number().int().min(-2000).max(2000).describe("Requested pixel delta (clamped to a"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector, direction, delta }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const resolved = await resolveWindowStrict(selector);
      if (!resolved.ok) return fail(resolved.error);
      const target = resolved.target;
      const error = await focusSelector(target.address);
      if (error) return fail(error);
      const x = direction === "right" ? delta : direction === "left" ? -delta : 0;
      const y = direction === "down" ? delta : direction === "up" ? -delta : 0;
      const r = await hyprEval(
        `hl.dispatch(hl.dsp.window.resize({x = ${x}, y = ${y}, relative = true, window = ${luaString(normalizeSelector(target.address))}}))`
      );
      await audit("resize_window", { selector, direction, delta }, r.ok);
      if (!r.ok) return fail(r.error || "resize failed");
      return textResult(`Resized ${selector}: ${direction} ${x || y}px.`);
    }
  );

  group.register(
    "toggle_window_floating",
    {
      title: "Toggle floating window",
      description: "Toggle the floating state of a window.",
      inputSchema: z.strictObject({ selector: z.string().min(1).describe("Hyprland window selector") }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const error = await focusSelector(selector);
      if (error) return fail(error);
      const r = await hyprEval("hl.dispatch(hl.dsp.window.float({action = 'toggle'}))");
      await audit("toggle_window_floating", { selector }, r.ok);
      if (!r.ok) return fail(r.error || "float toggle failed");
      return textResult(`Toggled floating state of ${selector}.`);
    }
  );

  group.register(
    "center_window",
    {
      title: "Center window",
      description: "Center a floating window on its monitor.",
      inputSchema: z.strictObject({ selector: z.string().min(1).describe("Hyprland window selector") }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const error = await focusSelector(selector);
      if (error) return fail(error);
      const r = await hyprEval("hl.dispatch(hl.dsp.window.center())");
      await audit("center_window", { selector }, r.ok);
      if (!r.ok) return fail(r.error || "center failed");
      return textResult(`Centered ${selector}.`);
    }
  );

  group.register(
    "list_workspaces",
    {
      title: "List workspaces",
      description: "List Hyprland workspaces with monitor and window counts.",
      inputSchema: z.strictObject({
        response_format: z.enum(["markdown", "json"]).default("markdown").describe("Output format"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ response_format }) => {
      try {
        const list = await workspaces();
        await audit("list_workspaces", { count: list.length });
        if (response_format === "json") return screenTextResult(JSON.stringify(list, null, 2));
        return screenTextResult(truncate(markdownTable(
          ["ID", "Name", "Monitor", "Windows", "Fullscreen"],
          list.map((w) => [String(w.id), w.name, w.monitor || "-", String(w.windows ?? 0), w.hasfullscreen ? "yes" : "no"])
        )));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );

  group.register(
    "focus_workspace",
    {
      title: "Switch workspace",
      description: "Switch focus to a workspace by ID or name.",
      inputSchema: z.strictObject({
        workspace: z.union([z.number().int(), z.string().min(1)]),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ workspace }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const value = typeof workspace === "number" ? String(workspace) : luaString(workspace);
      const r = await hyprEval(`hl.dispatch(hl.dsp.focus({workspace = ${value}}))`);
      await audit("focus_workspace", { workspace }, r.ok);
      if (!r.ok) return fail(r.error || "workspace switch failed");
      return textResult(`Switched to workspace ${workspace}.`);
    }
  );

  group.register(
    "rename_workspace",
    {
      title: "Rename workspace",
      description: "Rename a workspace.",
      inputSchema: z.strictObject({
        workspace: z.union([z.number().int(), z.string().min(1)]),
        name: z.string().min(1).max(60),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ workspace, name }) => {
      const id = typeof workspace === "number" ? String(workspace) : luaString(workspace);
      const r = await hyprEval(`hl.dispatch(hl.dsp.workspace.rename({workspace = ${id}, name = ${luaString(name)}}))`);
      await audit("rename_workspace", { workspace, name }, r.ok);
      if (!r.ok) return fail(r.error || "rename failed");
      return textResult(`Renamed workspace ${workspace} to ${name}.`);
    }
  );

  server.registerTool(
    "window_layout",
    {
      title: "Window and workspace commands (preferred group)",
      description:
        "WHAT: one action-based call for list/active/focus/fullscreen/floating/center/resize/close/kill/move and workspace list/switch/rename. " +
        "WHEN: prefer this over the individual window_* tools; one stable schema is faster for the agent. " +
        "RETURNS: the same result as the selected command.",
      inputSchema: z.strictObject({
        action: z.enum([
          "list", "active", "focus", "fullscreen", "floating", "center",
          "resize", "close", "kill", "move",
          "workspaces", "workspace", "rename_workspace",
        ]),
        selector: z.string().min(1).optional(),
        state: z.enum(["toggle", "on", "off"]).optional(),
        workspace: z.union([z.number().int(), z.string().min(1)]).optional(),
        name: z.string().min(1).max(60).optional(),
        direction: z.enum(["left", "right", "up", "down"]).optional(),
        delta: z.number().int().min(-2000).max(2000).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
        response_format: z.enum(["markdown", "json"]).optional(),
      }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const map: Record<string, { tool: string; keys: string[] }> = {
        list: { tool: "list_windows", keys: ["limit", "offset", "response_format"] },
        active: { tool: "get_active_window", keys: [] },
        focus: { tool: "focus_window", keys: ["selector"] },
        fullscreen: { tool: "set_window_fullscreen", keys: ["selector", "state"] },
        floating: { tool: "toggle_window_floating", keys: ["selector"] },
        center: { tool: "center_window", keys: ["selector"] },
        resize: { tool: "resize_window", keys: ["selector", "direction", "delta"] },
        close: { tool: "close_window", keys: ["selector"] },
        kill: { tool: "kill_window", keys: ["selector"] },
        move: { tool: "move_window_to_workspace", keys: ["selector", "workspace"] },
        workspaces: { tool: "list_workspaces", keys: ["response_format"] },
        workspace: { tool: "focus_workspace", keys: ["workspace"] },
        rename_workspace: { tool: "rename_workspace", keys: ["workspace", "name"] },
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
