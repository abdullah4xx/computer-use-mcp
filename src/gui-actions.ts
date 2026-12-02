/** Pure calculations for GUI action tools. Nothing here touches the desktop. */
import type { Region } from "./capture.js";

export interface Point { x: number; y: number }

export type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const EDGE_ALIASES: Record<string, ResizeEdge> = {
  top: "n", bottom: "s", left: "w", right: "e",
  top_left: "nw", top_right: "ne", bottom_left: "sw", bottom_right: "se",
};

export function normalizeEdge(edge: string): ResizeEdge {
  const key = edge.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const normalized = EDGE_ALIASES[key] ?? key;
  if (!/^[nsew]{1,2}$/.test(normalized) || normalized[0] === normalized[1]) {
    throw new Error(`Unsupported resize edge: ${edge}`);
  }
  return normalized as ResizeEdge;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Value is 0 at left/bottom and 1 at right/top. */
export function sliderPoint(region: Region, value: number, orientation: "horizontal" | "vertical"): Point {
  const v = clamp(value, 0, 1);
  if (orientation === "vertical") {
    return {
      x: Math.round(region.x + region.width / 2),
      y: Math.round(region.y + (1 - v) * region.height),
    };
  }
  return {
    x: Math.round(region.x + v * region.width),
    y: Math.round(region.y + region.height / 2),
  };
}

export interface ResizePlan {
  from: Point;
  to: Point;
  region: Region;
  dx: number;
  dy: number;
}

/**
 * Drag one window side/corner to a target width/height. `maxWidth` is supplied
 * by the caller; the server itself imposes no window-size cap.
 */
export function resizePlan(
  region: Region, edgeInput: string, targetWidth: number, targetHeight: number, maxWidth: number
): ResizePlan {
  const edge = normalizeEdge(edgeInput);
  if (!/^[nsew]{1,2}$/.test(edge) || edge[0] === edge[1]) {
    throw new Error(`Unsupported resize edge: ${edgeInput}`);
  }
  const north = edge.includes("n");
  const south = edge.includes("s");
  const east = edge.includes("e");
  const west = edge.includes("w");
  const width = Math.round(clamp(targetWidth, 160, Math.max(160, maxWidth)));
  const height = Math.round(clamp(targetHeight, 120, Math.max(120, region.height * 2)));
  const from: Point = {
    x: Math.round(region.x + (east ? region.width : west ? 0 : region.width / 2)),
    y: Math.round(region.y + (south ? region.height : north ? 0 : region.height / 2)),
  };
  const dx = east ? width - region.width : west ? region.width - width : 0;
  const dy = south ? height - region.height : north ? region.height - height : 0;
  const to: Point = { x: from.x + dx, y: from.y + dy };
  return {
    from, to, dx, dy,
    region: {
      x: region.x - (west ? dx : 0),
      y: region.y - (north ? dy : 0),
      width: east || west ? width : region.width,
      height: north || south ? height : region.height,
    },
  };
}

/** Consecutive point pairs; zero-length segments are discarded. */
export function pathSegments(points: Point[]): Array<[Point, Point]> {
  if (points.length < 2) throw new Error("A path needs at least two points.");
  const segments: Array<[Point, Point]> = [];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!;
    const to = points[i]!;
    if (from.x === to.x && from.y === to.y) continue;
    segments.push([from, to]);
  }
  if (!segments.length) throw new Error("Every path point is identical; nothing to draw.");
  return segments;
}

/** Crop a verification region around a click/window without leaving the screen. */
export function verificationRegion(center: Point, region: Region, size: number): Region {
  const side = Math.max(32, Math.min(800, Math.round(size)));
  const x = clamp(Math.round(center.x - side / 2), region.x, Math.max(region.x, region.x + region.width - side));
  const y = clamp(Math.round(center.y - side / 2), region.y, Math.max(region.y, region.y + region.height - side));
  return { x, y, width: Math.min(side, region.width), height: Math.min(side, region.height) };
}

export function percent(value: number): string {
  return `${Math.round(clamp(value, 0, 1) * 100)}%`;
}
