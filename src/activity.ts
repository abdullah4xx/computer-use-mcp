import { rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AGENT_BURST_MS,
  PERMISSION_NOTIFY_ENABLED,
  USER_IDLE_MAX_WAIT_MS,
  USER_IDLE_MS,
  audit,
} from "./config.js";
import { runCommand, sleep } from "./lib.js";

/**
 * Tracks real user input so the agent can wait until the user has stopped
 * moving the mouse or typing before it takes over the desktop.
 *
 * Keyboard activity comes from a Hyprland Lua hook (`input.keyboard.key`)
 * installed into the running compositor at runtime — no config file edits.
 * Mouse activity is sampled from `hyprctl cursorpos` and ignores motion that
 * the agent itself commanded.
 */

const STATE_DIR = join(tmpdir(), "opencode");
const KEY_TOUCH = join(STATE_DIR, "computer-user-key");
const KEY_SUPPRESS = join(STATE_DIR, "computer-suppress-keys");

let hooksInstalled = false;
let suppressTimer: ReturnType<typeof setTimeout> | null = null;
let lastMouse: [number, number] | null = null;
let lastUserMoveAt = 0;
let mouseSuppressUntil = 0;
let lastKeyMtime = 0;
let lastKeyAt = 0;
let permissionNotified = false;
let lastAgentActivityAt = 0;

function luaString(s: string): string {
  return JSON.stringify(s);
}

/** Install the keyboard hook once per compositor lifetime. */
export async function ensureActivityHooks(): Promise<void> {
  if (hooksInstalled) return;
  hooksInstalled = true;
  try { rmSync(KEY_SUPPRESS, { force: true }); } catch { /* ignore */ }
  const lua = `
if not _G.computer_use_activity_hook then
  _G.computer_use_activity_hook = true
  hl.on("input.keyboard.key", function(code, ts, state)
    local s = io.open(${luaString(KEY_SUPPRESS)}, "r")
    if s then s:close(); return end
    local f = io.open(${luaString(KEY_TOUCH)}, "w")
    if f then f:write(tostring(code) .. " " .. tostring(state)); f:close() end
  end)
end
`.trim();
  await runCommand("hyprctl", ["eval", lua], { timeoutMs: 8000 });
  try {
    const st = statSync(KEY_TOUCH);
    lastKeyMtime = st.mtimeMs;
    lastKeyAt = st.mtimeMs;
  } catch {
    // No activity recorded yet — treat the keyboard as idle from the start.
    lastKeyMtime = 0;
    lastKeyAt = 0;
  }
  await sampleMouse();
}

/** Suppress hook writes while the agent itself is sending keys. */
export function beginAgentKeys(): void {
  try { writeFileSync(KEY_SUPPRESS, "1", "utf8"); } catch { /* ignore */ }
}

/** Resume recording user keys as soon as the agent's key batch finishes. */
export function endAgentKeys(): void {
  if (suppressTimer) { clearTimeout(suppressTimer); suppressTimer = null; }
  try { rmSync(KEY_SUPPRESS, { force: true }); } catch { /* ignore */ }
}

/** Safety net for callers that cannot bracket a batch explicitly. */
export function noteAgentKeys(durationMs = 300): void {
  beginAgentKeys();
  if (suppressTimer) clearTimeout(suppressTimer);
  suppressTimer = setTimeout(endAgentKeys, Math.max(100, durationMs));
  suppressTimer.unref?.();
}

async function sampleMouse(): Promise<void> {
  const r = await runCommand("hyprctl", ["cursorpos"], { timeoutMs: 4000 });
  const nums = r.stdout.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
  if (nums.length < 2) return;
  const pos: [number, number] = [nums[0]!, nums[1]!];
  if (lastMouse && Date.now() > mouseSuppressUntil && (pos[0] !== lastMouse[0] || pos[1] !== lastMouse[1])) {
    lastUserMoveAt = Date.now();
  }
  lastMouse = pos;
}

/** Mark cursor motion as agent-driven so it is not mistaken for user input. */
export function noteAgentMotion(x: number, y: number, durationMs = 0): void {
  lastMouse = [x, y];
  mouseSuppressUntil = Date.now() + Math.max(0, durationMs) + 250;
}

async function sampleKeyboard(): Promise<void> {
  try {
    const st = statSync(KEY_TOUCH);
    if (st.mtimeMs > lastKeyMtime) {
      lastKeyMtime = st.mtimeMs;
      lastKeyAt = Date.now();
    }
  } catch {
    // File may not exist yet.
  }
}

/** Time of the most recent real user input, in epoch milliseconds. */
export function lastUserActivityAt(): number {
  return Math.max(lastUserMoveAt, lastKeyAt);
}

/**
 * Block until the user has stopped moving/typing for USER_IDLE_MS.
 * Returns true when idle, false if the maximum wait was reached.
 */
export async function waitForUserIdle(maxWaitMs = USER_IDLE_MAX_WAIT_MS): Promise<boolean> {
  await ensureActivityHooks();
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await Promise.all([sampleMouse(), sampleKeyboard()]);
    if (Date.now() - lastUserActivityAt() >= USER_IDLE_MS) return true;
    await sleep(120);
  }
  return false;
}

/** Send the one-time "I'm going to use your computer" notification. */
export async function requestDesktopPermission(): Promise<boolean> {
  if (!PERMISSION_NOTIFY_ENABLED || permissionNotified) return false;
  permissionNotified = true;
  // Send through the installed notification daemon (Serpantinum/Quickshell owns
  // org.freedesktop.Notifications), so it appears in the theme's notification
  // style. The body uses StyledText in that theme, so force black text.
  const body = '<font color="#000000">أنا هستخدم الكمبيوتر بتاعك</font>';
  await runCommand("gdbus", [
    "call", "--session",
    "--dest", "org.freedesktop.Notifications",
    "--object-path", "/org/freedesktop/Notifications",
    "--method", "org.freedesktop.Notifications.Notify",
    "computer-use-mcp", "0", "",
    "Computer-use agent", body,
    "[]", "{'urgency': <byte 1>}", "30000",
  ], { timeoutMs: 5000 });
  await audit("request_permission", {
    notification: true,
    channel: "org.freedesktop.Notifications",
    timeout_ms: 30000,
    text_color: "#000000",
  });
  return true;
}

/** Mark the start (or continuation) of an agent input burst. */
export function noteAgentInput(): void {
  lastAgentActivityAt = Date.now();
}

/** True while consecutive tool calls belong to the same agent burst. */
export function withinAgentBurst(): boolean {
  return Date.now() - lastAgentActivityAt < AGENT_BURST_MS;
}

/** Allow the next agent burst to wait for the user and ask again. */
export function resetPermission(): void {
  permissionNotified = false;
  lastAgentActivityAt = 0;
}
