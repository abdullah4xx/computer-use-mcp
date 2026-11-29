/**
 * Shared dependency checks. Missing desktop helpers never crash the server:
 * tools return a DEPENDENCY_MISSING code plus the exact install command.
 */
import { runCommand } from "./lib.js";

export interface DependencyStatus {
  ok: boolean;
  name: string;
  install: string;
}

const INSTALL: Record<string, string> = {
  grim: "sudo pacman -S grim",
  slurp: "sudo pacman -S slurp",
  "wf-recorder": "sudo pacman -S wf-recorder ffmpeg",
  "wl-screenrec": "paru -S wl-screenrec",
  "gpu-screen-recorder": "paru -S gpu-screen-recorder",
  ffmpeg: "sudo pacman -S ffmpeg",
  ffprobe: "sudo pacman -S ffmpeg",
  magick: "sudo pacman -S imagemagick",
  convert: "sudo pacman -S imagemagick",
  montage: "sudo pacman -S imagemagick",
  gdbus: "sudo pacman -S glib2",
  gio: "sudo pacman -S glib2",
  "xdg-open": "sudo pacman -S xdg-utils",
  "wl-copy": "sudo pacman -S wl-clipboard",
  "wl-paste": "sudo pacman -S wl-clipboard",
  tesseract: "sudo pacman -S tesseract tesseract-data-eng",
};

/** Resolve a command without imposing the shell allowlist on internal helpers. */
export async function hasCommand(name: string): Promise<boolean> {
  try {
    const probe = `command -v -- ${JSON.stringify(name)}`;
    const r = await runCommand("bash", ["-lc", probe], { timeoutMs: 3000 });
    return r.code === 0 && r.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** Return the first installed command from a list, in priority order. */
export async function firstAvailable(names: string[]): Promise<string | null> {
  for (const name of names) {
    if (await hasCommand(name)) return name;
  }
  return null;
}

export function dependencyStatus(name: string): DependencyStatus {
  return { ok: false, name, install: INSTALL[name] || `Install ${name} with your package manager` };
}

export function dependencyMissing(name: string): string {
  const { install } = dependencyStatus(name);
  return `DEPENDENCY_MISSING: ${name}. Install: ${install}`;
}

export function dependencyMissingAny(names: string[], purpose: string): string {
  const installs = [...new Set(names.map((n) => dependencyStatus(n).install))].join("; ");
  return `DEPENDENCY_MISSING: no ${purpose} found (tried ${names.join(", ")}). Install: ${installs}`;
}
