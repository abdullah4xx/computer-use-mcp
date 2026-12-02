/**
 * v4 layer 4: pure statistics and report builders. Nothing here touches the
 * desktop or sends input; it only compares locally recorded data with plans
 * produced by the same deterministic generators used by the MCP server.
 */
import { createHash } from "node:crypto";
import { PERSONAS, Rng } from "./persona.js";
import { planMove, planTyping, type HumanPoint } from "./human.js";
import type { CorpusPoint, MotionCorpus, MotionStroke } from "./motion-data.js";
import type { TimingStats, TypingModel } from "./typing-data.js";

export const HUMANNESS_SEED = 20261129;
/** Updated when a planner intentionally changes; keeps v4 deterministic. */
export const GOLDEN_SNAPSHOT_SHA256 = "0bb70dcdbe532fecea739f72739fed874836e5461c5a353f6308a1190f677e57";
export const MAX_FEATURE_RATIO = 1.5;
export const MIN_BIGRAM_PEARSON = 0.85;
export const MAX_AB_GUESS_ACCURACY = 0.6;

export const FEATURE_NAMES = [
  "durationMs", "peakAt", "peakSpeed", "speedPerDistance", "subMoves",
  "overshootRatio", "settleErrorRatio", "maxPerpRatio", "arcRatio",
  "jerkRms", "turns", "spectralCentroid", "along25", "along50", "along75", "perp50",
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];
export type FeatureVector = Record<FeatureName, number>;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hashString(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  return hash >>> 0;
}

function cumulativeTimes(points: HumanPoint[]): number[] {
  let total = 0;
  return points.map((point) => (total += point.dtMs));
}

export function sampleCorpusPath(path: CorpusPoint[], t: number): CorpusPoint {
  if (path.length === 0) return { t, along: t, perp: 0 };
  let i = 1;
  while (i < path.length - 1 && path[i]!.t < t) i += 1;
  const a = path[i - 1]!;
  const b = path[i]!;
  const span = b.t - a.t || 1;
  const f = clamp((t - a.t) / span, 0, 1);
  return {
    t,
    along: a.along + (b.along - a.along) * f,
    perp: a.perp + (b.perp - a.perp) * f,
  };
}

/** Normalize a planned absolute path into the same representation as a recording. */
export function pathFromPlan(points: HumanPoint[], durationMs: number): CorpusPoint[] {
  if (points.length === 0) return [];
  const times = cumulativeTimes(points);
  const total = Math.max(1, times[times.length - 1]!);
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const distance = Math.max(1, Math.hypot(end.x - start.x, end.y - start.y));
  const ux = (end.x - start.x) / distance;
  const uy = (end.y - start.y) / distance;
  const px = -uy;
  const py = ux;
  const result: CorpusPoint[] = [];
  for (let i = 0; i < 33; i++) {
    const t = i / 32;
    const ms = t * Math.min(total, Math.max(1, durationMs));
    let index = 1;
    while (index < points.length - 1 && times[index]! < ms) index += 1;
    const a = points[index - 1]!;
    const b = points[index]!;
    const span = Math.max(1, times[index]! - times[index - 1]!);
    const f = clamp((ms - times[index - 1]!) / span, 0, 1);
    const x = a.x + (b.x - a.x) * f;
    const y = a.y + (b.y - a.y) * f;
    result.push({
      t,
      along: ((x - start.x) * ux + (y - start.y) * uy) / distance,
      perp: (-(x - start.x) * uy + (y - start.y) * ux) / distance,
    });
  }
  result[result.length - 1] = { t: 1, along: 1, perp: 0 };
  return result;
}

interface FeatureMetrics {
  durationMs: number;
  peakAt: number;
  subMoves: number;
  overshootPx: number;
  settleErrorPx?: number;
  maxPerpRatio: number;
  jerkRms: number;
  distancePx: number;
}

