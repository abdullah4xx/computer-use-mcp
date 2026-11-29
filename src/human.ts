/**
 * Pure helpers for the human-like input mode. No I/O happens here: callers
 * translate the returned points and delays into wlinput/wlkey commands.
 *
 * Phase 5-v3: every planner is deterministic and driven by an explicit RNG.
 * The exported short helpers are compatibility wrappers with fixed seeds so
 * existing callers and tests keep working without live-device randomness.
 *
 * Attribution for the optional "curved" model (see NOTICE):
 *   trycua/cua, cua-cursor-motion — Copyright (c) 2025 Cua AI, Inc., MIT.
 *   ChrisdeWolf/bezier-mouse-js — Copyright (c) 2023 Chris deWolf, MIT.
 * Reimplemented here in TypeScript: tapered jitter, no renderer, no driver.
 */

import { HUMAN_MAX_TOTAL_MS, HUMAN_PATH_MODEL, HUMAN_PASTE_THRESHOLD, HUMAN_SEED } from "./config.js";
import type { CorpusPoint, MotionCorpus } from "./motion-data.js";
import {
  PERSONAS, Rng, type Persona,
} from "./persona.js";
import type { PersonalTypingStats, TimingStats, TypingModel } from "./typing-data.js";

export interface HumanPoint {
  x: number;
  y: number;
  /** Milliseconds to wait before moving to this point. Zero for the first point. */
  dtMs: number;
}

interface Vec {
  x: number;
  y: number;
}

export type PathModel = "sigma" | "minjerk" | "curved";

