/** One active screen recorder process, with a guaranteed clean shutdown. */
import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { sleep } from "./lib.js";
import { ffprobeArgs, parseFfprobeDuration } from "./recording.js";
import { runCommand } from "./lib.js";

export interface RecordingInfo {
  path: string;
  started_at: string;
  elapsed_ms: number;
  size_bytes: number;
  pid: number;
  max_seconds: number;
}

interface ActiveRecording {
  child: ChildProcess;
  path: string;
  startedAt: number;
  maxMs: number;
  timer: NodeJS.Timeout;
  stderr: string;
  exitCode: number | null;
}

let active: ActiveRecording | null = null;
let lastStop: { path: string; reason: string; warning?: string } | null = null;

async function fileSize(path: string): Promise<number> {
  return (await stat(path).catch(() => null))?.size ?? 0;
}

export async function startRecording(opts: {
  path: string;
  args: string[];
  command: string;
  maxSeconds: number;
}): Promise<{ ok: true; info: RecordingInfo } | { ok: false; error: string }> {
  if (active && active.child.exitCode === null) {
    return { ok: false, error: "A recording is already running. Call stop_recording first." };
  }
  if (active) active = null;
  const child = spawn(opts.command, opts.args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (data: Buffer) => { stderr += data.toString("utf8"); });
  child.on("close", (code) => {
    if (active?.child === child) active.exitCode = code;
  });
  child.on("error", (error) => { stderr += `\n${error.message}`; });
  const timer = setTimeout(() => {
    void stopRecording("max_seconds reached");
  }, opts.maxSeconds * 1000);
  active = {
    child, path: opts.path, startedAt: Date.now(), maxMs: opts.maxSeconds * 1000,
    timer, stderr, exitCode: null,
  };

  // Give wf-recorder time to open the compositor stream and write a header.
  await sleep(700);
  if (child.exitCode !== null) {
    clearTimeout(timer);
    active = null;
    return { ok: false, error: `${opts.command} exited ${child.exitCode}: ${stderr.trim().slice(0, 400)}` };
  }
  const first = await fileSize(opts.path);
  await sleep(300);
  const second = await fileSize(opts.path);
  if (second <= 0 || second < first) {
    clearTimeout(timer);
    child.kill("SIGINT");
    active = null;
    return {
      ok: false,
      error: `${opts.command} did not start writing ${opts.path} (${first} → ${second} bytes). ${stderr.trim().slice(0, 300)}`.trim(),
    };
  }
  return { ok: true, info: recordingInfo(active) };
}

function recordingInfo(state: ActiveRecording): RecordingInfo {
  return {
    path: state.path,
    started_at: new Date(state.startedAt).toISOString(),
    elapsed_ms: Date.now() - state.startedAt,
    size_bytes: 0,
    pid: state.child.pid ?? -1,
    max_seconds: Math.round(state.maxMs / 1000),
  };
}

export function recordingStatus(): {
  active: boolean;
  info: RecordingInfo | null;
  last_stop: typeof lastStop;
} {
  if (!active) return { active: false, info: null, last_stop: lastStop };
  const info = recordingInfo(active);
  // Size is read asynchronously by the status tool; keep this synchronous API cheap.
  return { active: active.child.exitCode === null, info, last_stop: lastStop };
}

export async function recordingStatusWithSize(): Promise<{
  active: boolean;
  info: RecordingInfo | null;
  last_stop: typeof lastStop;
}> {
  const result = recordingStatus();
  if (result.info && active) result.info.size_bytes = await fileSize(active.path);
  return result;
}

async function probe(path: string): Promise<{
  duration_s: number | null;
  size_bytes: number;
  width: number | null;
  height: number | null;
  codec: string | null;
}> {
  const r = await runCommand("ffprobe", ffprobeArgs(path), { timeoutMs: 15_000 });
  let width: number | null = null;
  let height: number | null = null;
  let codec: string | null = null;
  try {
    const data = JSON.parse(r.stdout) as {
      streams?: Array<{ width?: number; height?: number; codec_name?: string }>;
    };
    const stream = data.streams?.find((s) => s.width && s.height);
    width = stream?.width ?? null;
    height = stream?.height ?? null;
    codec = stream?.codec_name ?? null;
  } catch {
    // Reporting partial metadata is better than failing the stop call.
  }
  return {
    duration_s: parseFfprobeDuration(r.stdout),
    size_bytes: await fileSize(path),
    width, height, codec,
  };
}

/** SIGINT lets wf-recorder finalise the MP4; SIGKILL is the last resort. */
export async function stopRecording(reason = "explicit stop"): Promise<{
  ok: boolean;
  error?: string;
  warning?: string;
  path?: string;
  duration_s?: number | null;
  size_bytes?: number;
  width?: number | null;
  height?: number | null;
  codec?: string | null;
}> {
  if (!active) return { ok: false, error: "No recording is active." };
  const state = active;
  active = null;
  clearTimeout(state.timer);
  const exited = new Promise<number | null>((resolve) => {
    if (state.child.exitCode !== null) return resolve(state.child.exitCode);
    state.child.once("close", (code) => resolve(code));
  });
  state.child.kill("SIGINT");
  let code = await Promise.race([exited, sleep(8000).then(() => null)]);
  let warning: string | undefined;
  if (code === null) {
    state.child.kill("SIGKILL");
    code = await Promise.race([exited, sleep(1000).then(() => null)]);
    warning = "Recorder did not exit after SIGINT; used SIGKILL. The file may need remuxing.";
  }
  const metadata = await probe(state.path);
  lastStop = {
    path: state.path,
    reason,
    ...(warning ? { warning } : {}),
  };
  return {
    ok: true, path: state.path, ...metadata,
    ...(warning ? { warning } : {}),
    ...(code !== 0 && code !== null ? { error: `Recorder exited ${code}` } : {}),
  };
}

let hooksInstalled = false;

/** Finalise any active recording when the MCP server itself is terminated. */
export function installRecorderShutdownHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void stopRecording(`server ${signal}`).finally(() => process.exit(0));
    });
  }
}

export function lastRecordingInfo(): typeof lastStop {
  return lastStop;
}