/** Spectral centroid of the speed signal, normalized to 0..1 (Nyquist = 1). */
function spectralCentroid(speeds: number[]): number {
  if (speeds.length < 4) return 0;
  const centered = speeds.map((value) => value - speeds.reduce((a, b) => a + b, 0) / speeds.length);
  let weighted = 0;
  let total = 0;
  const bins = Math.floor(centered.length / 2);
  for (let k = 1; k <= bins; k++) {
    let re = 0;
    let im = 0;
    for (let n = 0; n < centered.length; n++) {
      const angle = -2 * Math.PI * k * n / centered.length;
      re += centered[n]! * Math.cos(angle);
      im += centered[n]! * Math.sin(angle);
    }
    const magnitude = Math.hypot(re, im);
    weighted += (k / bins) * magnitude;
    total += magnitude;
  }
  return total ? Number((weighted / total).toFixed(4)) : 0;
}

/** Turn normalized path samples into the 4.1 comparison feature vector. */
function deriveFeatures(path: CorpusPoint[], metrics: FeatureMetrics): FeatureVector {
  const speeds: number[] = [];
  let arc = 0;
  let turns = 0;
  let lastSign = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const b = path[i]!;
    const dAlong = (b.along - a.along) * metrics.distancePx;
    const dPerp = (b.perp - a.perp) * metrics.distancePx;
    const dt = Math.max(1, (b.t - a.t) * metrics.durationMs);
    speeds.push(Math.hypot(dAlong, dPerp) / dt * 1000);
    arc += Math.hypot(dAlong, dPerp);
    const delta = b.perp - a.perp;
    if (Math.abs(delta) > 0.01) {
      const sign = Math.sign(delta);
      if (lastSign && sign !== lastSign) turns += 1;
      lastSign = sign;
    }
  }
  const peakSpeed = speeds.length ? Math.max(...speeds) : 0;
  const at25 = sampleCorpusPath(path, 0.25);
  const at50 = sampleCorpusPath(path, 0.5);
  const at75 = sampleCorpusPath(path, 0.75);
  return {
    durationMs: metrics.durationMs,
    peakAt: metrics.peakAt,
    peakSpeed: Number(peakSpeed.toFixed(3)),
    speedPerDistance: Number((peakSpeed / Math.max(1, metrics.distancePx)).toFixed(5)),
    subMoves: metrics.subMoves,
    overshootRatio: metrics.overshootPx / Math.max(1, metrics.distancePx),
    settleErrorRatio: (metrics.settleErrorPx ?? 0) / Math.max(1, metrics.distancePx),
    maxPerpRatio: metrics.maxPerpRatio,
    arcRatio: arc / Math.max(1, metrics.distancePx),
    jerkRms: metrics.jerkRms / 1000,
    turns,
    spectralCentroid: spectralCentroid(speeds),
    along25: at25.along,
    along50: at50.along,
    along75: at75.along,
    perp50: Math.abs(at50.perp),
  };
}

/** Feature vector shared by recorded strokes and generated paths. */
export function featuresFromPath(path: CorpusPoint[], metrics: FeatureMetrics): FeatureVector {
  return deriveFeatures(path, metrics);
}

export function featuresFromStroke(stroke: MotionStroke): FeatureVector {
  return deriveFeatures(stroke.path, stroke);
}