export interface MoveOptions {
  rng?: Rng;
  persona?: Persona;
  /** Session pace multiplier (AR(1) value from persona.ts). */
  factor?: number;
  /** Target radius in px; small targets slow the final approach. */
  targetRadius?: number;
  pathModel?: PathModel;
  /** High-frequency micro tremor; on by default for the sigma model. */
  tremor?: boolean;
  /** Curved model: peak sideways bend as a fraction of the chord. */
  arcRatio?: number;
  /** Curved model: jitter amplitude in px at the middle of the path. */
  jitterPx?: number;
  /** Skip duration planning and use this exact budget instead. */
  durationMs?: number;
  /** v4: real-data corpus; when absent or too distant, v3 is used. */
  corpus?: MotionCorpus | null;
  /** Pointer-space bounds used by v4 path clamping. */
  bounds?: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface MovePlan {
  points: HumanPoint[];
  durationMs: number;
  steps: number;
  corrections: number;
  overshootPx: number;
  arcPx: number;
  pathModel: PathModel;
  /** Which model produced this plan. */
  source?: "v3-fallback" | "v4-corpus";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function minJerk(t: number): number {
  return 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
}

function bezier(a: number, b: number, c: number, d: number, t: number): number {
  const mt = 1 - t;
  return mt ** 3 * a + 3 * mt ** 2 * t * b + 3 * mt * t ** 2 * c + t ** 3 * d;
}

/**
 * Strictly increasing integer times from 0 to total. Irregular sampling models
 * the fact that human cursor updates are not evenly spaced in time.
 */
function timeline(steps: number, total: number, rng: Rng, irregular: boolean): number[] {
  const count = Math.max(1, Math.min(steps, Math.max(1, total - 1)));
  const weights = Array.from({ length: count }, () => irregular ? Math.exp(rng.normal() * 0.22) : 1);
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const times = [0];
  let acc = 0;
  for (let i = 0; i < count; i++) {
    acc += weights[i]! / sum;
    times.push(Math.round(acc * total));
  }
  for (let i = 1; i < times.length; i++) times[i] = Math.max(times[i]!, times[i - 1]! + 1);
  times[times.length - 1] = total;
  for (let i = times.length - 2; i >= 1; i--) {
    if (times[i]! >= times[i + 1]!) times[i] = times[i + 1]! - 1;
  }
  return times;
}

/** Fitts-law duration with a lognormal spread for the sigma model. */
export function planDuration(distancePx: number, opts: MoveOptions = {}): number {
  const persona = opts.persona ?? PERSONAS.average;
  const rng = opts.rng ?? new Rng(HUMAN_SEED);
  const radius = Math.max(4, opts.targetRadius ?? 40);
  const distance = Math.max(0, distancePx);
  const model = opts.pathModel ?? HUMAN_PATH_MODEL;
  if (model === "minjerk") {
    const fitts = 150 + 120 * Math.log2(distance / 20 + 1);
    const base = clamp(fitts, 150, 1200);
    return Math.round(base * rng.range(0.85, 1.15));
  }
  const id = Math.log2(distance / radius + 1);
  const base = clamp(140 + 110 * id, 120, 2600);
  const pace = clamp((opts.factor ?? 1) + persona.fatigueRate * 0.25, 0.7, 1.6);
  const sigma = clamp(persona.sigma * 0.7, 0.05, 0.5);
  const noisy = base * pace * Math.exp(-sigma * sigma / 2 + sigma * rng.normal());
  return Math.round(clamp(noisy, 90, 3000));
}

// ---------------------------------------------------------------------------
// v4: retrieval + transform from a real local recording
// ---------------------------------------------------------------------------

function angleSector(deg: number): number {
  return Math.floor((((deg % 360) + 360) % 360) / 45);
}

function angleDelta(a: number, b: number): number {
  return (((a - b + 540) % 360) - 180);
}

function sampleCorpusPath(path: CorpusPoint[], t: number): { along: number; perp: number } {
  if (path.length === 0) return { along: t, perp: 0 };
  let i = 1;
  while (i < path.length - 1 && path[i]!.t < t) i += 1;
  const a = path[i - 1]!;
  const b = path[i]!;
  const span = b.t - a.t || 1;
  const f = clamp((t - a.t) / span, 0, 1);
  return { along: a.along + (b.along - a.along) * f, perp: a.perp + (b.perp - a.perp) * f };
}

function weightedPick<T>(items: readonly T[], weights: readonly number[], rng: Rng): T {
  const total = weights.reduce((sum, w) => sum + Math.max(1e-6, w), 0);
  let target = rng.next() * total;
  for (let i = 0; i < items.length; i++) {
    target -= Math.max(1e-6, weights[i]!);
    if (target <= 0) return items[i]!;
  }
  return items[items.length - 1]!;
}

/** Round, clamp, merge duplicates and enforce v3/5.2 step/speed limits. */
function enforceMoveLimits(
  points: HumanPoint[], bounds?: MoveOptions["bounds"]
): HumanPoint[] {
  const out: HumanPoint[] = [];
  let elapsed = 0;
  let previousTime = 0;
  for (const point of points) {
    elapsed += point.dtMs;
    let x = Math.round(point.x);
    let y = Math.round(point.y);
    if (bounds) {
      x = Math.round(clamp(x, bounds.minX, bounds.maxX));
      y = Math.round(clamp(y, bounds.minY, bounds.maxY));
    }
    if (out.length === 0) {
      out.push({ x, y, dtMs: 0 });
      continue;
    }
    const prev = out[out.length - 1]!;
    const span = Math.max(1, elapsed - previousTime);
    const distance = Math.hypot(x - prev.x, y - prev.y);
    const parts = Math.max(
      1,
      Math.ceil(distance / 45),
      Math.ceil(distance / Math.max(1, (4500 * span) / 1000))
    );
    for (let i = 1; i <= parts; i++) {
      const f = i / parts;
      out.push({
        x: Math.round(prev.x + (x - prev.x) * f),
        y: Math.round(prev.y + (y - prev.y) * f),
        dtMs: i === parts ? span : Math.max(1, Math.floor(span / parts)),
      });
    }
    previousTime = elapsed;
  }
  // Merge equal rounded positions without creating a zero-delay `at`.
  const merged: HumanPoint[] = [];
  for (const point of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.x === point.x && prev.y === point.y) prev.dtMs += point.dtMs;
    else merged.push({ ...point });
  }
  return merged;
}

/** v4 plan; returns null when no recorded stroke is close enough. */
function planMoveFromCorpus(
  from: Vec, to: Vec, opts: MoveOptions, rng: Rng, persona: Persona, radius: number
): MovePlan | null {
  const corpus = opts.corpus;
  if (!corpus || corpus.strokes.length === 0) return null;
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const angle = Math.atan2(to.y - from.y, to.x - from.x) * 180 / Math.PI;
  const sector = angleSector(angle);
  const ranked = corpus.strokes.map((stroke) => {
    const d = Math.abs(Math.log(Math.max(1, stroke.distancePx) / Math.max(1, distance)));
    const a = Math.abs(angleDelta(angle, stroke.angleDeg)) / 45;
    const w = Math.abs(Math.log(Math.max(4, stroke.targetRadiusPx) / radius));
    return { stroke, score: d * 1.6 + a * 0.7 + w * 0.5 };
  }).filter((item) => item.score <= 2.5).sort((a, b) => a.score - b.score).slice(0, 5);
  if (ranked.length < 2) return null;

  const first = weightedPick(ranked, ranked.map((r) => 1 / (1 + r.score)), rng);
  const second = weightedPick(
    ranked.filter((r) => r !== first),
    ranked.filter((r) => r !== first).map((r) => 1 / (1 + r.score)),
    rng
  );
  const blend = rng.range(0.3, 0.7);
  const alongScale = distance / Math.max(1, first.stroke.distancePx);
  const reverse = Math.abs(angleDelta(angle, first.stroke.angleDeg)) > 90;
  const perpScale = clamp(alongScale, 0.5, 2) * (reverse ? persona.handedness : 1);
  const ux = (to.x - from.x) / Math.max(1, distance);
  const uy = (to.y - from.y) / Math.max(1, distance);
  const px = -uy;
  const py = ux;

  const width = Math.max(8, radius * 2);
  const id = Math.log2(distance / width + 1);
  const fitts = clamp(corpus.fitts.a + corpus.fitts.b * id, 140, 1600);
  const pace = clamp(opts.factor ?? 1, 0.75, 1.4);
  const durationMs = Math.max(1, Math.round(opts.durationMs ?? clamp(
    fitts * pace * rng.lognormal(0, persona.sigma * 0.5), 140, 1600
  )));

  const stepCount = clamp(Math.ceil(distance / 12) + 2, 8, 90);
  const times = timeline(stepCount, durationMs, rng, true);
  const tremorRms = corpus.tremor.rmsPx > 0 ? corpus.tremor.rmsPx : persona.tremorRmsPx;
  const points: HumanPoint[] = times.map((ms, index) => {
    const nt = ms / Math.max(1, durationMs);
    const a = sampleCorpusPath(first.stroke.path, nt);
    const b = sampleCorpusPath(second.stroke.path, nt);
    const along = blend * a.along + (1 - blend) * b.along;
    const perp = (blend * a.perp + (1 - blend) * b.perp) * perpScale;
    const noise = opts.tremor === false ? 0 : rng.normal() * tremorRms;
    return {
      x: Math.round(from.x + ux * distance * along + px * (distance * perp + noise)),
      y: Math.round(from.y + uy * distance * along + py * (distance * perp + noise)),
      dtMs: index === 0 ? 0 : ms - times[index - 1]!,
    };
  });
  const final = points[points.length - 1]!;
  final.x = Math.round(to.x);
  final.y = Math.round(to.y);
  const limited = enforceMoveLimits(points, opts.bounds);
  const last = limited[limited.length - 1]!;
  last.x = Math.round(to.x);
  last.y = Math.round(to.y);

  return {
    points: limited,
    durationMs,
    steps: limited.length,
    corrections: first.stroke.subMoves,
    overshootPx: first.stroke.overshootPx * alongScale,
    arcPx: first.stroke.maxPerpRatio * distance,
    pathModel: opts.pathModel ?? HUMAN_PATH_MODEL,
    source: "v4-corpus",
  };
}

/**
 * Curved model: a deterministic cubic Bezier with small perpendicular jitter.
 * The jitter envelope is sin(pi*t)^2, so it is exactly zero at both endpoints
 * and never moves the click target. Duration still comes from planDuration().
 */
function planCurvedMove(
  from: Vec, to: Vec, opts: MoveOptions, rng: Rng, persona: Persona,
  distance: number, durationMs: number
): MovePlan {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const ux = dx / Math.max(1, distance);
  const uy = dy / Math.max(1, distance);
  const px = -uy;
  const py = ux;
  const arcRatio = clamp(
    opts.arcRatio ?? Math.abs(persona.arcBias) + rng.range(0.06, 0.14), 0.02, 0.35
  );
  const bend = distance * arcRatio * (rng.bool() ? 1 : -1);
  const c1 = {
    x: from.x + dx * 0.28 + px * bend * 0.75,
    y: from.y + dy * 0.28 + py * bend * 0.75,
  };
  const c2 = {
    x: from.x + dx * 0.72 + px * bend,
    y: from.y + dy * 0.72 + py * bend,
  };
  const steps = clamp(Math.ceil(distance / 8) + 3, 10, 80);
  const times = timeline(steps, durationMs, rng, true);
  const jitterPx = opts.jitterPx ?? clamp(persona.tremorRmsPx * 2.5, 1, 5);
  let smoothNoise = 0;
  const points: HumanPoint[] = times.map((ms, index) => {
    const t = clamp(ms / Math.max(1, durationMs), 0, 1);
    const envelope = Math.sin(Math.PI * t) ** 2;
    smoothNoise = smoothNoise * 0.6 + rng.normal() * 0.4;
    const offset = opts.tremor === false ? 0 : smoothNoise * jitterPx * envelope;
    return {
      x: Math.round(bezier(from.x, c1.x, c2.x, to.x, t) + px * offset),
      y: Math.round(bezier(from.y, c1.y, c2.y, to.y, t) + py * offset),
      dtMs: index === 0 ? 0 : ms - times[index - 1]!,
    };
  });
  points[0] = { x: Math.round(from.x), y: Math.round(from.y), dtMs: 0 };
  const last = points[points.length - 1]!;
  last.x = Math.round(to.x);
  last.y = Math.round(to.y);
  const limited = enforceMoveLimits(points, opts.bounds);
  const final = limited[limited.length - 1]!;
  final.x = Math.round(to.x);
  final.y = Math.round(to.y);
  return {
    points: limited,
    durationMs,
    steps: limited.length,
    corrections: 0,
    overshootPx: 0,
    arcPx: Math.abs(bend),
    pathModel: "curved",
    source: "v3-fallback",
  };
}

/**
 * Public curved-motion entry point used by cursor.ts when the optional
 * `pathModel:"curved"` is selected. It owns duration planning via planDuration().
 */
export function planCurvedMotion(from: Vec, to: Vec, opts: MoveOptions = {}): MovePlan {
  const persona = opts.persona ?? PERSONAS.average;
  const rng = (opts.rng ?? new Rng(HUMAN_SEED)).fork(0x43555256);
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const durationMs = Math.max(1, Math.round(opts.durationMs ?? planDuration(distance, {
    ...opts, rng, persona,
  })));
  return planCurvedMove(from, to, { ...opts, pathModel: "curved" }, rng, persona, distance, durationMs);
}

/**
 * Full human mouse plan: Fitts/lognormal duration, arced Bezier motion,
 * distance-dependent overshoot, overlapping corrective sub-moves, tremor and
 * irregular sampling. Pure: identical options always give identical points.
 */
export function planMove(from: Vec, to: Vec, opts: MoveOptions = {}): MovePlan {
  const persona = opts.persona ?? PERSONAS.average;
  const rng = (opts.rng ?? new Rng(HUMAN_SEED)).fork(0x4d4f56);
  const model = opts.pathModel ?? HUMAN_PATH_MODEL;
  const radius = Math.max(4, opts.targetRadius ?? 40);
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const durationMs = Math.max(1, Math.round(opts.durationMs ?? planDuration(distance, {
    ...opts, rng, persona,
  })));
  const result: MovePlan = {
    points: [], durationMs, steps: 0, corrections: 0,
    overshootPx: 0, arcPx: 0, pathModel: model, source: "v3-fallback",
  };
  if (model === "curved" && distance >= 5) {
    return planCurvedMove(from, to, opts, rng, persona, distance, durationMs);
  }
  if (distance >= 5 && opts.corpus && model !== "minjerk") {
    const fromCorpus = planMoveFromCorpus(from, to, opts, rng, persona, radius);
    if (fromCorpus) return fromCorpus;
  }
  if (distance < 5) {
    result.points = [{ x: Math.round(to.x), y: Math.round(to.y), dtMs: durationMs }];
    result.steps = 1;
    return result;
  }

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const ux = dx / distance;
  const uy = dy / distance;
  const px = -uy;
  const py = ux;

  const smallTarget = radius <= 16;
  const overshootScale = persona.overshootScale * (smallTarget ? 0.45 : 1) * (model === "minjerk" ? 0.6 : 1);
  const sign = rng.bool(smallTarget ? 0.9 : 0.78) ? 1 : -0.6;
  result.overshootPx = model === "minjerk"
    ? distance * rng.range(0.03, 0.08)
    : clamp(distance * overshootScale * rng.lognormal(0, 0.35), 0, distance * 0.35) * sign;
  const beyond: Vec = {
    x: to.x + ux * result.overshootPx,
    y: to.y + uy * result.overshootPx,
  };

  const arcPx = model === "minjerk"
    ? distance * rng.range(0.05, 0.15) * (rng.bool() ? 1 : -1)
    : distance * (persona.arcBias + rng.range(-0.06, 0.06));
  result.arcPx = arcPx;
  const c1: Vec = { x: from.x + dx * 0.33 + px * arcPx, y: from.y + dy * 0.33 + py * arcPx };
  const c2: Vec = { x: from.x + dx * 0.67 - px * arcPx * 0.55, y: from.y + dy * 0.67 - py * arcPx * 0.55 };

  const corrections = model === "minjerk" ? (distance > 300 ? 1 : 0)
    : (distance > 220 || smallTarget ? (rng.bool(0.3) ? 2 : 1) : 0);
  result.corrections = corrections;
  const correctionMs = corrections > 0
    ? clamp(Math.round(durationMs * (smallTarget ? 0.22 : 0.14)), 60, Math.max(60, Math.floor(durationMs * 0.4)))
    : 0;
  // The corrective sub-move starts before the primary move's nominal end, so
  // the two overlap instead of looking like two disconnected gestures.
  const mainMs = Math.max(1, durationMs - Math.round(correctionMs * 0.55));

  const sampleCount = (spanMs: number, spanDistance: number): number => {
    const density = smallTarget ? 9 : 12;
    return clamp(
      Math.max(2, Math.ceil(spanMs / 9), Math.ceil(spanDistance / density)),
      2, 120
    );
  };

  const mainSteps = sampleCount(mainMs, distance);
  const mainTimes = timeline(mainSteps, mainMs, rng, model === "sigma");
  const phase = rng.range(0, 2 * Math.PI);
  const tremorOn = opts.tremor ?? model === "sigma";
  const tremorAmp = 0.7 + persona.tremorFreqHz * 0.08;

  const pointAt = (segmentFrom: Vec, segmentTo: Vec, control1: Vec, control2: Vec, t: number, atMs: number): HumanPoint => {
    const s = minJerk(t);
    let x = bezier(segmentFrom.x, control1.x, control2.x, segmentTo.x, s);
    let y = bezier(segmentFrom.y, control1.y, control2.y, segmentTo.y, s);
    if (tremorOn) {
      const wave = Math.sin(2 * Math.PI * persona.tremorFreqHz * (atMs / 1000) + phase);
      x += px * wave * tremorAmp;
      y += py * wave * tremorAmp;
    }
    return { x: Math.round(x), y: Math.round(y), dtMs: 0 };
  };

  const points: HumanPoint[] = [];
  for (let i = 0; i < mainTimes.length; i++) {
    const p = pointAt(from, beyond, c1, c2, i / mainSteps, mainTimes[i]!);
    p.dtMs = i === 0 ? 0 : mainTimes[i]! - mainTimes[i - 1]!;
    points.push(p);
  }

  if (corrections > 0) {
    const start = mainMs;
    const span = durationMs - start;
    const corrSteps = sampleCount(span, Math.max(1, Math.abs(result.overshootPx)));
    const corrTimes = timeline(corrSteps, span, rng, model === "sigma").map((t) => start + t);
    const c3: Vec = {
      x: beyond.x + (to.x - beyond.x) * 0.45 + px * arcPx * 0.08,
      y: beyond.y + (to.y - beyond.y) * 0.45 + py * arcPx * 0.08,
    };
    const c4: Vec = {
      x: beyond.x + (to.x - beyond.x) * 0.8 - px * arcPx * 0.03,
      y: beyond.y + (to.y - beyond.y) * 0.8 - py * arcPx * 0.03,
    };
    for (let i = 1; i < corrTimes.length; i++) {
      const t = (corrTimes[i]! - start) / span;
      const p = pointAt(beyond, to, c3, c4, t, corrTimes[i]!);
      p.dtMs = corrTimes[i]! - corrTimes[i - 1]!;
      points.push(p);
    }
  }

  // Small targets get a very short settle pause before the final exact point.
  // Split the previous delay into two positive parts so no `at` is duplicated.
  if (smallTarget && points.length >= 2 && points[points.length - 1]!.dtMs >= 2) {
    const last = points[points.length - 1]!;
    const settle = Math.min(20, last.dtMs - 1);
    last.dtMs -= settle;
    points.push({ x: Math.round(to.x), y: Math.round(to.y), dtMs: settle });
  }

  const final = points[points.length - 1]!;
  final.x = Math.round(to.x);
  final.y = Math.round(to.y);
  // Keep the exact duration while guaranteeing every delay after the first is
  // positive; absolute `at` times must be strictly increasing.
  let remaining = durationMs - points.reduce((sum, p) => sum + p.dtMs, 0);
  for (let i = points.length - 1; i >= 1 && remaining !== 0; i--) {
    const point = points[i]!;
    if (remaining > 0) {
      point.dtMs += remaining;
      remaining = 0;
    } else {
      const cut = Math.min(-remaining, point.dtMs - 1);
      point.dtMs -= cut;
      remaining += cut;
    }
  }
  result.points = points;
  result.steps = points.length;
  return result;
}

/** Compatibility wrapper: deterministic Fitts duration via planMove. */
export function humanDurationMs(distancePx: number): number {
  return planMove(
    { x: 0, y: 0 },
    { x: Math.max(0, distancePx), y: 0 },
    { rng: new Rng(HUMAN_SEED), persona: PERSONAS.average, pathModel: "minjerk", tremor: false }
  ).durationMs;
}

/** Compatibility wrapper: eased Bezier path via planMove. */
export function humanPath(from: Vec, to: Vec, durationMs: number): HumanPoint[] {
  return planMove(from, to, {
    rng: new Rng(HUMAN_SEED ^ 0x9e3779b9), persona: PERSONAS.average,
    pathModel: "minjerk", tremor: false, durationMs,
  }).points;
}

// ---------------------------------------------------------------------------
// v4 layer 2: context-aware timing around the core gesture
// ---------------------------------------------------------------------------

/** F4: Shift and higher modifiers lead the main key by 25–60ms. */
export function modifierGapMs(rng: Rng): number {
  return rng.int(25, 60);
}

/** E1: Hick-Hyman choice reaction time; n<=1 needs no extra decision delay. */
export function hickReactionMs(choices: number, rng: Rng, persona: Persona): number {
  if (!Number.isFinite(choices) || choices <= 1) return 0;
  const n = clamp(Math.round(choices), 2, 64);
  const base = 200 + persona.hickB * Math.log2(n + 1);
  const noisy = base * rng.lognormal(0, 0.08);
  return clamp(Math.round(noisy), 200, 1500);
}

function clampPoint(
  point: HumanPoint, bounds?: { minX: number; minY: number; maxX: number; maxY: number }
): HumanPoint {
  if (!bounds) return point;
  return {
    x: Math.round(clamp(point.x, bounds.minX, bounds.maxX)),
    y: Math.round(clamp(point.y, bounds.minY, bounds.maxY)),
    dtMs: point.dtMs,
  };
}

/** E3: a 1–2px hover adjustment over 120–300ms that returns to the same point. */
export function hoverPoints(
  center: Vec, rng: Rng, bounds?: { minX: number; minY: number; maxX: number; maxY: number }
): HumanPoint[] {
  const duration = rng.int(120, 300);
  const first = Math.max(40, Math.floor(duration / 2));
  const dx = rng.int(-2, 2) || (rng.bool() ? 1 : -1);
  const dy = rng.int(-2, 2) || (rng.bool() ? 1 : -1);
  return [
    clampPoint({ x: center.x, y: center.y, dtMs: 0 }, bounds),
    clampPoint({ x: center.x + dx, y: center.y + dy, dtMs: first }, bounds),
    clampPoint({ x: center.x, y: center.y, dtMs: duration - first }, bounds),
  ];
}

/** E4: idle parking drift. 40% small jitter, 35% short arc, 25% slow settle. */
export function parkPoints(
  center: Vec, rng: Rng, bounds?: { minX: number; minY: number; maxX: number; maxY: number },
  enabled = true
): HumanPoint[] {
  if (!enabled) return [{ x: Math.round(center.x), y: Math.round(center.y), dtMs: 0 }];
  const duration = rng.int(400, 900);
  const pick = rng.next();
  const amplitude = pick < 0.4 ? rng.int(1, 3) : pick < 0.75 ? rng.int(3, 7) : rng.int(6, 12);
  const dx = rng.int(-amplitude, amplitude) || amplitude;
  const dy = rng.int(-amplitude, amplitude) || -amplitude;
  const first = Math.max(40, Math.round(duration * rng.range(0.35, 0.55)));
  const second = Math.max(first + 40, Math.round(duration * rng.range(0.65, 0.8)));
  const middle = pick < 0.4
    ? { x: center.x + dx, y: center.y + dy }
    : pick < 0.75
      ? { x: center.x + Math.round(dx * 0.6), y: center.y + Math.round(dy * 1.2) }
      : { x: center.x + dx, y: center.y + Math.round(dy * 0.4) };
  return [
    clampPoint({ x: center.x, y: center.y, dtMs: 0 }, bounds),
    clampPoint({ x: middle.x, y: middle.y, dtMs: first }, bounds),
    clampPoint({ x: center.x + Math.round(dx * 0.4), y: center.y + Math.round(dy * 0.5), dtMs: second - first }, bounds),
    clampPoint({ x: center.x, y: center.y, dtMs: duration - second }, bounds),
  ];
}

// ---------------------------------------------------------------------------
// v4 layer 3 F1: relative pointer planning with DPI/remainder and poll slots
// ---------------------------------------------------------------------------

export interface RelativeStep {
  /** Delay since the previous relative event. */
  dtMs: number;
  /** Relative motion sent to the virtual pointer, in compositor pixels. */
  dx: number;
  dy: number;
}

export interface RelativeOptions {
  dpi?: 800 | 1600;
  pollHz?: 125 | 500 | 1000;
  /** Closed-loop correction learned from measured pointer movement. */
  scale?: number;
  maxSteps?: number;
}

function pathPositionAt(points: HumanPoint[], ms: number): Vec {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1 || ms <= 0) return { x: points[0]!.x, y: points[0]!.y };
  let elapsed = 0;
  for (let i = 1; i < points.length; i++) {
    const previousElapsed = elapsed;
    elapsed += points[i]!.dtMs;
    if (ms <= elapsed || i === points.length - 1) {
      const span = Math.max(1, elapsed - previousElapsed);
      const f = clamp((ms - previousElapsed) / span, 0, 1);
      const a = points[i - 1]!;
      const b = points[i]!;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
  }
  const last = points[points.length - 1]!;
  return { x: last.x, y: last.y };
}

/**
 * Convert an absolute human path into poll-rate relative deltas. DPI is used
 * only for sub-pixel remainder quantization: the compositor still receives
 * pixel-space wl_fixed deltas, so this stays safe on Hyprland in absolute
 * fallback mode and can be calibrated by the F1 closed loop when enabled.
 */
export function planRelativeMotion(points: HumanPoint[], opts: RelativeOptions = {}): RelativeStep[] {
  if (points.length < 2) return [];
  const dpi = opts.dpi === 1600 ? 1600 : 800;
  const pollHz = opts.pollHz === 1000 ? 1000 : opts.pollHz === 500 ? 500 : 125;
  const interval = Math.max(1, Math.round(1000 / pollHz));
  const total = points.reduce((sum, point) => sum + point.dtMs, 0);
  if (total <= 0) return [];
  const maxSteps = Math.max(1, opts.maxSteps ?? 300);
  const slotCount = Math.min(maxSteps, Math.max(1, Math.ceil(total / interval)));
  const slotMs = Math.max(1, Math.ceil(total / slotCount));
  const scale = clamp(opts.scale ?? 1, 0.2, 5);
  const countsPerPixel = dpi / 96;
  let remainderX = 0;
  let remainderY = 0;
  let previousTime = 0;
  let previous = { x: points[0]!.x, y: points[0]!.y };
  let emitted = { ...previous };
  const steps: RelativeStep[] = [];

  for (let slot = 1; slot <= slotCount; slot++) {
    const at = Math.min(total, slot * slotMs);
    const target = pathPositionAt(points, at);
    const rawX = (target.x - previous.x) * scale * countsPerPixel + remainderX;
    const rawY = (target.y - previous.y) * scale * countsPerPixel + remainderY;
    const wholeX = Math.trunc(rawX);
    const wholeY = Math.trunc(rawY);
    remainderX = rawX - wholeX;
    remainderY = rawY - wholeY;
    const dx = wholeX / countsPerPixel;
    const dy = wholeY / countsPerPixel;
    emitted = { x: emitted.x + dx, y: emitted.y + dy };
    if (Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6) {
      steps.push({
        dtMs: at - previousTime,
        dx: Number(dx.toFixed(4)),
        dy: Number(dy.toFixed(4)),
      });
    }
    previousTime = at;
    previous = target;
  }

  // Quantization can leave a sub-pixel residue; fold it into the final event
  // so the last relative motion lands exactly on the requested endpoint.
  const final = points[points.length - 1]!;
  const residueX = final.x - emitted.x;
  const residueY = final.y - emitted.y;
  if (Math.abs(residueX) > 1e-6 || Math.abs(residueY) > 1e-6) {
    if (steps.length) {
      const last = steps[steps.length - 1]!;
      last.dx = Number((last.dx + residueX).toFixed(4));
      last.dy = Number((last.dy + residueY).toFixed(4));
    } else {
      steps.push({ dtMs: total, dx: Number(residueX.toFixed(4)), dy: Number(residueY.toFixed(4)) });
    }
  }
  return steps;
}

export interface ClickTimings {
  preMs: number;
  holdMs: number;
  doubleGapMs: number;
  postMs: number;
}

export function planClickTimings(rng: Rng, persona: Persona, choices = 1): ClickTimings {
  const pace = clamp(1 + (persona.typingSkill - 0.78) * 0.5, 0.75, 1.3);
  const decision = hickReactionMs(choices, rng, persona);
  return {
    preMs: decision || Math.round(rng.int(80, 250) * pace),
    holdMs: rng.int(50, 130),
    doubleGapMs: rng.int(70, 140),
    postMs: Math.round(rng.int(100, 300) * pace),
  };
}

export function clickTimings(): ClickTimings {
  return planClickTimings(new Rng(HUMAN_SEED ^ 0x11), PERSONAS.average);
}

/** One positive delay per character; longer pauses after spaces/punctuation/thought. */
export function typingDelaysMs(text: string): number[] {
  const rng = new Rng(HUMAN_SEED ^ 0x22);
  const chars = Array.from(text);
  let untilThink = rng.int(5, 12);
  return chars.map((ch, index) => {
    let delay = rng.int(55, 140);
    if (ch === " ") delay += rng.int(30, 80);
    if (`.,!?:;\n`.includes(ch)) delay += rng.int(120, 300);
    if (index > 0) {
      untilThink -= 1;
      if (untilThink <= 0) {
        delay += rng.int(200, 500);
        untilThink = rng.int(5, 12);
      }
    }
    return Math.round(delay);
  });
}

/** Gaps between single-notch scrolls. Length is amount - 1. */
export function scrollNotches(amount: number): number[] {
  const rng = new Rng(HUMAN_SEED ^ 0x33);
  const count = Math.max(0, Math.round(amount));
  const gaps: number[] = [];
  for (let i = 1; i < count; i++) gaps.push(rng.int(60, 140));
  return gaps;
}

export function scrollNotchesWith(rng: Rng): (amount: number) => number[] {
  return (amount: number) => {
    const count = Math.max(0, Math.round(amount));
    const gaps: number[] = [];
    for (let i = 1; i < count; i++) gaps.push(rng.int(60, 140));
    return gaps;
  };
}

// ---------------------------------------------------------------------------
// B1-B6: typing model
// ---------------------------------------------------------------------------

export type TypingHow = "auto" | "type" | "paste";

export interface TypingOptions {
  rng?: Rng;
  persona?: Persona;
  factor?: number;
  how?: TypingHow;
  pasteThreshold?: number;
  maxTotalMs?: number;
  /** B7: opt-in typos with guaranteed self-correction. */
  errors?: boolean;
  /** v4: Aalto-derived bigram/hold model. Without it the v3 planner is used. */
  typingModel?: TypingModel | null;
  /** v4: optional timing-only finger-class calibration. */
  personalTyping?: PersonalTypingStats | null;
}

export interface TypingStep {
  ch: string;
  delayMs: number;
  chunk: number;
  finger: "L" | "R" | null;
  isPause: boolean;
  /** Planned key-down duration from measured hold statistics. */
  holdMs?: number;
  /** True for a deliberate typo or its Backspace; never part of the final text. */
  isCorrection?: boolean;
  /** v4: this IKI used the bigram's rollover shortcut (4.1 metric only). */
  rollover?: boolean;
}

export interface TypingPlan {
  steps: TypingStep[];
  totalMs: number;
  action: "type" | "paste";
  chunks: number;
  /** Exactly the requested text after applying steps (corrections excluded). */
  output: string;
  pasteWords: string[];
  forcedPaste: boolean;
  /** Which model produced this plan. */
  source?: "v3-fallback" | "v4-aalto";
}

const QWERTY_ROWS = ["qwertyuiop", "asdfghjkl;", "zxcvbnm,./"];

function qwertyPosition(ch: string): [number, number] | null {
  const lower = ch.toLowerCase();
  for (let row = 0; row < QWERTY_ROWS.length; row++) {
    const col = QWERTY_ROWS[row]!.indexOf(lower);
    if (col >= 0) return [row, col];
  }
  if (/^[0-9]$/.test(ch)) return [0, Number(ch) - 1];
  if (ch === " ") return [0, 10];
  return null;
}

function qwertyNeighbor(ch: string, rng: Rng): string | null {
  const pos = qwertyPosition(ch);
  if (!pos) return null;
  const row = QWERTY_ROWS[pos[0]]!;
  const candidates = [row[pos[1] - 1], row[pos[1] + 1]].filter((c): c is string => !!c);
  return candidates.length ? rng.pick(candidates) : null;
}

function fingerFor(ch: string): "L" | "R" | null {
  const lower = ch.toLowerCase();
  if ("qwaszx".includes(lower)) return "L";
  if ("pl;.,/".includes(lower)) return "R";
  if ("ert".includes(lower)) return "L";
  if ("tyu".includes(lower)) return "R";
  if ("dfvc".includes(lower)) return "L";
  if ("ghjbnm".includes(lower)) return "R";
  return null;
}

// ---------------------------------------------------------------------------
// v4: Aalto bigram model. All helpers are pure; the same key always receives
// the same stable deviation, so a bigram keeps its character across sessions.
// ---------------------------------------------------------------------------

function stableNormal(key: string): number {
  let h1 = 2166136261;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ code, 2246822519) >>> 0;
  }
  const u = Math.max(1e-9, ((h1 >>> 0) + 1) / 4294967297);
  const v = Math.max(1e-9, ((h2 >>> 0) + 1) / 4294967297);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function v4BigramKey(previous: string | null, ch: string): string {
  if (!previous) return "";
  const norm = (value: string) => value === " " ? "sp" : value.toLowerCase();
  return norm(previous) + norm(ch);
}

