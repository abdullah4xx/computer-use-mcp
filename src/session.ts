import { readFileSync } from "node:fs";
import { audit } from "./config.js";
import { hyprEval, luaString } from "./hypr.js";
import { parseJson, runCommand, sleep } from "./lib.js";

/** Apps launched by the agent, so finish_agent_session can close them. */
interface TrackedApp { pid: number; name: string; cmdline: string | null }

const tracked: TrackedApp[] = [];

/** Read /proc/<pid>/cmdline so a recycled PID can never be killed by mistake. */
function procCmdline(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return raw.replace(/\0/g, " ").trim() || null;
  } catch {
    return null;
  }
}

/** Remember an app the agent launched. It is closed only on finish_agent_session. */
export function trackApp(pid: number, name: string): void {
  if (pid <= 0) return;
  if (tracked.some((a) => a.pid === pid)) return;
  tracked.push({ pid, name, cmdline: procCmdline(pid) });
}

interface Client { address: string; pid: number; class?: string; title?: string }

async function windowsForPid(pid: number): Promise<Client[]> {
  const r = await runCommand("hyprctl", ["clients", "-j"], { timeoutMs: 5000 });
  try {
    return parseJson<Client[]>(r.stdout).filter((w) => w.pid === pid);
  } catch {
    return [];
  }
}

/** Wait for a window that was not in `before` and return its address. */
export async function waitForNewWindow(before: Set<string>, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const r = await runCommand("hyprctl", ["clients", "-j"], { timeoutMs: 3000 });
    try {
      const current = parseJson<Client[]>(r.stdout);
      const fresh = current.find((w) => w.address && !before.has(w.address.toLowerCase()));
      if (fresh) return fresh.address;
    } catch {
      // hyprctl can answer with a transient error while an app is starting.
    }
    if (Date.now() >= deadline) return null;
    await sleep(200);
  }
}

/** Snapshot current window addresses for waitForNewWindow. */
export async function windowAddresses(): Promise<Set<string>> {
  const r = await runCommand("hyprctl", ["clients", "-j"], { timeoutMs: 3000 });
  try {
    return new Set(parseJson<Client[]>(r.stdout).map((w) => (w.address || "").toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

async function activeAddress(): Promise<string | null> {
  const r = await runCommand("hyprctl", ["activewindow", "-j"], { timeoutMs: 5000 });
  try {
    return parseJson<Client>(r.stdout).address ?? null;
  } catch {
    return null;
  }
}

/** Close every app that the agent opened and is still running. */
export async function closeTrackedApps(): Promise<{ closed: string[]; failed: string[] }> {
  const closed: string[] = [];
  const failed: string[] = [];
  for (const app of tracked.splice(0)) {
    try {
      const wins = await windowsForPid(app.pid);
      if (wins.length === 0) {
        const current = procCmdline(app.pid);
        if (!app.cmdline || !current || current !== app.cmdline) {
          failed.push(`${app.name} (pid ${app.pid}): process no longer matches the launched app`);
          continue;
        }
        process.kill(app.pid, "SIGTERM");
        closed.push(`${app.name} (pid ${app.pid})`);
        continue;
      }
      for (const w of wins) {
        const addr = /^0x[0-9a-f]+$/i.test(w.address) ? `address:${w.address.toLowerCase()}` : null;
        if (!addr) {
          failed.push(`${app.name}: unsafe window address ${w.address || "(none)"}`);
          continue;
        }
        const focus = await hyprEval(`hl.dispatch(hl.dsp.focus({window = ${luaString(addr)}}))`, 300);
        const active = focus.ok ? await activeAddress() : null;
        if (!active || active.toLowerCase() !== w.address.toLowerCase()) {
          failed.push(`${app.name}: could not verify focus before closing ${w.address}`);
          continue;
        }
        const r = await hyprEval("hl.dispatch(hl.dsp.window.close())", 300);
        if (r.ok) closed.push(`${app.name} (${w.title || w.class || addr || app.pid})`);
        else failed.push(`${app.name}: ${r.error || "close failed"}`);
        await sleep(120);
      }
    } catch (e) {
      // Already gone is fine; anything else is reported.
      if ((e as NodeJS.ErrnoException).code === "ESRCH") closed.push(`${app.name} (already gone)`);
      else failed.push(`${app.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await audit("close_agent_apps", { closed, failed }, failed.length === 0);
  return { closed, failed };
}

/** Current Hyprland keyboard layout string (e.g. `us,ara`). */
export async function captureLayout(): Promise<string | null> {
  const r = await runCommand("hyprctl", ["getoption", "input:kb_layout"], { timeoutMs: 5000 });
  for (const line of r.stdout.split("\n")) {
    const m = line.trim().match(/^(?:str|value):\s*(.+)$/);
    if (m) return m[1]!.trim();
  }
  return null;
}

/** Restore a layout captured earlier, if it changed. */
export async function restoreLayout(saved: string | null): Promise<boolean> {
  if (!saved) return false;
  const current = await captureLayout();
  if (current === saved) return false;
  const r = await runCommand("hyprctl", ["keyword", "input:kb_layout", saved], { timeoutMs: 5000 });
  await audit("restore_keyboard_layout", { from: current, to: saved }, r.code === 0);
  return r.code === 0;
}

/** Explicit cleanup: close tracked apps and restore the keyboard layout. */
export async function finishAgentSession(savedLayout: string | null): Promise<{
  apps: { closed: string[]; failed: string[] };
  layout_restored: boolean;
}> {
  const apps = await closeTrackedApps();
  const layout_restored = await restoreLayout(savedLayout);
  return { apps, layout_restored };
}

/** Layout captured at server start, used when no per-call capture exists. */
export let sessionStartLayout: string | null = null;
export async function rememberSessionStartLayout(): Promise<void> {
  sessionStartLayout = await captureLayout();
}
