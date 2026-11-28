/**
 * Pure helpers for the human-like input mode. No I/O happens here: callers
 * translate the returned points and delays into wlinput/wlkey commands.
 *
 * Phase 5-v3: every planner is deterministic and driven by an explicit RNG.
 * The exported short helpers are compatibility wrappers with fixed seeds so
 * existing callers and tests keep working without live-device randomness.
 */

import { HUMAN_MAX_TOTAL_MS, HUMAN_PATH_MODEL, HUMAN_PASTE_THRESHOLD, HUMAN_SEED } from "./config.js";
import {
  PERSONAS, Rng, type Persona,
} from "./persona.js";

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

export type PathModel = "sigma" | "minjerk";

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
  /** Skip duration planning and use this exact budget instead. */
  durationMs?: number;
}

export interface MovePlan {
  points: HumanPoint[];
  durationMs: number;
  steps: number;
  corrections: number;
  overshootPx: number;
  arcPx: number;
  pathModel: PathModel;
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
    overshootPx: 0, arcPx: 0, pathModel: model,
  };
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

export interface ClickTimings {
  preMs: number;
  holdMs: number;
  doubleGapMs: number;
  postMs: number;
}

export function planClickTimings(rng: Rng, persona: Persona): ClickTimings {
  const pace = clamp(1 + (persona.typingSkill - 0.78) * 0.5, 0.75, 1.3);
  return {
    preMs: Math.round(rng.int(80, 250) * pace),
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
}

export interface TypingStep {
  ch: string;
  delayMs: number;
  chunk: number;
  finger: "L" | "R" | null;
  isPause: boolean;
  /** True for a deliberate typo or its Backspace; never part of the final text. */
  isCorrection?: boolean;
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

    let delay = baseDelay + rng.int(-12, 28);
    const pos = qwertyPosition(ch);
    const prevPos = previous ? qwertyPosition(previous) : null;
    if (pos && prevPos) {
      const travel = Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1]);
      delay += Math.round(travel * 18);
      const bigram = ch.toLowerCase();
      const prevLower = previous!.toLowerCase();
      if (FAST_BIGRAMS.has(prevLower + bigram)) delay -= rng.int(8, 24);
    }
    const finger = fingerFor(ch);
    if (finger && finger === previousFinger) delay += rng.int(20, 55);
    if (!typeable(ch)) delay = Math.round(delay * 1.35);
    if (ch === " ") delay += rng.int(25, 70);
    if (/[.,!?:;\n]/.test(ch)) delay += rng.int(120, 260);
    untilThought -= 1;
    if (untilThought <= 0 && !pause) {
      delay += rng.int(140, 360);
      untilThought = rng.int(6, 13);
    }
    delay = Math.max(12, Math.round(delay * clamp(1 / (opts.factor ?? 1), 0.75, 1.4)));
    const step: TypingStep = {
      ch, delayMs: delay, chunk, finger, isPause: pause,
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
    };
  }

  return {
    steps, totalMs: total, action, chunks: chunk + 1,
    output: reconstruct(steps), pasteWords: [], forcedPaste: false,
  };
}

/** Deterministic wrapper used by the old typing helper. */
export function typingPlanWithDefaults(text: string): TypingPlan {
  return planTyping(text, { rng: new Rng(HUMAN_SEED ^ 0x22), persona: PERSONAS.average });
}
