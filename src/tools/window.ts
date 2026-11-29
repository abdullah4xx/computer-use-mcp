import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  ALLOW_WINDOW_MAXIMIZE,
  WINDOW_MAX_RESIZE_DELTA,
  WINDOW_MAX_WIDTH_RATIO,
  audit,
} from "../config.js";
import { requireControl } from "../cursor.js";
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

interface HyprMonitor { id?: number; name?: string; width?: number }

async function monitors(): Promise<HyprMonitor[]> {
  const r = await runCommand("hyprctl", ["monitors", "-j"]);
  return parseJson<HyprMonitor[]>(r.stdout);
}

/** Width of the monitor that owns the window; falls back to the widest monitor. */
async function monitorWidthForWindow(w: HyprWindow): Promise<number | null> {
  try {
    const list = await monitors();
    const own = typeof w.monitor === "number"
      ? list.find((m) => m.id === w.monitor)
      : undefined;
    if (own?.width) return own.width;
    return list.reduce((max, m) => Math.max(max, m.width ?? 0), 0) || null;
  } catch {
    return null;
  }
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
  const resolved = await resolveWindowStrict(selector);
  if (!resolved.ok) return resolved.error;
  const target = resolved.target;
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
  server.registerTool(
    "list_windows",
    {
      title: "List windows",
      description: "List open windows with class, title, workspace, PID and backend. Supports pagination.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(200).default(50).describe("Maximum windows to return"),
        offset: z.number().int().min(0).default(0).describe("Number of windows to skip"),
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

  server.registerTool(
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

  server.registerTool(
    "focus_window",
    {
      title: "Focus a window",
      description:
        "Focus a window by Hyprland selector: address:0x..., class:..., title:..., pid:..., or activewindow. " +
        "Example: focus_window({selector: 'class:kitty'}).",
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

  server.registerTool(
    "set_window_fullscreen",
    {
      title: "Set fullscreen",
      description:
        "Toggle or set the fullscreen state of a window. Maximizing is disabled by default; " +
        "only state:'off' is allowed unless COMPUTER_USE_ALLOW_MAXIMIZE=1.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        state: z.enum(["toggle", "on", "off"]).default("toggle").describe("Desired fullscreen state"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector, state }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      if (!ALLOW_WINDOW_MAXIMIZE && state !== "off") {
        await audit("set_window_fullscreen", { selector, state, blocked: "maximize_disabled" }, false);
        return fail("Maximizing windows is disabled. Use state:'off' to leave fullscreen, or set COMPUTER_USE_ALLOW_MAXIMIZE=1.");
      }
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

  server.registerTool(
    "close_window",
    {
      title: "Close a window",
      description: "Gracefully close a window selected by Hyprland selector.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        confirm_token: z.string().optional().describe("Deprecated and ignored; use client permissions"),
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

  server.registerTool(
    "kill_window",
    {
      title: "Force kill a window",
      description: "Force kill a window's client. Destructive — unsaved data will be lost.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        confirm_token: z.string().optional().describe("Deprecated and ignored; use client permissions"),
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

  server.registerTool(
    "move_window_to_workspace",
    {
      title: "Move window to workspace",
      description: "Move a window to a workspace by ID or name.",
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        workspace: z.union([z.number().int(), z.string().min(1)]).describe("Workspace ID or name"),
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

  server.registerTool(
    "resize_window",
    {
      title: "Resize focused window",
      description:
        "Resize the selected window by a small pixel delta in a direction. Windows are never maximized; " +
        `growth is capped at ${WINDOW_MAX_RESIZE_DELTA}px per call and below ${Math.round(WINDOW_MAX_WIDTH_RATIO * 100)}% of the monitor width.`,
      inputSchema: z.strictObject({
        selector: z.string().min(1).describe("Hyprland window selector"),
        direction: z.enum(["left", "right", "up", "down"]).describe("Direction to resize"),
        delta: z.number().int().min(-2000).max(2000).describe("Requested pixel delta (clamped to a small step)"),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ selector, direction, delta }) => {
      const control = await requireControl();
      if (!control.ok) return fail(control.error);
      const resolved = await resolveWindowStrict(selector);
      if (!resolved.ok) return fail(resolved.error);
      const target = resolved.target;
      if (!ALLOW_WINDOW_MAXIMIZE && target.fullscreen) {
        await audit("resize_window", { selector, direction, delta, blocked: "fullscreen" }, false);
        return fail("Window is fullscreen; leave fullscreen with set_window_fullscreen({state:'off'}) before resizing.");
      }
      const error = await focusSelector(target.address);
      if (error) return fail(error);
      const x = direction === "right" ? delta : direction === "left" ? -delta : 0;
      const y = direction === "down" ? delta : direction === "up" ? -delta : 0;
      const limitedX = Math.max(-WINDOW_MAX_RESIZE_DELTA, Math.min(WINDOW_MAX_RESIZE_DELTA, x));
      const limitedY = Math.max(-WINDOW_MAX_RESIZE_DELTA, Math.min(WINDOW_MAX_RESIZE_DELTA, y));
      if (!ALLOW_WINDOW_MAXIMIZE && limitedX > 0) {
        const screenWidth = await monitorWidthForWindow(target);
        const currentWidth = target.size?.[0] ?? 0;
        if (screenWidth && currentWidth + limitedX > screenWidth * WINDOW_MAX_WIDTH_RATIO) {
          await audit("resize_window", { selector, direction, delta, blocked: "would_maximize", screenWidth }, false);
          return fail(
            `Refusing to enlarge ${selector} toward full width of its monitor; keep windows below ` +
            `${Math.round(WINDOW_MAX_WIDTH_RATIO * 100)}% (${Math.floor(screenWidth * WINDOW_MAX_WIDTH_RATIO)}px).`
          );
        }
      }
      const r = await hyprEval(
        `hl.dispatch(hl.dsp.window.resize({x = ${limitedX}, y = ${limitedY}, relative = true, window = ${luaString(normalizeSelector(target.address))}}))`
      );
      await audit("resize_window", { selector, direction, delta, limitedX, limitedY }, r.ok);
      if (!r.ok) return fail(r.error || "resize failed");
      return textResult(`Resized ${selector}: ${direction} ${limitedX || limitedY}px (clamped).`);
    }
  );

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
    "focus_workspace",
    {
      title: "Switch workspace",
      description: "Switch focus to a workspace by ID or name.",
      inputSchema: z.strictObject({
        workspace: z.union([z.number().int(), z.string().min(1)]).describe("Workspace ID or name"),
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

  server.registerTool(
    "rename_workspace",
    {
      title: "Rename workspace",
      description: "Rename a workspace.",
      inputSchema: z.strictObject({
        workspace: z.union([z.number().int(), z.string().min(1)]).describe("Workspace ID or name"),
        name: z.string().min(1).max(60).describe("New workspace name"),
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
}
