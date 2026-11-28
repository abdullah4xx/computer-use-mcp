import { rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AGENT_BURST_MS,
  PERMISSION_NOTIFY_ENABLED,
  PERMISSION_NOTIFY_MS,
  RESPECT_USER_INPUT,
  USER_ACTIVE_WINDOW_MS,
  USER_IDLE_MAX_WAIT_MS,
  USER_IDLE_MS,
  audit,
} from "./config.js";
import { luaString, readCursorPosition } from "./hypr.js";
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
let notificationId: number | null = null;
let notificationTimer: ReturnType<typeof setTimeout> | null = null;
let notificationRetryId: number | null = null;
let notificationRetryTimer: ReturnType<typeof setTimeout> | null = null;
let lastAgentActivityAt = 0;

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
    if f then f:write(tostring(os.time())); f:close() end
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
  const pos = await readCursorPosition(4000);
  if (!pos) return;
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

/** True when the user typed or moved the mouse very recently. */
export function userInputActive(windowMs = USER_ACTIVE_WINDOW_MS): boolean {
  return Date.now() - lastUserActivityAt() < windowMs;
}

/** Dismiss the "I'm using your computer" notice as soon as the user takes over. */
export async function dismissPermissionNotice(): Promise<void> {
  await closeDesktopNotification();
}

/**
 * Refuse an agent action while the user is actively typing or moving the mouse.
 * Waits briefly for a natural pause; if the user keeps going, the caller must abort
 * instead of stealing focus or sending input.
 */
export async function guardUserInput(): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!RESPECT_USER_INPUT) return { ok: true };
  await ensureActivityHooks();
  await Promise.all([sampleMouse(), sampleKeyboard()]);
  if (!userInputActive()) return { ok: true };

  // The user is here: get rid of the notice immediately, then give them a short
  // grace period to pause before deciding the action is unsafe.
  await dismissPermissionNotice();
  const idle = await waitForUserIdle(USER_IDLE_MAX_WAIT_MS, USER_ACTIVE_WINDOW_MS);
  await Promise.all([sampleMouse(), sampleKeyboard()]);
  if (!idle || userInputActive()) {
    const reason = "User is actively typing or moving the mouse; agent input skipped.";
    await audit("user_input_guard", { blocked: true, reason });
    return { ok: false, reason };
  }
  await audit("user_input_guard", { blocked: false });
  return { ok: true };
}

/**
 * Block until the user has stopped moving/typing for USER_IDLE_MS.
 * Returns true when idle, false if the maximum wait was reached.
 */
export async function waitForUserIdle(
  maxWaitMs = USER_IDLE_MAX_WAIT_MS,
  quietMs = USER_IDLE_MS
): Promise<boolean> {
  await ensureActivityHooks();
  const start = Date.now();
  const initialIdleAgeMs = Date.now() - lastUserActivityAt();
  let idle = false;
  while (Date.now() - start < maxWaitMs) {
    await Promise.all([sampleMouse(), sampleKeyboard()]);
    if (Date.now() - lastUserActivityAt() >= quietMs) {
      idle = true;
      break;
    }
    await sleep(120);
  }
  await audit("wait_for_user_idle", {
    waited_ms: Date.now() - start,
    max_wait_ms: maxWaitMs,
    initial_idle_age_ms: initialIdleAgeMs,
    final_idle_age_ms: Date.now() - lastUserActivityAt(),
    idle,
  });
  return idle;
}

/** Explicitly close a previous notice; some daemons ignore `expire_timeout`. */
async function closeDesktopNotification(): Promise<void> {
  if (notificationTimer) {
    clearTimeout(notificationTimer);
    notificationTimer = null;
  }
  if (notificationRetryTimer) {
    clearTimeout(notificationRetryTimer);
    notificationRetryTimer = null;
  }
  notificationRetryId = null;
  if (notificationId === null) return;
  const id = notificationId;
  notificationId = null;
  try {
    const r = await runCommand("gdbus", [
      "call", "--session",
      "--dest", "org.freedesktop.Notifications",
      "--object-path", "/org/freedesktop/Notifications",
      "--method", "org.freedesktop.Notifications.CloseNotification",
      String(id),
    ], { timeoutMs: 5000 });
    await audit("close_permission_notification", { id, ok: r.code === 0 });
  } catch (error) {
    await audit("close_permission_notification", { id, ok: false, error: String(error) });
  }
}

/** Send the one-time "I'm going to use your computer" notification. */
export async function requestDesktopPermission(): Promise<boolean> {
  if (!PERMISSION_NOTIFY_ENABLED || permissionNotified) return false;
  permissionNotified = true;
  await closeDesktopNotification();
  // Send through the installed notification daemon (Serpantinum/Quickshell owns
  // org.freedesktop.Notifications), so it appears in the theme's notification
  // style. The body uses StyledText in that theme, so force black text.
  const body = '<font color="#000000">أنا هستخدم الكمبيوتر بتاعك</font>';
  let sent = false;
  try {
    const r = await runCommand("gdbus", [
      "call", "--session",
      "--dest", "org.freedesktop.Notifications",
      "--object-path", "/org/freedesktop/Notifications",
      "--method", "org.freedesktop.Notifications.Notify",
      "computer-use-mcp", "0", "",
      "Computer-use agent", body,
      "[]", "{'urgency': <byte 1>}", String(PERMISSION_NOTIFY_MS),
    ], { timeoutMs: 5000 });
    sent = r.code === 0;
    const match = r.stdout.match(/uint32\s+(\d+)/);
    notificationId = match ? Number(match[1]) : null;
    if (notificationId !== null) {
      notificationTimer = setTimeout(() => void closeDesktopNotification(), PERMISSION_NOTIFY_MS);
      notificationTimer.unref();
      // Some notification daemons acknowledge CloseNotification but keep the
      // banner until a second call. Retry once shortly after the first.
      notificationRetryId = notificationId;
      notificationRetryTimer = setTimeout(() => {
        const id = notificationRetryId;
        notificationRetryId = null;
        notificationRetryTimer = null;
        if (id === null) return;
        void runCommand("gdbus", [
          "call", "--session",
          "--dest", "org.freedesktop.Notifications",
          "--object-path", "/org/freedesktop/Notifications",
          "--method", "org.freedesktop.Notifications.CloseNotification",
          String(id),
        ], { timeoutMs: 5000 });
      }, PERMISSION_NOTIFY_MS + 1000);
      notificationRetryTimer.unref();
    }
    if (!sent) await audit("request_permission", { ok: false, stderr: r.stderr.trim() });
  } catch (error) {
    await audit("request_permission", { ok: false, error: String(error) });
  }
  if (sent) {
    await audit("request_permission", {
      notification: true,
      channel: "org.freedesktop.Notifications",
      timeout_ms: PERMISSION_NOTIFY_MS,
      notification_id: notificationId,
      text_color: "#000000",
    });
  }
  return sent;
}

/** Mark the start (or continuation) of an agent input burst. */
export function markAgentBurstInput(): void {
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
