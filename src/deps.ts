/**
 * Shared dependency checks. Missing desktop helpers never crash the server:
 * tools return a DEPENDENCY_MISSING code plus an install hint.
 */
import { spawnSync } from "node:child_process";
import { runCommand } from "./lib.js";

export interface DependencyStatus {
  ok: boolean;
  name: string;
  install: string;
}

/** Package name per package manager; unknown distros fall back to generic wording. */
const PACKAGES: Record<string, Partial<Record<string, string>>> = {
  grim: { pacman: "grim", apt: "grim", dnf: "grim", zypper: "grim", apk: "grim" },
  slurp: { pacman: "slurp", apt: "slurp", dnf: "slurp", zypper: "slurp", apk: "slurp" },
  "wf-recorder": { pacman: "wf-recorder ffmpeg", apt: "wf-recorder ffmpeg", dnf: "wf-recorder ffmpeg", zypper: "wf-recorder ffmpeg", apk: "wf-recorder ffmpeg" },
  "wl-screenrec": { pacman: "wl-screenrec", apt: "wl-screenrec", dnf: "wl-screenrec", zypper: "wl-screenrec", apk: "wl-screenrec" },
  "gpu-screen-recorder": { pacman: "gpu-screen-recorder", apt: "gpu-screen-recorder", dnf: "gpu-screen-recorder", zypper: "gpu-screen-recorder", apk: "gpu-screen-recorder" },
  ffmpeg: { pacman: "ffmpeg", apt: "ffmpeg", dnf: "ffmpeg", zypper: "ffmpeg", apk: "ffmpeg" },
  ffprobe: { pacman: "ffmpeg", apt: "ffmpeg", dnf: "ffmpeg", zypper: "ffmpeg", apk: "ffmpeg" },
  magick: { pacman: "imagemagick", apt: "imagemagick", dnf: "ImageMagick", zypper: "ImageMagick", apk: "imagemagick" },
  convert: { pacman: "imagemagick", apt: "imagemagick", dnf: "ImageMagick", zypper: "ImageMagick", apk: "imagemagick" },
  montage: { pacman: "imagemagick", apt: "imagemagick", dnf: "ImageMagick", zypper: "ImageMagick", apk: "imagemagick" },
  gdbus: { pacman: "glib2", apt: "libglib2.0-bin", dnf: "glib2", zypper: "glib2", apk: "glib" },
  gio: { pacman: "glib2", apt: "libglib2.0-bin", dnf: "glib2", zypper: "glib2", apk: "glib" },
  "xdg-open": { pacman: "xdg-utils", apt: "xdg-utils", dnf: "xdg-utils", zypper: "xdg-utils", apk: "xdg-utils" },
  "wl-copy": { pacman: "wl-clipboard", apt: "wl-clipboard", dnf: "wl-clipboard", zypper: "wl-clipboard", apk: "wl-clipboard" },
  "wl-paste": { pacman: "wl-clipboard", apt: "wl-clipboard", dnf: "wl-clipboard", zypper: "wl-clipboard", apk: "wl-clipboard" },
  tesseract: { pacman: "tesseract tesseract-data-eng", apt: "tesseract-ocr", dnf: "tesseract", zypper: "tesseract", apk: "tesseract-ocr" },
};

type PackageManager = "pacman" | "apt" | "dnf" | "zypper" | "apk" | "xbps" | "emerge";

function commandExists(name: string): boolean {
  try {
    const r = spawnSync("sh", ["-c", `command -v -- ${JSON.stringify(name)}`], { stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
}

function packageManager(): PackageManager | null {
  if (commandExists("pacman")) return "pacman";
  if (commandExists("apt-get")) return "apt";
  if (commandExists("apt")) return "apt";
  if (commandExists("dnf")) return "dnf";
  if (commandExists("zypper")) return "zypper";
  if (commandExists("apk")) return "apk";
  if (commandExists("xbps-install")) return "xbps";
  if (commandExists("emerge")) return "emerge";
  return null;
}

function installHint(name: string): string {
  const pm = packageManager();
  const pkg = PACKAGES[name]?.[pm ?? ""] ?? name;
  const pkgs = pkg.split(" ").filter(Boolean);
  if (pm === "pacman") return `sudo pacman -S ${pkgs.join(" ")}`;
  if (pm === "apt") return `sudo apt-get install ${pkgs.join(" ")}`;
  if (pm === "dnf") return `sudo dnf install ${pkgs.join(" ")}`;
  if (pm === "zypper") return `sudo zypper install ${pkgs.join(" ")}`;
  if (pm === "apk") return `sudo apk add ${pkgs.join(" ")}`;
  if (pm === "xbps") return `sudo xbps-install -S ${pkgs.join(" ")}`;
  if (pm === "emerge") return `sudo emerge ${pkgs.join(" ")}`;
  return `Install ${pkgs.join(" ") || name} with your package manager`;
}

/** Resolve a command without imposing the shell allowlist on internal helpers. */
export async function hasCommand(name: string): Promise<boolean> {
  try {
    const probe = `command -v -- ${JSON.stringify(name)}`;
    const r = await runCommand("sh", ["-c", probe], { timeoutMs: 3000 });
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
  return { ok: false, name, install: installHint(name) };
}

export function dependencyMissing(name: string): string {
  const { install } = dependencyStatus(name);
  return `DEPENDENCY_MISSING: ${name}. Install: ${install}`;
}

export function dependencyMissingAny(names: string[], purpose: string): string {
  const installs = [...new Set(names.map((n) => dependencyStatus(n).install))].join("; ");
  return `DEPENDENCY_MISSING: no ${purpose} found (tried ${names.join(", ")}). Install: ${installs}`;
}
