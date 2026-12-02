/**
 * v4 layer 1.4: optional timing-only typing calibration.
 *
 * Run explicitly:
 *   pnpm run record:typing:timing -- --minutes 2
 *
 * libinput reports key names; this script immediately discards them and keeps
 * only a left/right finger class plus a timestamp and down/up state. No typed
 * characters, key names, window titles, screen content or raw keystroke files
 * are written.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PERSONAL_TYPING_FILE, type PersonalTypingStats } from "../src/typing-data.js";
import { runCommand, sleep } from "../src/lib.js";

export interface FingerEvent {
  /** Microseconds from the libinput monotonic clock. */
  t: number;
  type: "down" | "up";
  finger: "L" | "R";
}

interface Acc { n: number; sum: number; sq: number }

const LEFT_KEYS = new Set([
  "Q", "W", "E", "R", "T", "A", "S", "D", "F", "G", "Z", "X", "C", "V", "B",
  "1", "2", "3", "4", "5", "TAB", "CAPSLOCK", "LEFTSHIFT", "LEFTCTRL", "LEFTALT",
]);
const RIGHT_KEYS = new Set([
  "Y", "U", "I", "O", "P", "H", "J", "K", "L", "N", "M", "6", "7", "8", "9", "0",
  "RIGHTSHIFT", "RIGHTCTRL", "RIGHTALT", "ENTER", "BACKSPACE",
]);

/** Parse a libinput keyboard line into a finger class, discarding the key name. */
export function parseFingerLine(line: string): FingerEvent | null {
  if (!/KEYBOARD_KEY/.test(line)) return null;
  const time = line.match(/\+(\d+\.\d+)s/);
  const key = line.match(/\bKEY_([A-Z0-9]+)\b/);
  const action = /pressed/.test(line) ? "down" : /released/.test(line) ? "up" : null;
  if (!time || !key || !action) return null;
  const name = key[1]!;
  const finger = LEFT_KEYS.has(name) ? "L" : RIGHT_KEYS.has(name) ? "R" : null;
  if (!finger) return null;
  return { t: Math.round(Number(time[1]) * 1_000_000), type: action, finger };
}

function acc(): Acc {
  return { n: 0, sum: 0, sq: 0 };
}

function addLog(stat: Acc, ms: number): void {
  if (ms <= 0) return;
  const value = Math.log(ms);
  stat.n += 1;
  stat.sum += value;
  stat.sq += value * value;
}

function finish(stat: Acc) {
  if (!stat.n) return { mu: 0, sigma: 0, n: 0 };
  const mu = stat.sum / stat.n;
  return {
    mu: Number(mu.toFixed(4)),
    sigma: Number(Math.sqrt(Math.max(0, stat.sq / stat.n - mu * mu)).toFixed(4)),
    n: stat.n,
  };
}

/** Build finger-class statistics. Input contains no text or key identity. */
export function buildPersonalTyping(events: FingerEvent[]): PersonalTypingStats {
  const sorted = [...events].sort((a, b) => a.t - b.t || (a.type === "up" ? -1 : 1));
  const ikis = new Map<string, Acc>();
  const holds = new Map<string, Acc>();
  let previous: { t: number; finger: "L" | "R" } | null = null;
  const held = new Map<"L" | "R", number>();
  let rollover = 0;
  let rolloverTotal = 0;

  for (const event of sorted) {
    if (event.type === "down") {
      const start = held.get(event.finger);
      if (start !== undefined) {
        const hold = (event.t - start) / 1000;
        if (hold > 0 && hold < 1000) {
          let stat = holds.get(event.finger);
          if (!stat) { stat = acc(); holds.set(event.finger, stat); }
          addLog(stat, hold);
        }
      }
      held.set(event.finger, event.t);
      if (previous) {
        const iki = (event.t - previous.t) / 1000;
        if (iki >= 30 && iki <= 5000) {
          const key = `${previous.finger}:${event.finger}`;
          let stat = ikis.get(key);
          if (!stat) { stat = acc(); ikis.set(key, stat); }
          addLog(stat, iki);
          rolloverTotal += 1;
          if (iki < 40) rollover += 1;
        }
      }
      previous = { t: event.t, finger: event.finger };
    } else {
      const start = held.get(event.finger);
      if (start !== undefined) {
        const hold = (event.t - start) / 1000;
        if (hold > 0 && hold < 1000) {
          let stat = holds.get(event.finger);
          if (!stat) { stat = acc(); holds.set(event.finger, stat); }
          addLog(stat, hold);
        }
        held.delete(event.finger);
      }
    }
  }

  const ikisOut: Record<string, ReturnType<typeof finish>> = {};
  const holdsOut: Record<string, ReturnType<typeof finish>> = {};
  for (const [key, stat] of ikis) ikisOut[key] = finish(stat);
  for (const [key, stat] of holds) holdsOut[key] = finish(stat);
  return {
    version: 1,
    ikis: ikisOut,
    holds: holdsOut,
    rollover: rolloverTotal ? Number((rollover / rolloverTotal).toFixed(3)) : 0,
    samples: [...ikis.values()].reduce((sum, stat) => sum + stat.n, 0),
  };
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const minutes = Math.max(1, Math.min(60, Number(arg("--minutes") || 2)));
  if (arg("--help")) {
    console.log("Usage: pnpm run record:typing:timing -- [--minutes 2] (needs libinput/input group)");
    return;
  }
  const check = await runCommand("libinput", ["debug-events"], { timeoutMs: 1000 }).catch(() => null);
  if (check && check.code !== 0 && check.code !== 124) {
    console.warn("libinput check failed; you may need to join the `input` group.");
  }
  const child = spawn("stdbuf", ["-oL", "libinput", "debug-events"], { stdio: ["ignore", "pipe", "pipe"] });
  const events: FingerEvent[] = [];
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const event = parseFingerLine(line);
      if (event) events.push(event);
    }
  });
  child.stderr.resume();
  const deadline = Date.now() + minutes * 60_000;
  let stopping = false;
  const stop = () => { stopping = true; child.kill("SIGINT"); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  while (!stopping && Date.now() < deadline) await sleep(250);
  stop();
  await sleep(100);
  const stats = buildPersonalTyping(events);
  writeFileSync(PERSONAL_TYPING_FILE, `${JSON.stringify(stats, null, 2)}\n`, "utf8");
  console.log(`Wrote timing-only calibration to ${PERSONAL_TYPING_FILE}: ${stats.samples} intervals.`);
  console.log("No characters or key names were stored.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
