import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { refreshHyprlandSignature } from "./environment.js";

export const CHARACTER_LIMIT = 25_000;

export interface CmdOptions {
  timeoutMs?: number;
  maxBytes?: number;
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
}

export interface CmdResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface RawResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

export function runCommand(cmd: string, args: string[] = [], opts: CmdOptions = {}): Promise<CmdResult> {
  return runRaw(cmd, args, opts).then((r) => ({
    stdout: r.stdout.toString("utf8"),
    stderr: r.stderr,
    code: r.code,
  }));
}

export function runRaw(cmd: string, args: string[] = [], opts: CmdOptions = {}): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    // hyprctl talks to a per-session socket; refresh its signature on every call
    // so an agent process started before a compositor restart keeps working.
    if (cmd === "hyprctl") refreshHyprlandSignature();
    const child = spawn(cmd, args, {
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    let size = 0;
    const limit = opts.maxBytes ?? 8_000_000;
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 20_000);

    child.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size <= limit) chunks.push(d);
    });
    child.stderr.on("data", (d: Buffer) => errs.push(d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(chunks),
        stderr: Buffer.concat(errs).toString("utf8"),
        code: code ?? -1,
      });
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

export function spawnDetached(cmd: string, args: string[] = []): number {
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  return child.pid ?? -1;
}

/**
 * Launch a detached process that reads stdin. Needed for wl-copy, which forks to
 * hold the clipboard and leaves inherited stdout/stderr pipes open; waiting for
 * those pipes to close would hang the tool call.
 */
export function spawnDetachedWithInput(cmd: string, args: string[], input: string): number {
  const child = spawn(cmd, args, { detached: true, stdio: ["pipe", "ignore", "ignore"], env: process.env });
  child.stdin.on("error", () => {});
  child.stdin.write(input);
  child.stdin.end();
  child.unref();
  return child.pid ?? -1;
}

export function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function imageResult(base64: string, mimeType: string, note: string) {
  return {
    content: [
      { type: "text" as const, text: note },
      { type: "image" as const, data: base64, mimeType },
    ],
  };
}

export function fail(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function truncate(text: string, limit = CHARACTER_LIMIT): string {
  return text.length <= limit ? text : text.slice(0, limit) + `\n\n[truncated: ${text.length} chars]`;
}

export function parseJson<T = any>(raw: string): T {
  const trimmed = raw.trim();
  const start = trimmed.search(/[\[{]/);
  if (start < 0) throw new Error(`Expected JSON but got: ${trimmed.slice(0, 200)}`);
  return JSON.parse(trimmed.slice(start)) as T;
}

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

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return homedir() + p.slice(1);
  return p;
}

export function cmdError(r: CmdResult | RawResult, label: string): string | null {
  if (r.code === 0) return null;
  const detail = (r.stderr || "").trim().slice(0, 500);
  return `${label} failed (exit ${r.code})${detail ? `: ${detail}` : ""}`;
}

export function markdownTable(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  return [head, sep, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}
