/**
 * Pure builders and local state for screenshot tools. The capture itself lives
 * in tools/capture.ts; helpers here never move the pointer or type.
 */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CaptureTarget = "full" | "output" | "window" | "region";
export type CaptureMethod = "geometry" | "interactive";

export interface GrimOptions {
  region?: Region;
  output?: string;
  includeCursor?: boolean;
  format: "png" | "jpeg";
  scale?: number;
  toStdout?: boolean;
}

/** Build grim arguments for a geometry capture without invoking a shell. */
export function grimArgs(options: GrimOptions): string[] {
  const args: string[] = [];
  if (options.includeCursor !== false) args.push("-c");
  if (options.output) args.push("-o", options.output);
  args.push("-t", options.format);
  if (options.scale && options.scale !== 1) args.push("-s", String(options.scale));
  if (options.region) {
    const { x, y, width, height } = options.region;
    args.push("-g", `${x},${y} ${width}x${height}`);
  }
  if (options.toStdout !== false && !options.output) args.push("-");
  return args;
}

/** Parse slurp's `x,y w h` (also `w×h`) stdout into a normalised region. */
export function parseSlurpRegion(stdout: string): Region | null {
  const match = stdout.trim().match(/(-?\d+)\s*,\s*(-?\d+)\s+(\d+)\s*[x×]\s*(\d+)/);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  const width = Number(match[3]);
  const height = Number(match[4]);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/** Clamp a crop rectangle to an image while keeping integer pixels. */
export function clampRegion(region: Region, imageWidth: number, imageHeight: number): Region {
  const x = Math.max(0, Math.min(imageWidth - 1, Math.round(region.x)));
  const y = Math.max(0, Math.min(imageHeight - 1, Math.round(region.y)));
  const width = Math.max(1, Math.min(imageWidth - x, Math.round(region.width)));
  const height = Math.max(1, Math.min(imageHeight - y, Math.round(region.height)));
  return { x, y, width, height };
}

export function magickCropArgs(region: Region, format: "png" | "jpeg" = "jpeg"): string[] {
  const r = clampRegion(region, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  return [
    "-", "-crop", `${r.width}x${r.height}+${r.x}+${r.y}`, "+repage",
    format === "png" ? "png:-" : "jpeg:-",
  ];
}

export type ShapeType = "rect" | "circle" | "arrow" | "highlight" | "text" | "number";

export interface AnnotationShape {
  type: ShapeType;
  x: number;
  y: number;
  w?: number;
  h?: number;
  x2?: number;
  y2?: number;
  label?: string;
  color?: string;
}

function color(shape: AnnotationShape, fallback: string): string {
  return shape.color || fallback;
}

/** Convert annotation shapes to ImageMagick `-draw` arguments. */
export function magickAnnotateArgs(shapes: AnnotationShape[]): string[] {
  const args: string[] = ["-", "-background", "none"];
  for (const shape of shapes) {
    const x = Math.round(shape.x);
    const y = Math.round(shape.y);
    const x2 = Math.round(shape.x2 ?? shape.x + (shape.w ?? 40));
    const y2 = Math.round(shape.y2 ?? shape.y + (shape.h ?? 40));
    const stroke = color(shape, "#ff3b30");
    switch (shape.type) {
      case "rect":
        args.push("-fill", "none", "-stroke", stroke, "-strokewidth", "3",
          "-draw", `rectangle ${x},${y} ${x2},${y2}`);
        break;
      case "highlight":
        args.push("-fill", color(shape, "rgba(255,235,59,0.35)"), "-stroke", color(shape, "#f9a825"),
          "-strokewidth", "2", "-draw", `rectangle ${x},${y} ${x2},${y2}`);
        break;
      case "circle": {
        const radius = Math.max(2, Math.round(Math.min(shape.w ?? 40, shape.h ?? 40) / 2));
        args.push("-fill", "none", "-stroke", stroke, "-strokewidth", "3",
          "-draw", `circle ${x},${y} ${x + radius},${y}`);
        break;
      }
      case "number": {
        const radius = Math.max(9, Math.round((shape.w ?? 28) / 2));
        const label = (shape.label || "?").replace(/["\\]/g, "");
        args.push("-fill", color(shape, "#ff3b30"), "-stroke", "white", "-strokewidth", "2",
          "-draw", `circle ${x},${y} ${x + radius},${y}`);
        args.push("-fill", "white", "-stroke", "none", "-pointsize", String(Math.max(12, radius)),
          "-draw", `text ${x - radius / 3},${y + radius / 3} '${label}'`);
        break;
      }
      case "arrow": {
        const angle = Math.atan2(y2 - y, x2 - x);
        const size = 12;
        const a1 = `${Math.round(x2 - size * Math.cos(angle - 0.5))},${Math.round(y2 - size * Math.sin(angle - 0.5))}`;
        const a2 = `${Math.round(x2 - size * Math.cos(angle + 0.5))},${Math.round(y2 - size * Math.sin(angle + 0.5))}`;
        args.push("-fill", stroke, "-stroke", stroke, "-strokewidth", "3",
          "-draw", `line ${x},${y} ${x2},${y2}`,
          "-draw", `polygon ${x2},${y2} ${a1} ${a2}`);
        break;
      }
      case "text": {
        const label = (shape.label || "").replace(/["\\]/g, "");
        args.push("-fill", stroke, "-stroke", "none", "-pointsize", "16",
          "-draw", `text ${x},${y} '${label}'`);
        break;
      }
    }
  }
  args.push("jpeg:-");
  return args;
}

let lastScreenshot: { buffer: Buffer; path: string | null; format: "png" | "jpeg" } | null = null;

export function rememberScreenshot(
  buffer: Buffer, path: string | null, format: "png" | "jpeg"
): void {
  lastScreenshot = { buffer, path, format };
}

export function lastScreenshotInfo(): { path: string | null; format: "png" | "jpeg" | null; bytes: number } {
  return {
    path: lastScreenshot?.path ?? null,
    format: lastScreenshot?.format ?? null,
    bytes: lastScreenshot?.buffer.length ?? 0,
  };
}

export function getLastScreenshot(): Buffer | null {
  return lastScreenshot?.buffer ?? null;
}

/** Timestamped default filename; collisions within one second get a suffix. */
export function captureFilename(prefix: "shot" | "rec" | "rec-trim", extension: string, now = Date.now()): string {
  const date = new Date(now);
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
    "-",
    String(date.getHours()).padStart(2, "0"),
    String(date.getMinutes()).padStart(2, "0"),
    String(date.getSeconds()).padStart(2, "0"),
  ].join("");
  return `${prefix}-${stamp}.${extension}`;
}
