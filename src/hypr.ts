import { runCommand } from "./lib.js";

/** Quote a string for embedding in a `hyprctl eval` Lua expression. */
export function luaString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 32) out += "\\" + String(cp).padStart(3, "0");
    else out += ch;
  }
  return out + '"';
}

/** Raw result of a `hyprctl eval` call, shared by the two error-formatting styles. */
export interface HyprEvalOutcome {
  code: number;
  /** Error text from the stream that normally carries errors. */
  detail: string;
  /** Combined streams; hyprctl prints exactly `ok` on a successful dispatch. */
  output: string;
}

export async function runHyprEval(lua: string): Promise<HyprEvalOutcome> {
  const r = await runCommand("hyprctl", ["eval", lua], { timeoutMs: 8000 });
  return {
    code: r.code,
    detail: (r.stderr || r.stdout).trim(),
    output: (r.stdout + r.stderr).trim(),
  };
}

/** Dispatch Lua and report success only when hyprctl answers exactly `ok`. */
export async function hyprEval(lua: string, errorLimit = 400): Promise<{ ok: boolean; error?: string }> {
  const { code, detail, output } = await runHyprEval(lua);
  if (code !== 0) return { ok: false, error: detail.slice(0, errorLimit) || `exit ${code}` };
  // Warnings and Lua errors are also written to stdout, so searching for the
  // word "error" would miss failed dispatches.
  if (output !== "ok") return { ok: false, error: output.slice(0, errorLimit) || `exit ${code}` };
  return { ok: true };
}

/** Parse `hyprctl cursorpos` output into logical screen coordinates. */
export function parseCursorPosition(text: string): [number, number] | null {
  const nums = text.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
  return nums.length >= 2 ? [nums[0]!, nums[1]!] : null;
}

/** Read and parse the current logical cursor position. */
export async function readCursorPosition(timeoutMs?: number): Promise<[number, number] | null> {
  const r = await runCommand("hyprctl", ["cursorpos"], timeoutMs === undefined ? {} : { timeoutMs });
  return parseCursorPosition(r.stdout);
}