function clampLogMs(value: number): number {
  return clamp(value, Math.log(30), Math.log(5000));
}

function v4Mu(stats: TimingStats | undefined, fallback: number): number {
  return stats && stats.n > 0 ? stats.mu : fallback;
}

function v4Sigma(stats: TimingStats | undefined): number {
  return stats && stats.n >= 10 ? clamp(stats.sigma, 0.08, 0.55) : 0.3;
}

function v4PauseBonus(stats: TimingStats | undefined, rng: Rng): number {
  if (!stats || stats.n < 10) return 0;
  const extra = rng.lognormal(stats.mu, clamp(stats.sigma, 0.08, 0.5)) - Math.exp(stats.mu);
  return clamp(Math.round(extra), 0, 400);
}

const FAST_BIGRAMS = new Set([
  "th", "he", "in", "er", "an", "re", "on", "at", "en", "nd", "ti", "es",
  "or", "te", "of", "ed", "is", "it", "al", "ar",
]);

function typeable(ch: string): boolean {
  return /^[\x20-\x7e\n\t]$/.test(ch);
}

function reconstruct(steps: TypingStep[]): string {
  let out = "";
  for (const step of steps) {
    if (step.isCorrection || step.ch === "\b") continue;
    out += step.ch;
  }
  return out;
}