export function featuresFromPoints(points: HumanPoint[], durationMs: number): FeatureVector {
  if (points.length < 2) {
    return {
      durationMs, peakAt: 0, peakSpeed: 0, speedPerDistance: 0, subMoves: 0,
      overshootRatio: 0, settleErrorRatio: 0, maxPerpRatio: 0, arcRatio: 0,
      jerkRms: 0, turns: 0, spectralCentroid: 0, along25: 0.25, along50: 0.5,
      along75: 0.75, perp50: 0,
    };
  }
  const times = cumulativeTimes(points);
  const total = Math.max(1, times[times.length - 1]!);
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.max(1, Math.hypot(dx, dy));
  const ux = dx / distance;
  const uy = dy / distance;
  const speeds: number[] = [];
  let maxAlong = 0;
  let maxPerp = 0;
  const norm = points.map((point, index) => {
    const along = ((point.x - start.x) * ux + (point.y - start.y) * uy) / distance;
    const perp = (-(point.x - start.x) * uy + (point.y - start.y) * ux) / distance;
    maxAlong = Math.max(maxAlong, along);
    maxPerp = Math.max(maxPerp, Math.abs(perp));
    const dt = index ? Math.max(1, point.dtMs) : 16;
    speeds.push(Math.hypot(point.x - (points[index - 1] ?? point).x, point.y - (points[index - 1] ?? point).y) / dt * 1000);
    return { t: times[index]! / total, along, perp };
  });
  const peak = Math.max(...speeds);
  const peakAt = norm[speeds.indexOf(peak)]?.t ?? 0;
  let subMoves = 0;
  for (let i = 1; i < speeds.length - 1; i++) {
    if (speeds[i]! > peak * 0.2 && speeds[i]! > speeds[i - 1]! && speeds[i]! >= speeds[i + 1]!) subMoves += 1;
  }
  let jerkSq = 0;
  let jerkCount = 0;
  for (let i = 3; i < speeds.length; i++) {
    const dtA = Math.max(1, points[i]!.dtMs) / 1000;
    const dtB = Math.max(1, points[i - 1]!.dtMs) / 1000;
    const accA = (speeds[i]! - speeds[i - 1]!) / dtA;
    const accB = (speeds[i - 1]! - speeds[i - 2]!) / dtB;
    const jerk = (accA - accB) / Math.max(0.001, (points[i]!.dtMs + points[i - 1]!.dtMs) / 2000);
    if (Number.isFinite(jerk)) { jerkSq += jerk * jerk; jerkCount += 1; }
  }
  return deriveFeatures(norm, {
    durationMs,
    peakAt,
    subMoves,
    overshootPx: (maxAlong - 1) * distance,
    settleErrorPx: 0,
    maxPerpRatio: maxPerp,
    jerkRms: jerkCount ? Math.sqrt(jerkSq / jerkCount) : 0,
    distancePx: distance,
  });
}

/** Stable 80/20 hold-out split; the same stroke never appears in both sets. */
export function splitStrokes(strokes: MotionStroke[], seed = HUMANNESS_SEED): {
  train: MotionStroke[];
  test: MotionStroke[];
} {
  const sorted = [...strokes].sort((a, b) => hashString(`${seed}:${a.id}`) - hashString(`${seed}:${b.id}`));
  const testCount = sorted.length < 5 ? 0 : Math.max(1, Math.round(sorted.length * 0.2));
  return { train: sorted.slice(testCount), test: sorted.slice(0, testCount) };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface GeneratedStroke {
  id: string;
  source: MotionStroke;
  points: HumanPoint[];
  durationMs: number;
  path: CorpusPoint[];
}

/** Generate one planned path per held-out stroke using only the training set. */
export function generateHeldOut(
  test: MotionStroke[], train: MotionStroke[], corpus: MotionCorpus, seed = HUMANNESS_SEED
): GeneratedStroke[] {
  const training: MotionCorpus = { ...corpus, strokes: train };
  return test.map((stroke) => {
    const rad = stroke.angleDeg * Math.PI / 180;
    const from = { x: 1000, y: 1000 };
    const to = {
      x: from.x + Math.cos(rad) * stroke.distancePx,
      y: from.y + Math.sin(rad) * stroke.distancePx,
    };
    const rng = new Rng(hashString(`${seed}:${stroke.id}`));
    const plan = planMove(from, to, {
      rng, persona: PERSONAS.average, factor: 1,
      targetRadius: stroke.targetRadiusPx, pathModel: "sigma",
      corpus: training,
      bounds: { minX: -4000, minY: -4000, maxX: 4000, maxY: 4000 },
    });
    return {
      id: stroke.id, source: stroke, points: plan.points,
      durationMs: plan.durationMs, path: pathFromPlan(plan.points, plan.durationMs),
    };
  });
}

export interface FeatureDistance {
  feature: FeatureName;
  realBaseline: number;
  generated: number;
  ratio: number;
  pass: boolean;
}

/**
 * Per-feature median distance: generated-vs-held-out divided by the natural
 * spread inside the held-out real strokes. A ratio <=1.5 means the generated
 * strokes are no more unusual than two real strokes.
 */
export function featureDistances(real: MotionStroke[], generated: GeneratedStroke[]): FeatureDistance[] {
  const realVectors = real.map(featuresFromStroke);
  const generatedVectors = generated.map((stroke) => featuresFromPoints(stroke.points, stroke.durationMs));
  const realPairs: Array<[FeatureVector, FeatureVector]> = [];
  for (let i = 0; i < realVectors.length; i++) {
    for (let j = i + 1; j < realVectors.length; j++) realPairs.push([realVectors[i]!, realVectors[j]!]);
  }
  return FEATURE_NAMES.map((feature) => {
    const baseline = median(realPairs.map(([a, b]) => Math.abs(a[feature] - b[feature])));
    const distance = median(generatedVectors.flatMap((gen) =>
      realVectors.map((actual) => Math.abs(gen[feature] - actual[feature]))));
    const ratio = baseline > 1e-9 ? distance / baseline : distance > 1e-9 ? Infinity : 0;
    return {
      feature, realBaseline: Number(baseline.toFixed(4)), generated: Number(distance.toFixed(4)),
      ratio: Number.isFinite(ratio) ? Number(ratio.toFixed(3)) : Infinity,
      pass: ratio <= MAX_FEATURE_RATIO,
    };
  });
}

export interface FittsFit { a: number; b: number; r2: number }

/** Linear Fitts fit: MT = a + b * log2(1 + D / W). */
export function fittsFit(samples: Array<{ d: number; w: number; t: number }>): FittsFit {
  if (samples.length < 3) return { a: 0, b: 0, r2: 0 };
  const xs = samples.map((s) => Math.log2(1 + Math.max(1, s.d) / Math.max(4, s.w)));
  const ys = samples.map((s) => s.t);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0;
  let varX = 0;
  for (let i = 0; i < xs.length; i++) {
    cov += (xs[i]! - mx) * (ys[i]! - my);
    varX += (xs[i]! - mx) ** 2;
  }
  const b = varX ? cov / varX : 0;
  const a = my - b * mx;
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < ys.length; i++) {
    ssRes += (ys[i]! - (a + b * xs[i]!)) ** 2;
    ssTot += (ys[i]! - my) ** 2;
  }
  return {
    a: Number(a.toFixed(3)), b: Number(b.toFixed(3)),
    r2: Number((ssTot ? 1 - ssRes / ssTot : 0).toFixed(3)),
  };
}

