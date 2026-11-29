/**
 * v4 layer 1.2: segment local recordings into strokes and build corpus.json.
 * Pure helpers are exported for deterministic tests; main() only reads the
 * local raw JSONL and writes local corpus/persona files.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CORPUS_FILE, MOUSE_RAW_FILE, PERSONA_DATA_FILE } from "../src/config.js";
import type { CorpusPoint, MotionCorpus, MotionStroke } from "../src/motion-data.js";
import type { RawEvent, RawMove } from "../src/raw-mouse.js";

export interface Segment { moves: RawMove[]; click?: { t: number; x: number; y: number } }

/** Split at stops (speed <5% of peak for >=60ms) and before a click. */
export function segmentStrokes(events: RawEvent[]): Segment[] {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const out: Segment[] = [];
  let moves: RawMove[] = [];
  let click: Segment["click"];
  let peak = 0;
  let slowSince: number | null = null;
  let lastT: number | null = null;

  const flush = () => {
    if (moves.length >= 2) out.push({ moves, click });
    moves = [];
    click = undefined;
    peak = 0;
    slowSince = null;
    lastT = null;
  };

  for (const event of sorted) {
    if (event.type === "move") {
      const dt = lastT === null ? 16 : Math.max(1, (event.t - lastT) / 1000);
      const speed = Math.hypot(event.dx, event.dy) / dt;
      peak = Math.max(peak, speed);
      if (peak > 0.5 && speed < peak * 0.05) {
        if (slowSince === null) slowSince = event.t;
        else if (event.t - slowSince >= 60_000) {
          flush();
          moves.push(event);
          lastT = event.t;
          continue;
        }
      } else {
        slowSince = null;
      }
      moves.push(event);
      lastT = event.t;
    } else if (event.type === "down") {
      if (moves.length) click = { t: event.t, x: event.x, y: event.y };
      flush();
    }
  }
  flush();
  return out;
}

function resample(path: CorpusPoint[], count = 33): CorpusPoint[] {
  if (path.length < 2) return path;
  const result: CorpusPoint[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    let j = 1;
    while (j < path.length - 1 && path[j]!.t < t) j += 1;
    const a = path[j - 1]!;
    const b = path[j]!;
    const span = b.t - a.t || 1;
    const f = Math.min(1, Math.max(0, (t - a.t) / span));
    result.push({
      t,
      along: a.along + (b.along - a.along) * f,
      perp: a.perp + (b.perp - a.perp) * f,
    });
  }
  result[result.length - 1] = { t: 1, along: 1, perp: 0 };
  return result;
}

/** Per-stroke derived metrics plus a normalized (along, perp) path. */
export function strokeMetrics(segment: Segment, index: number): MotionStroke | null {
  const { moves, click } = segment;
  if (moves.length < 3) return null;
  const start = moves[0]!;
  const end = click ?? { x: moves[moves.length - 1]!.x, y: moves[moves.length - 1]!.y, t: moves[moves.length - 1]!.t };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 4) return null;
  const ux = dx / distance;
  const uy = dy / distance;
  const duration = Math.max(1, (end.t - start.t) / 1000);
  const speeds: number[] = [];
  const points: Array<CorpusPoint & { t: number; speed: number }> = [];
  for (const [i, move] of moves.entries()) {
    const dt = i ? Math.max(1, (move.t - moves[i - 1]!.t) / 1000) : 16;
    const speed = Math.hypot(move.dx, move.dy) / dt;
    speeds.push(speed);
    points.push({
      t: Math.min(1, Math.max(0, (move.t - start.t) / 1000 / duration)),
      along: ((move.x - start.x) * ux + (move.y - start.y) * uy) / distance,
      perp: (-(move.x - start.x) * uy + (move.y - start.y) * ux) / distance,
      speed,
    });
  }
  const peak = Math.max(...speeds);
  const peakIndex = speeds.indexOf(peak);
  const subMoves = speeds.reduce((count, speed, i) => {
    if (i === 0 || i === speeds.length - 1) return count;
    return speed > peak * 0.2 && speed > speeds[i - 1]! && speed >= speeds[i + 1]! ? count + 1 : count;
  }, 0);
  const overshootPx = (Math.max(...points.map((p) => p.along)) - 1) * distance;
  const last = points[points.length - 1]!;
  const settleErrorPx = click
    ? Math.hypot(end.x - moves[moves.length - 1]!.x, end.y - moves[moves.length - 1]!.y)
    : Math.hypot(1 - last.along, last.perp) * distance;
  const maxPerpRatio = Math.max(...points.map((p) => Math.abs(p.perp)));
  let jerkSq = 0;
  let jerkCount = 0;
  for (let i = 3; i < speeds.length; i++) {
    const a = (speeds[i]! - speeds[i - 1]!) / Math.max(1, (moves[i]!.t - moves[i - 1]!.t) / 1000);
    const prev = (speeds[i - 1]! - speeds[i - 2]!) / Math.max(1, (moves[i - 1]!.t - moves[i - 2]!.t) / 1000);
    const jerk = ((a - prev) / Math.max(1, (moves[i]!.t - moves[i - 3]!.t) / 1000)) * 1000;
    if (Number.isFinite(jerk)) { jerkSq += jerk * jerk; jerkCount += 1; }
  }
  return {
    id: `stroke-${index + 1}`,
    durationMs: Math.round(duration),
    distancePx: Math.round(distance),
    angleDeg: Math.round(Math.atan2(dy, dx) * 180 / Math.PI),
    targetRadiusPx: click ? 12 : 24,
    endpointClick: !!click,
    peakAt: peakIndex / Math.max(1, speeds.length - 1),
    subMoves,
    overshootPx: Math.round(overshootPx),
    settleErrorPx: Math.round(settleErrorPx),
    maxPerpRatio: Number(maxPerpRatio.toFixed(4)),
    jerkRms: jerkCount ? Number(Math.sqrt(jerkSq / jerkCount).toFixed(2)) : 0,
    path: resample(points),
  };
}