/**
 * Pure typing plan. QWERTY travel distance, familiar bigrams, finger dwell,
 * thought pauses and Arabic/non-Latin word-paste fallback are all deterministic
 * for a given seed. When `errors` is set, typos are inserted and immediately
 * corrected so `output` still equals the requested text exactly.
 */
export function planTyping(text: string, opts: TypingOptions = {}): TypingPlan {
  const persona = opts.persona ?? PERSONAS.average;
  const rng = (opts.rng ?? new Rng(HUMAN_SEED)).fork(0x545950);
  const how = opts.how ?? "auto";
  const threshold = opts.pasteThreshold ?? HUMAN_PASTE_THRESHOLD;
  const maxTotalMs = opts.maxTotalMs ?? HUMAN_MAX_TOTAL_MS;
  const chars = Array.from(text);
  const skill = clamp(persona.typingSkill, 0.3, 0.98);
  const baseDelay = Math.round(150 - 85 * skill);
  const model = opts.typingModel ?? null;
  const personal = opts.personalTyping ?? null;
  const modelReady = !!model && Object.keys(model.bigrams).length > 0;
  const source = modelReady ? "v4-aalto" as const : "v3-fallback" as const;
  const globalMu = model ? v4Mu(model.overall, Math.log(140)) : Math.log(140);
  const wpmOffset = model ? Math.log(clamp(model.referenceWpm / persona.wpm, 0.6, 1.7)) : 0;
  const paceOffset = -Math.log(clamp(opts.factor ?? 1, 0.75, 1.4));
  let rhythm = 0;

  const steps: TypingStep[] = [];
  let chunk = 0;
  let untilThought = rng.int(6, 13);
  let previous: string | null = null;
  let previousFinger: "L" | "R" | null = null;
  let total = 0;

  const push = (step: Omit<TypingStep, "chunk">) => {
    const full: TypingStep = { ...step, chunk };
    steps.push(full);
    total += full.delayMs;
  };

  for (const ch of chars) {
    const pause = ch === " " || /[.,!?:;\n]/.test(ch);
    if (pause && previous !== null && previous !== " ") chunk += 1;
    const pos = qwertyPosition(ch);
    const finger = fingerFor(ch);
    let holdMs: number | undefined;
    let delay: number;
    let rolled = false;

    if (modelReady && model) {
      const key = v4BigramKey(previous, ch);
      const stats = key ? model.bigrams[key] : undefined;
      let mu = v4Mu(stats, globalMu)
        + persona.typingOffset + wpmOffset + paceOffset
        + stableNormal(`deviation:${key || "-"}`) * 0.08;
      rhythm = 0.75 * rhythm + rng.normal() * 0.05;
      mu += rhythm;
      if (personal && previousFinger && finger) {
        const pair = `${previousFinger}:${finger}`;
        const personalStats = personal.ikis[pair];
        if (personalStats && personalStats.n >= 10) {
          mu += clamp(personalStats.mu - globalMu, -0.25, 0.25) * 0.5;
        }
      }
      delay = clamp(Math.round(rng.lognormal(clampLogMs(mu), v4Sigma(stats))), 30, 2000);
      const roll = key ? model.rollover[key] : undefined;
      if (roll !== undefined && rng.next() < roll) {
        delay = Math.max(30, Math.round(delay * 0.75));
        rolled = true;
      }
      if (ch === " ") delay += v4PauseBonus(model.wordPauses, rng);
      if (/[.,!?:;\n]/.test(ch) || (previous && /[.,!?:;]/.test(previous))) {
        delay += v4PauseBonus(model.punctPauses, rng);
      }
      const holdStat = model.holds[ch === " " ? "sp" : ch.toLowerCase()]
        ?? model.holds[personal && finger ? finger : "sp"];
      if (holdStat && holdStat.n >= 10) {
        holdMs = clamp(Math.round(Math.exp(holdStat.mu)), 12, 180);
      }
    } else {
      delay = baseDelay + rng.int(-12, 28);
      const prevPos = previous ? qwertyPosition(previous) : null;
      if (pos && prevPos) {
        const travel = Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1]);
        delay += Math.round(travel * 18);
        const bigram = ch.toLowerCase();
        const prevLower = previous!.toLowerCase();
        if (FAST_BIGRAMS.has(prevLower + bigram)) delay -= rng.int(8, 24);
      }
      if (finger && finger === previousFinger) delay += rng.int(20, 55);
      if (!typeable(ch)) delay = Math.round(delay * 1.35);
      if (ch === " ") delay += rng.int(25, 70);
      if (/[.,!?:;\n]/.test(ch)) delay += rng.int(120, 260);
      delay = Math.max(12, Math.round(delay * clamp(1 / (opts.factor ?? 1), 0.75, 1.4)));
    }

    untilThought -= 1;
    if (untilThought <= 0 && !pause) {
      delay += rng.int(140, 360);
      untilThought = rng.int(6, 13);
    }
    const step: TypingStep = {
      ch, delayMs: Math.max(12, Math.round(delay)), chunk, finger, isPause: pause, holdMs,
      rollover: rolled || undefined,
    };

    const allowTypos = opts.errors ?? false;
    const typoChance = allowTypos && pos ? (1 - skill) * 0.28 : 0;
    if (rng.next() < typoChance) {
      const wrong = qwertyNeighbor(ch, rng);
      if (wrong) {
        push({ ch: wrong, delayMs: Math.max(20, Math.round(delay * 0.7)), finger, isPause: false, isCorrection: true });
        push({ ch: "\b", delayMs: rng.int(90, 180), finger: null, isPause: false, isCorrection: true });
        step.delayMs += 60;
      }
    }
    push(step);
    previous = ch;
    previousFinger = finger;
  }

  const words = text.match(/\S+\s*/g) ?? (text ? [text] : []);
  const needsPaste = chars.some((ch) => !typeable(ch));
  const tooLong = chars.length >= threshold || total > maxTotalMs;
  const forcedPaste = needsPaste && how === "type";
  const action: "type" | "paste" =
    how === "paste" || needsPaste || forcedPaste || (how === "auto" && tooLong) ? "paste" : "type";

  if (action === "paste") {
    const pasteSteps: TypingStep[] = words.map((word, index) => ({
      ch: word.replace(/\s+$/, ""),
      delayMs: rng.int(45, 110) + (/[.,!?:;\n]/.test(word) ? rng.int(100, 220) : 0),
      chunk: index,
      finger: null,
      isPause: true,
    }));
    const pasteTotal = pasteSteps.reduce((sum, step) => sum + step.delayMs, 0);
    return {
      steps: pasteSteps, totalMs: pasteTotal, action, chunks: pasteSteps.length,
      output: text, pasteWords: words.map((word) => word.replace(/\s+$/, "")), forcedPaste,
      source,
    };
  }

  return {
    steps, totalMs: total, action, chunks: chunk + 1,
    output: reconstruct(steps), pasteWords: [], forcedPaste: false, source,
  };
}

/** Deterministic wrapper used by the old typing helper. */
export function typingPlanWithDefaults(text: string): TypingPlan {
  return planTyping(text, { rng: new Rng(HUMAN_SEED ^ 0x22), persona: PERSONAS.average });
}