export function fittsComparison(real: MotionStroke[], generated: GeneratedStroke[]): {
  real: FittsFit; generated: FittsFit; pass: boolean;
} {
  const sample = (stroke: MotionStroke, t: number) => ({
    d: stroke.distancePx, w: stroke.targetRadiusPx, t,
  });
  const realFit = fittsFit(real.map((s) => sample(s, s.durationMs)));
  const genFit = fittsFit(generated.map((g) => sample(g.source, g.durationMs)));
  const half = Math.max(1, Math.floor(real.length / 2));
  const fitA = fittsFit(real.slice(0, half).map((s) => sample(s, s.durationMs)));
  const fitB = fittsFit(real.slice(half).map((s) => sample(s, s.durationMs)));
  const bBaseline = Math.max(5, Math.abs(fitA.b - fitB.b));
  const aBaseline = Math.max(10, Math.abs(fitA.a - fitB.a));
  const pass = Math.abs(genFit.b - realFit.b) <= MAX_FEATURE_RATIO * bBaseline
    && Math.abs(genFit.a - realFit.a) <= MAX_FEATURE_RATIO * aBaseline
    && genFit.r2 >= Math.min(0.7, realFit.r2);
  return { real: realFit, generated: genFit, pass };
}

/** Pearson correlation between real and generated log-scale bigram IKIs. */
export function pearson(xs: number[], ys: number[]): number {
  if (xs.length !== ys.length || xs.length < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  return vx && vy ? cov / Math.sqrt(vx * vy) : 0;
}

export function typingBigramPearson(model: TypingModel, seed = HUMANNESS_SEED): {
  r: number; pairs: number; pass: boolean;
} {
  const entries = Object.entries(model.bigrams)
    .filter(([key, stats]) => stats.n >= 10 && /^[a-z]{2}$/.test(key))
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 80);
  const real: number[] = [];
  const generated: number[] = [];
  for (const [key, stats] of entries) {
    const text = key;
    const plan = planTyping(text, {
      rng: new Rng(hashString(`${seed}:${key}`)),
      persona: PERSONAS.average, how: "type",
      typingModel: model, pasteThreshold: 100_000, maxTotalMs: 1_000_000,
    });
    const delay = plan.steps[1]?.delayMs;
    if (!delay) continue;
    real.push(stats.mu);
    generated.push(Math.log(delay));
  }
  const r = pearson(real, generated);
  return { r: Number(r.toFixed(4)), pairs: real.length, pass: real.length >= 8 && r >= MIN_BIGRAM_PEARSON };
}

