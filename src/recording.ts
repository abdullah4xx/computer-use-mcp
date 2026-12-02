/** Pure command builders and parsers for screen recording tools. */
import type { Region } from "./capture.js";

export type RecordTarget = "full" | "output" | "region" | "window";
export type AudioMode = "none" | "system" | "mic" | "both";
export type Quality = "low" | "normal" | "high";

export interface RecorderArgs {
  target: RecordTarget;
  outputFile: string;
  region?: Region;
  outputName?: string | null;
  fps: number;
  audio: AudioMode;
  audioDevice?: string | null;
  quality: Quality;
}

const QUALITY: Record<Quality, string> = {
  low: "preset=ultrafast,crf=30,pix_fmt=yuv420p",
  normal: "preset=veryfast,crf=23,pix_fmt=yuv420p",
  high: "preset=medium,crf=18,pix_fmt=yuv420p",
};

/**
 * wf-recorder arguments. Audio is opt-in: `system` uses the default sink
 * monitor, `mic` the default source, `both` the first two audio inputs.
 */
export function wfRecorderArgs(opts: RecorderArgs): string[] {
  const args: string[] = ["-f", opts.outputFile];
  if (opts.target === "region" && opts.region) {
    const { x, y, width, height } = opts.region;
    args.push("-g", `${x},${y} ${width}x${height}`);
  } else if (opts.target === "output" && opts.outputName) {
    args.push("-o", opts.outputName);
  }
  args.push("-c", "libx264");
  for (const param of QUALITY[opts.quality].split(",")) args.push("-p", param);
  args.push("-r", String(Math.max(5, Math.min(60, Math.round(opts.fps)))));
  if (opts.audio === "system" || opts.audio === "both") {
    args.push(opts.audioDevice ? `-a${opts.audioDevice}` : "-a");
  }
  if (opts.audio === "mic") args.push("-a");
  if (opts.audio === "both" && opts.audioDevice) args.push("-a");
  return args;
}

/** ffprobe exposes duration in format or in the first stream. */
export function parseFfprobeDuration(raw: string): number | null {
  try {
    const data = JSON.parse(raw) as {
      format?: { duration?: string };
      streams?: Array<{ duration?: string }>;
    };
    const candidates = [data.format?.duration, ...(data.streams || []).map((s) => s.duration)]
      .filter((value): value is string => typeof value === "string")
      .map(Number)
      .filter((value) => Number.isFinite(value) && value > 0);
    return candidates.length ? Math.max(...candidates) : null;
  } catch {
    return null;
  }
}

export function ffprobeArgs(path: string): string[] {
  return [
    "-v", "error", "-show_entries", "format=duration:stream=width,height,codec_name",
    "-of", "json", path,
  ];
}

export type FrameMode = "keyframes" | "interval" | "times";

/** FFmpeg extraction arguments. `outPattern` must contain `%03d`. */
export function ffmpegFrameArgs(
  path: string, mode: FrameMode, outPattern: string,
  everyS = 1, times: number[] = [], maxFrames = 12
): string[] {
  const limit = Math.max(1, Math.min(60, Math.round(maxFrames)));
  if (mode === "keyframes") {
    return [
      "-y", "-skip_frame", "nokey", "-i", path, "-vsync", "0",
      "-frames:v", String(limit), "-q:v", "5", outPattern,
    ];
  }
  if (mode === "interval") {
    const interval = Math.max(0.2, Math.min(60, everyS));
    return [
      "-y", "-i", path, "-vf", `fps=1/${interval}`,
      "-frames:v", String(limit), "-q:v", "5", outPattern,
    ];
  }
  const selected = times.slice(0, limit).map((t) => Math.max(0, t));
  return [
    "-y", "-i", path,
    "-vf", `select='${selected.map((t) => `between(t,${t},${t + 0.05})`).join("+")}'`,
    "-vsync", "0", "-frames:v", String(selected.length), "-q:v", "5", outPattern,
  ];
}

export function montageArgs(files: string[], output: string): string[] {
  return [
    ...files,
    "-tile", `${Math.min(3, Math.max(1, files.length))}x`,
    "-geometry", "360x202+6+6",
    "-background", "#20242b", "-fill", "white",
    "-label", "%f", "-quality", "70", output,
  ];
}

export type RecorderBackend = "wf-recorder" | "wl-screenrec" | "gpu-screen-recorder";

/** Build arguments for the first available recorder backend. */
export function recorderArgs(
  backend: RecorderBackend, opts: RecorderArgs
): string[] {
  if (backend === "wf-recorder") return wfRecorderArgs(opts);
  if (backend === "gpu-screen-recorder") {
    const args: string[] = [];
    if (opts.target === "region" && opts.region) {
      args.push("-w", "region", "-region", `${opts.region.width}x${opts.region.height}+${opts.region.x}+${opts.region.y}`);
    } else if (opts.target === "window" || opts.target === "output") {
      args.push("-w", opts.outputName || "focused");
    } else {
      args.push("-w", opts.outputName || "focused");
    }
    args.push("-c", "mp4", "-o", opts.outputFile, "-f", String(Math.max(5, Math.min(60, Math.round(opts.fps)))),
      "-k", "h264", "-pixfmt", "yuv420", "-cursor", "yes");
    if (opts.audio !== "none") args.push("-a", opts.audioDevice || "default");
    return args;
  }
  // wl-screenrec: minimal common flags; the tool reports failures clearly.
  const args: string[] = ["-f", opts.outputFile, "-r", String(Math.max(5, Math.min(60, Math.round(opts.fps))))];
  if (opts.target === "region" && opts.region) {
    args.push("-g", `${opts.region.x},${opts.region.y} ${opts.region.width}x${opts.region.height}`);
  }
  if (opts.audio !== "none" && opts.audioDevice) args.push("-a", opts.audioDevice);
  return args;
}

export function trimArgs(
  path: string, startS: number, endS: number, output: string, copy: boolean
): string[] {
  if (copy) {
    return [
      "-y", "-ss", String(startS), "-to", String(endS), "-i", path,
      "-c", "copy", "-avoid_negative_ts", "make_zero", output,
    ];
  }
  return [
    "-y", "-ss", String(startS), "-i", path, "-t", String(Math.max(0.1, endS - startS)),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
    "-c:a", "aac", output,
  ];
}
