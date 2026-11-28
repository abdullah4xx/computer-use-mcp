import { AGENT_APP_IDLE_MS, AGENT_CLOSE_APPS, audit } from "./config.js";
import { parseJson, runCommand, sleep } from "./lib.js";

/** Apps launched by the agent, so they can be closed when the burst ends. */
interface TrackedApp { pid: number; name: string }

const tracked: TrackedApp[] = [];
let idleTimer: ReturnType<typeof setTimeout> | null = null;

async function hyprEval(lua: string): Promise<{ ok: boolean; error?: string }> {
  const r = await runCommand("hyprctl", ["eval", lua], { timeoutMs: 8000 });
  if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 300) };
  const out = (r.stdout + r.stderr).trim();
  return out === "ok" ? { ok: true } : { ok: false, error: out.slice(0, 300) };
}

function luaString(s: string): string {
  return JSON.stringify(s);
}

/** Report agent activity so the auto-close countdown starts over. */
export function noteAgentActivity(): void {
  if (!AGENT_CLOSE_APPS || tracked.length === 0 || !idleTimer) return;
  idleTimer.refresh();
}

/** Remember an app the agent launched and arm/reset the idle close timer. */
export function trackApp(pid: number, name: string): void {
  if (pid <= 0) return;
  if (!tracked.some((a) => a.pid === pid)) tracked.push({ pid, name });
  if (!AGENT_CLOSE_APPS) return;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => void closeTrackedApps(), AGENT_APP_IDLE_MS);
  idleTimer.unref?.();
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

/** Close every app that the agent opened and is still running. */
export async function closeTrackedApps(): Promise<{ closed: string[]; failed: string[] }> {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const closed: string[] = [];
  const failed: string[] = [];
  for (const app of tracked.splice(0)) {
    try {
      const wins = await windowsForPid(app.pid);
      if (wins.length === 0) {
        process.kill(app.pid, "SIGTERM");
        closed.push(`${app.name} (pid ${app.pid})`);
        continue;
      }
      for (const w of wins) {
        const addr = /^0x[0-9a-f]+$/i.test(w.address) ? `address:${w.address.toLowerCase()}` : null;
        if (addr) await hyprEval(`hl.dispatch(hl.dsp.focus({window = ${luaString(addr)}}))`);
        const r = await hyprEval("hl.dispatch(hl.dsp.window.close())");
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

/** Full end-of-burst cleanup: close apps, restore layout and permission state. */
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
