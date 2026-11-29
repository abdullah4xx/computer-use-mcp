/**
 * v4 layer 1.1: manual local mouse recorder.
 *
 * Run explicitly:  pnpm run record:mouse -- --minutes 20
 * Nothing is uploaded, no screen or window content is captured, and no MCP
 * tool or audit entry exposes the recording. Stop early with Ctrl+C.
 *
 * Primary source: `libinput debug-events` (usually needs the `input` group).
 * Fallback: polling `hyprctl cursorpos` with a clear low-quality warning.
 */
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { MOUSE_RAW_FILE } from "../src/config.js";
import { runCommand, sleep } from "../src/lib.js";
import type { RawEvent } from "../src/raw-mouse.js";

/** Pure parser for one libinput debug-events line. */
export function parseLibinputLine(line: string, x: number, y: number): RawEvent | null {
  const timeMatch = line.match(/\+(\d+\.\d+)s/);
  const t = timeMatch ? Math.round(Number(timeMatch[1]) * 1_000_000) : 0;
  if (/POINTER_MOTION/.test(line)) {
    const m = line.match(/dx\s+(-?[\d.]+)\s+dy\s+(-?[\d.]+)/);
    if (!m) return null;
    const dx = Number(m[1]);
    const dy = Number(m[2]);
    return { t, type: "move", x: x + dx, y: y + dy, dx, dy };
  }
  if (/BUTTON_PRESS|BUTTON_RELEASE/.test(line)) {
    const m = line.match(/\b(272|273|274|275|276)\b/);
    if (!m) return null;
    return {
      t, type: /PRESS/.test(line) ? "down" : "up", x, y, button: Number(m[1]),
    };
  }
  if (/POINTER_SCROLL/.test(line)) {
    const m = line.match(/(vert|horiz)\s+(-?[\d.]+)/);
    if (!m) return null;
    return {
      t, type: "wheel", x, y, axis: m[1] === "vert" ? 0 : 1, value: Number(m[2]),
    };
  }
  return null;
}

/** Pure parser for `hyprctl cursorpos` output such as "838, 671". */
export function parseCursorPos(text: string): [number, number] | null {
  const m = text.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  return [Math.round(Number(m[1])), Math.round(Number(m[2]))];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function writeEvent(event: RawEvent): void {
  appendFileSync(MOUSE_RAW_FILE, `${JSON.stringify(event)}\n`, "utf8");
}

async function initialPosition(): Promise<[number, number]> {
  const r = await runCommand("hyprctl", ["cursorpos"], { timeoutMs: 4000 });
  return parseCursorPos(r.stdout) ?? [0, 0];
}

async function recordLibinput(minutes: number, position: [number, number]): Promise<void> {
  let [x, y] = position;
  const child = spawn("stdbuf", ["-oL", "libinput", "debug-events"], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-1000); });
  let buffer = "";
  let stopping = false;
  const stop = () => { stopping = true; child.kill("SIGINT"); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const event = parseLibinputLine(line, x, y);
      if (!event) continue;
      if (event.type === "move") { x = event.x; y = event.y; }
      writeEvent(event);
    }
  });
  const deadline = Date.now() + minutes * 60_000;
  while (!stopping && Date.now() < deadline) await sleep(250);
  stop();
  await sleep(100);
  if (stderr.trim()) console.warn(`libinput: ${stderr.trim()}`);
}

async function recordPolling(minutes: number): Promise<void> {
  console.warn("WARNING: libinput is unavailable; polling hyprctl cursorpos gives lower quality timing.");
  let previous = await initialPosition();
  const deadline = Date.now() + minutes * 60_000;
  let stopping = false;
  process.once("SIGINT", () => { stopping = true; });
  process.once("SIGTERM", () => { stopping = true; });
  while (!stopping && Date.now() < deadline) {
    const r = await runCommand("hyprctl", ["cursorpos"], { timeoutMs: 3000 });
    const current = parseCursorPos(r.stdout);
    if (current) {
      const now = Date.now() * 1000;
      const dx = current[0] - previous[0];
      const dy = current[1] - previous[1];
      if (dx || dy) writeEvent({ t: now, type: "move", x: current[0], y: current[1], dx, dy });
      previous = current;
    }
    await sleep(8);
  }
}

async function main(): Promise<void> {
  const minutes = Math.max(1, Math.min(60, Number(arg("--minutes") || 20)));
  const source = arg("--source") || "auto";
  if (arg("--help")) {
    console.log("Usage: pnpm run record:mouse -- [--minutes 20] [--source auto|libinput|hyprctl]");
    return;
  }
  writeFileSync(MOUSE_RAW_FILE, "", "utf8");
  const position = await initialPosition();
  console.log(`Recording locally to ${MOUSE_RAW_FILE} for ${minutes} minute(s). Ctrl+C stops early.`);
  if (source === "hyprctl") await recordPolling(minutes);
  else await recordLibinput(minutes, position);
  console.log("Recording stopped. Build a corpus with `pnpm run build:corpus`.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