export interface DistributionComparison {
  realBaseline: number;
  generated: number;
  ratio: number;
  pass: boolean;
  samples: number;
}

function ksStatistic(a: number[], b: number[]): number {
  if (!a.length || !b.length) return 0;
  const xs = [...a].sort((x, y) => x - y);
  const ys = [...b].sort((x, y) => x - y);
  let i = 0;
  let j = 0;
  let distance = 0;
  while (i < xs.length && j < ys.length) {
    if (xs[i]! <= ys[j]!) i += 1;
    else j += 1;
    distance = Math.max(distance, Math.abs(i / xs.length - j / ys.length));
  }
  return distance;
}

export function distributionComparison(
  real: number[], generated: number[]
): DistributionComparison {
  if (real.length < 4 || generated.length < 4) {
    return { realBaseline: 0, generated: 0, ratio: Infinity, pass: false, samples: generated.length };
  }
  const half = Math.max(2, Math.floor(real.length / 2));
  const baseline = ksStatistic(real.slice(0, half), real.slice(half));
  const distance = ksStatistic(real, generated);
  const ratio = baseline > 1e-6 ? distance / baseline : distance > 1e-6 ? Infinity : 0;
  return {
    realBaseline: Number(baseline.toFixed(4)),
    generated: Number(distance.toFixed(4)),
    ratio: Number.isFinite(ratio) ? Number(ratio.toFixed(3)) : Infinity,
    pass: ratio <= MAX_FEATURE_RATIO,
    samples: generated.length,
  };
}

function lognormalSamples(stats: TimingStats | undefined, count: number, seed: number): number[] {
  if (!stats || stats.n < 1) return [];
  const rng = new Rng(seed);
  return Array.from({ length: Math.max(2, count) }, () => rng.lognormal(stats.mu, stats.sigma));
}

