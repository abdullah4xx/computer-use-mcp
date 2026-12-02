/**
 * Persistent native input helpers.
 *
 * wlinput keeps one virtual pointer alive for the whole MCP process so an
 * absolute `reset`/`at <ms>` schedule can span multiple 120ms chunks. Each
 * chunk ends with `sync`; the helper replies "ok" after flushing Wayland, which
 * gives the Node side a reliable boundary for drift checks.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCommand, sleep } from "./lib.js";

const WL_INPUT = fileURLToPath(new URL("./wlinput", import.meta.url));
const WL_KEY = fileURLToPath(new URL("./wlkey", import.meta.url));

interface Pending {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  buffer: string;
}

export class HelperProc {
  private child: ChildProcess | null = null;
  private pending: Pending | null = null;
  private stderr = "";
  private starting: Promise<void> | null = null;
  private exitCode: number | null = null;

  constructor(readonly binary: string, readonly label: string) {}

  get alive(): boolean {
    return this.child !== null && this.exitCode === null;
  }

  async ensure(): Promise<void> {
    if (this.alive) return;
    if (this.starting) return this.starting;
    this.starting = this.start();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async start(): Promise<void> {
    const child = spawn(this.binary, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.child = child;
    this.exitCode = null;
    this.stderr = "";
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer) => {
      const pending = this.pending;
      if (!pending) return;
      pending.buffer += chunk.toString("utf8");
      if (pending.buffer.includes("ok")) {
        clearTimeout(pending.timer);
        this.pending = null;
        pending.resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-2000);
    });
    child.on("error", (error) => this.failPending(error));
    child.on("exit", (code) => {
      this.exitCode = code ?? -1;
      this.child = null;
      this.failPending(new Error(`${this.label} exited (${code ?? -1}): ${this.stderr.trim()}`));
    });
    // Give the client time to connect to Wayland and bind the globals.
    await sleep(80);
    if (!this.alive) throw new Error(`${this.label} failed to start: ${this.stderr.trim()}`);
  }

  private failPending(error: Error): void {
    const pending = this.pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending = null;
    pending.reject(error);
  }

  /** Send a batch and wait for the helper's `sync` acknowledgement. */
  async run(lines: string[]): Promise<void> {
    await this.ensure();
    const child = this.child;
    if (!child?.stdin) throw new Error(`${this.label} is not running`);
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`${this.label} sync timed out`));
        this.kill();
      }, 15_000);
      this.pending = { resolve, reject, timer, buffer: "" };
      child.stdin!.write([...lines, "sync"].join("\n") + "\n");
    });
  }

  /** Fire-and-forget write; used only on the abort path. */
  send(lines: string[]): void {
    if (!this.alive || !this.child?.stdin) return;
    this.child.stdin.write([...lines, "sync"].join("\n") + "\n");
  }

  kill(): void {
    this.child?.kill("SIGTERM");
    this.child = null;
    this.failPending(new Error(`${this.label} was killed`));
  }
}

export const pointerHelper = new HelperProc(WL_INPUT, "wlinput");
export const keyboardHelper = new HelperProc(WL_KEY, "wlkey");

/** Release keys on the persistent keyboard helper after an aborted gesture. */
export async function releaseAllKeys(): Promise<void> {
  try {
    await keyboardHelper.run(["release"]);
  } catch {
    try {
      await runCommand(WL_KEY, [], { input: "release\nsync\n", timeoutMs: 3000 });
    } catch {
      // Best effort: a stuck modifier is preferable to breaking the whole call.
    }
  }
}

for (const signal of ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    pointerHelper.kill();
    keyboardHelper.kill();
  });
}