/** Linear regression MT = a + b * log2(D / W + 1), with R². */
export function fittsRegression(strokes: MotionStroke[]): { a: number; b: number; r2: number } {
  const usable = strokes.filter((s) => s.distancePx > 0 && s.durationMs > 0);
  if (usable.length < 2) return { a: 250, b: 110, r2: 0 };
  const xs = usable.map((s) => Math.log2(s.distancePx / Math.max(8, s.targetRadiusPx * 2) + 1));
  const ys = usable.map((s) => s.durationMs);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const sxx = xs.reduce((sum, x) => sum + (x - mx) ** 2, 0);
  if (sxx <= 0) return { a: Math.round(my), b: 0, r2: 0 };
  const b = xs.reduce((sum, x, i) => sum + (x - mx) * (ys[i]! - my), 0) / sxx;
  const a = my - b * mx;
  const ssRes = ys.reduce((sum, y, i) => sum + (y - (a + b * xs[i]!)) ** 2, 0);
  const ssTot = ys.reduce((sum, y) => sum + (y - my) ** 2, 0);
  const r2 = ssTot ? 1 - ssRes / ssTot : 0;
  return { a: Math.round(a), b: Math.round(b), r2: Number(r2.toFixed(4)) };
}

/** Residual RMS and a small spectrum estimate from perpendicular samples. */
export function tremorStats(strokes: MotionStroke[]): { rmsPx: number; spectrum: Array<[number, number]> } {
  const residuals: number[] = [];
  for (const stroke of strokes) {
    const values = stroke.path.map((p) => p.perp * stroke.distancePx);
    for (let i = 2; i < values.length - 2; i++) {
      const mean = (values[i - 2]! + values[i - 1]! + values[i]! + values[i + 1]! + values[i + 2]!) / 5;
      residuals.push(values[i]! - mean);
    }
  }
  const rmsPx = residuals.length
    ? Math.sqrt(residuals.reduce((sum, v) => sum + v * v, 0) / residuals.length)
    : 1;
  const freqs = [4, 6, 8, 10, 12];
  const spectrum = freqs.map((freq) => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < residuals.length; i++) {
      const angle = 2 * Math.PI * freq * (i / 125);
      re += residuals[i]! * Math.cos(angle);
      im -= residuals[i]! * Math.sin(angle);
    }
    const amp = residuals.length ? 2 * Math.hypot(re, im) / residuals.length : 0;
    return [freq, Number(amp.toFixed(3))] as [number, number];
  });
  return { rmsPx: Number(rmsPx.toFixed(2)), spectrum };
}

function loadRaw(): RawEvent[] {
  const events: RawEvent[] = [];
  for (const line of readFileSync(MOUSE_RAW_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as RawEvent;
      if (parsed && typeof parsed.t === "number" && typeof parsed.type === "string") events.push(parsed);
    } catch {
      // Ignore a partially written final line.
    }
  }
  return events;
}

function main(): void {
  const events = loadRaw();
  const strokes = segmentStrokes(events)
    .map((segment, index) => strokeMetrics(segment, index))
    .filter((s): s is MotionStroke => s !== null);
  const corpus: MotionCorpus = {
    version: 1,
    createdAt: new Date().toISOString(),
    strokes,
    fitts: fittsRegression(strokes),
    tremor: tremorStats(strokes),
  };
  writeFileSync(CORPUS_FILE, `${JSON.stringify(corpus)}\n`, "utf8");
  writeFileSync(PERSONA_DATA_FILE, `${JSON.stringify({
    fitts: corpus.fitts, tremor: corpus.tremor, strokes: strokes.length,
  }, null, 2)}\n`, "utf8");
  console.log(`Wrote ${CORPUS_FILE} (${strokes.length} strokes) and ${PERSONA_DATA_FILE}.`);
  console.log(`Fitts: a=${corpus.fitts.a} b=${corpus.fitts.b} R²=${corpus.fitts.r2}; tremor RMS=${corpus.tremor.rmsPx}px`);
  if (strokes.length < 300) console.warn("Fewer than 300 strokes; v4 will still work but v3 fallback is more reliable.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