/** 4.1 keyboard gates using only the compact model (no raw keystrokes). */
export function typingDistributionReport(model: TypingModel, seed = HUMANNESS_SEED): {
  iki: DistributionComparison;
  hold: DistributionComparison;
  bursts: DistributionComparison;
  burstsAvailable: boolean;
  rollover: { real: number; generated: number; pass: boolean };
} {
  const bigrams = Object.entries(model.bigrams)
    .filter(([key, stats]) => stats.n >= 5 && /^[a-z]{2}$/.test(key))
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 40);
  const totalN = bigrams.reduce((sum, [, stats]) => sum + stats.n, 0) || 1;
  const realIki = bigrams.flatMap(([key, stats], index) =>
    lognormalSamples(stats, Math.max(3, Math.round(stats.n / totalN * 400)), hashString(`${seed}:iki:${key}:${index}`)));
  const text = bigrams.map(([key]) => key).join("") || "the quick brown fox";
  const plan = planTyping(text, {
    rng: new Rng(hashString(`${seed}:dist`)),
    persona: PERSONAS.average, how: "type", typingModel: model,
    pasteThreshold: 100_000, maxTotalMs: 1_000_000,
  });
  const generatedIki = plan.steps.slice(1).map((step) => Math.log(step.delayMs));

  const holds = Object.entries(model.holds)
    .filter(([key, stats]) => stats.n >= 5 && key.length === 1)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 26);
  const holdN = holds.reduce((sum, [, stats]) => sum + stats.n, 0) || 1;
  const realHold = holds.flatMap(([key, stats], index) =>
    lognormalSamples(stats, Math.max(3, Math.round(stats.n / holdN * 200)), hashString(`${seed}:hold:${key}:${index}`)));
  const generatedHold = plan.steps
    .map((step) => step.holdMs)
    .filter((ms): ms is number => typeof ms === "number")
    .map((ms) => Math.log(ms));

  // Chunk breaks follow word pauses; use a spaced variant so burst lengths are
  // represented without mixing space IKIs into the bigram distribution above.
  const burstPlan = planTyping(bigrams.map(([key]) => key).join(" ") || "the quick brown fox", {
    rng: new Rng(hashString(`${seed}:bursts:plan`)),
    persona: PERSONAS.average, how: "type", typingModel: model,
    pasteThreshold: 100_000, maxTotalMs: 1_000_000,
  });
  const chunkSizes = new Map<number, number>();
  for (const step of burstPlan.steps) chunkSizes.set(step.chunk, (chunkSizes.get(step.chunk) ?? 0) + 1);
  const generatedBursts = [...chunkSizes.values()].map((size) => Math.log(size));
  const realBursts = lognormalSamples(model.bursts, 120, hashString(`${seed}:bursts`));
  const burstsAvailable = !!model.bursts && model.bursts.n > 0;

  let rollN = 0;
  let rollYes = 0;
  for (const [key, rate] of Object.entries(model.rollover)) {
    const n = model.bigrams[key]?.n ?? 0;
    rollN += n;
    rollYes += n * rate;
  }
  const realRollover = rollN ? rollYes / rollN : 0;
  const generatedRollover = plan.steps.length > 1
    ? plan.steps.filter((step) => step.rollover).length / (plan.steps.length - 1)
    : 0;

  return {
    iki: distributionComparison(realIki, generatedIki),
    hold: distributionComparison(realHold, generatedHold),
    bursts: burstsAvailable
      ? distributionComparison(realBursts, generatedBursts)
      : { realBaseline: 0, generated: 0, ratio: Infinity, pass: false, samples: generatedBursts.length },
    burstsAvailable,
    rollover: {
      real: Number(realRollover.toFixed(3)),
      generated: Number(generatedRollover.toFixed(3)),
      pass: Math.abs(realRollover - generatedRollover) <= 0.15,
    },
  };
}

export interface AbItem {
  id: string;
  kind: "real" | "generated";
  path: CorpusPoint[];
}

/** Deterministic 10-real + 10-generated A/B deck for a blind human check. */
export function buildAbDeck(real: MotionStroke[], generated: GeneratedStroke[], seed = HUMANNESS_SEED): AbItem[] {
  const pick = (items: MotionStroke[]) => [...items]
    .sort((a, b) => hashString(`${seed}:ab:${a.id}`) - hashString(`${seed}:ab:${b.id}`))
    .slice(0, 10);
  const realItems: AbItem[] = pick(real).map((stroke) => ({ id: stroke.id, kind: "real", path: stroke.path }));
  const generatedItems: AbItem[] = [...generated]
    .sort((a, b) => hashString(`${seed}:gen:${a.id}`) - hashString(`${seed}:gen:${b.id}`))
    .slice(0, 10)
    .map((stroke) => ({ id: stroke.id, kind: "generated", path: stroke.path }));
  const deck = [...realItems, ...generatedItems];
  const rng = new Rng(hashString(`${seed}:deck`));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [deck[i], deck[j]] = [deck[j]!, deck[i]!];
  }
  return deck;
}

/** Self-contained animated A/B deck: no network and no device input. */
export function renderAbTestHtml(deck: AbItem[]): string {
  const data = JSON.stringify(deck.map((item, index) => ({
    n: index + 1,
    kind: item.kind,
    points: item.path.map((point) => [
      Number((15 + point.along * 190).toFixed(2)),
      Number((55 - point.perp * 120).toFixed(2)),
    ]),
  })));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Human motion A/B test</title>
<style>
body{font:14px system-ui,sans-serif;background:#111;color:#eee;margin:24px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}
.card{background:#1b1b1b;border:1px solid #333;border-radius:8px;padding:8px}
svg{width:100%;height:110px;background:#0b0b0b;border-radius:4px}
polyline{fill:none;stroke:#8cf;stroke-width:2;stroke-dasharray:1;stroke-dashoffset:1;
  animation:draw 1.6s ease forwards;animation-delay:var(--delay,0s)}
@keyframes draw{to{stroke-dashoffset:0}}
button{margin:4px 4px 0 0;padding:5px 9px;cursor:pointer}
button:disabled{cursor:default;opacity:.45}
#score{position:sticky;top:0;background:#111;padding:8px 0;font-weight:bold}
.answer{margin-top:6px;font-weight:bold;color:#fc8}
.generated{color:#8cf}.real{color:#fc8}
</style></head><body>
<h1>Human motion A/B test</h1>
<p>Each animated trace is either a real recorded stroke or a generated one. Guess all 20, then reveal the answers. Passing means accuracy &le; 60%.</p>
<div id="score">Guessed 0/20</div>
<button id="reveal" disabled>Reveal answers</button>
<div class="grid" id="grid"></div>
<script>
const items = ${data};
let correct = 0;
const grid = document.getElementById('grid');
const score = document.getElementById('score');
const reveal = document.getElementById('reveal');
items.forEach((item, index) => {
  const card = document.createElement('div'); card.className = 'card';
  card.innerHTML = '<b>#' + item.n + '</b><svg viewBox="0 0 220 110"><polyline style="--delay:' +
    ((index % 8) * 0.12).toFixed(2) + 's" points="' +
    item.points.map(p => p[0] + ',' + p[1]).join(' ') + '"></polyline></svg>' +
    '<button data-kind="real">Real</button><button data-kind="generated">Generated</button>' +
    '<div class="answer" hidden></div>';
  card.querySelectorAll('button[data-kind]').forEach(button => button.addEventListener('click', () => {
    if (card.dataset.done) return;
    card.dataset.done = '1';
    if (button.dataset.kind === item.kind) correct++;
    card.querySelectorAll('button[data-kind]').forEach(b => b.disabled = true);
    const done = document.querySelectorAll('.card[data-done]').length;
    window.__abAccuracy = correct / items.length;
    score.textContent = 'Guessed ' + done + '/' + items.length + ' · correct ' + correct;
    if (done === items.length) reveal.disabled = false;
  }));
  grid.appendChild(card);
});
reveal.addEventListener('click', () => {
  window.__abRevealed = true;
  document.querySelectorAll('.card').forEach((card, index) => {
    const item = items[index];
    const label = card.querySelector('.answer');
    label.hidden = false;
    label.textContent = item.kind === 'real' ? 'REAL' : 'GENERATED';
    label.className = 'answer ' + item.kind;
  });
  const accuracy = correct / items.length;
  window.__abAccuracy = accuracy;
  score.textContent = 'Correct ' + correct + '/' + items.length + ' · accuracy ' +
    Math.round(accuracy * 100) + '% · ' + (accuracy <= 0.6 ? 'PASS' : 'above 60%');
});
</script></body></html>
`;
}

/** Fixed-seed regression snapshot; generated with no local data files. */
export function goldenSnapshot(seed = HUMANNESS_SEED): unknown {
  const first = planMove({ x: 0, y: 0 }, { x: 400, y: 220 }, {
    rng: new Rng(seed), persona: PERSONAS.average, pathModel: "sigma", targetRadius: 16,
  });
  const second = planMove({ x: 400, y: 220 }, { x: 620, y: 180 }, {
    rng: new Rng(seed + 1), persona: PERSONAS.careful, pathModel: "sigma", targetRadius: 24,
  });
  const typing = planTyping("Hello, world!", {
    rng: new Rng(seed), persona: PERSONAS.average, how: "type",
    pasteThreshold: 100_000, maxTotalMs: 1_000_000,
  });
  return {
    version: 1, seed,
    moves: [first, second],
    typing: {
      action: typing.action, chunks: typing.chunks, totalMs: typing.totalMs,
      steps: typing.steps.map((step) => [step.ch, step.delayMs, step.holdMs ?? 0]),
    },
  };
}

/** Stable hash of the fixed-seed snapshot; a planner change must update it. */
export function goldenDigest(seed = HUMANNESS_SEED): string {
  return createHash("sha256").update(JSON.stringify(goldenSnapshot(seed))).digest("hex");
}

export function goldenRegression(seed = HUMANNESS_SEED): { digest: string; pass: boolean } {
  const digest = goldenDigest(seed);
  return { digest, pass: digest === GOLDEN_SNAPSHOT_SHA256 };
}
