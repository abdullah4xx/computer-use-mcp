/**
 * Seeded randomness and human "persona" parameters.
 *
 * Everything in this module is pure: the same seed and the same sequence of
 * calls always produce the same numbers. The MCP process keeps one session
 * state so a sequence of gestures shares a slowly drifting factor, while
 * tests and plot scripts can create their own isolated RNG.
 */

import { HUMAN_PERSONA_NAME, HUMAN_SEED } from "./config.js";

export type PersonaName = "careful" | "average" | "fast" | "relaxed" | "fun";

export interface Persona {
  name: PersonaName;
  /** Curvature bias of the movement arc; positive bends left of the straight line. */
  arcBias: number;
  /** Lognormal spread of movement duration (larger = more variable). */
  sigma: number;
  /** Fraction of the distance used for overshoot/undershoot corrections. */
  overshootScale: number;
  /** Frequency of the small hand tremor in Hz. */
  tremorFreqHz: number;
  /** RMS tremor amplitude in px; a recording overrides this with measured data. */
  tremorRmsPx: number;
  /** 0..1; higher means shorter, more regular keystrokes. */
  typingSkill: number;
  /** Per-gesture slowing as the session wears on. */
  fatigueRate: number;
  // v4: context and device-level traits. They are persona constants so a
  // session behaves like the same person every time, not fresh noise per call.
  /** +1 right-handed, -1 left-handed; controls perpendicular flips. */
  handedness: 1 | -1;
  /** Native pointer resolution used by the optional relative-pointer mode. */
  dpi: 800 | 1600;
  /** Hick-Hyman slope in ms per bit of choice. */
  hickB: number;
  /** Typing speed used to normalise the Aalto bigram model. */
  wpm: number;
  /** Log-space IKI offset for this person. */
  typingOffset: number;
  /** Relative-pointer event rate; 125 is the safe default. */
  pollHz: 125 | 500 | 1000;
  /** Micro-break interval in actions; 0 disables E6. */
  breakEvery: number;
}

export const PERSONAS: Record<PersonaName, Persona> = {
  careful: {
    name: "careful", arcBias: 0.08, sigma: 0.22, overshootScale: 0.035,
    tremorFreqHz: 5.5, tremorRmsPx: 0.8, typingSkill: 0.62, fatigueRate: 0.10,
    handedness: 1, dpi: 800, hickB: 135, wpm: 48, typingOffset: 0.12,
    pollHz: 125, breakEvery: 0,
  },
  average: {
    name: "average", arcBias: 0.03, sigma: 0.30, overshootScale: 0.055,
    tremorFreqHz: 7, tremorRmsPx: 1.1, typingSkill: 0.78, fatigueRate: 0.06,
    handedness: 1, dpi: 800, hickB: 115, wpm: 65, typingOffset: 0,
    pollHz: 125, breakEvery: 0,
  },
  fast: {
    name: "fast", arcBias: -0.02, sigma: 0.38, overshootScale: 0.085,
    tremorFreqHz: 9, tremorRmsPx: 1.4, typingSkill: 0.90, fatigueRate: 0.11,
    handedness: 1, dpi: 1600, hickB: 92, wpm: 88, typingOffset: -0.14,
    pollHz: 500, breakEvery: 0,
  },
  relaxed: {
    name: "relaxed", arcBias: 0.05, sigma: 0.26, overshootScale: 0.04,
    tremorFreqHz: 4.5, tremorRmsPx: 1.0, typingSkill: 0.68, fatigueRate: 0.03,
    handedness: -1, dpi: 800, hickB: 125, wpm: 55, typingOffset: 0.06,
    pollHz: 125, breakEvery: 42,
  },
  fun: {
    name: "fun", arcBias: 0.12, sigma: 0.42, overshootScale: 0.10,
    tremorFreqHz: 9, tremorRmsPx: 1.6, typingSkill: 0.80, fatigueRate: 0.04,
    handedness: 1, dpi: 800, hickB: 100, wpm: 72, typingOffset: 0,
    pollHz: 125, breakEvery: 0,
  },
};

export function personaFromName(name?: string): Persona {
  const key = (name || "").trim().toLowerCase();
  if (key === "playful") return PERSONAS.fun;
  return PERSONAS[key as PersonaName] ?? PERSONAS.average;
}

/** mulberry32: tiny, fast, deterministic and good enough for input timing. */
export class Rng {
  private state: number;

  constructor(readonly seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  /** Inclusive integer in [min, max]. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(probability = 0.5): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.min(items.length - 1, Math.floor(this.next() * items.length))]!;
  }

  /** Standard normal using the Box-Muller transform. */
  normal(): number {
    const u = Math.max(1e-12, this.next());
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** Median-preserving lognormal: its mean is close to exp(mu). */
  lognormal(mu = 0, sigma = 1): number {
    return Math.exp(mu + sigma * this.normal());
  }

  /** Deterministic independent stream for a sub-model (e.g. typing). */
  fork(salt: number): Rng {
    let h = (this.state ^ (salt * 0x9e3779b9)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
    return new Rng((h ^ (h >>> 16)) >>> 0);
  }
}

export interface SessionState {
  rng: Rng;
  persona: Persona;
  /** AR(1) multiplier around 1.0, nudged after every planned gesture. */
  factor: number;
  gestures: number;
  /** Total human-mode actions, used by the E2 practice curve. */
  actions: number;
}

/** AR(1) relaxation back toward 1 with a small persona-scaled jitter. */
export function nextSessionFactor(previous: number, rng: Rng, persona: Persona): number {
  const phi = 0.78;
  const jitter = rng.normal() * (0.04 + persona.sigma * 0.06);
  return Math.min(1.45, Math.max(0.7, 1 + phi * (previous - 1) + jitter));
}

export function createSessionState(seed = HUMAN_SEED, persona = personaFromName(HUMAN_PERSONA_NAME)): SessionState {
  return { rng: new Rng(seed), persona, factor: 1, gestures: 0, actions: 0 };
}

/** Advance the shared session factor once per planned gesture. */
export function advanceSession(state: SessionState): void {
  state.factor = nextSessionFactor(state.factor, state.rng, state.persona);
  state.gestures += 1;
  state.actions += 1;
}

/**
 * E2: a short practice period slows the first actions by 15–25%, then the
 * pace settles 10% below baseline and relaxes to 0.85x as the session runs.
 */
export function practiceFactor(actions: number, rng?: Rng): number {
  if (actions <= 0) return rng ? rng.range(1.15, 1.25) : 1.2;
  if (actions < 8) return rng ? rng.range(1.15, 1.25) : 1.2;
  if (actions < 20) return Number((1 - ((actions - 8) / 12) * 0.15).toFixed(3));
  return 0.85;
}

/** E6: a micro-break only for presets that enable it, every N actions. */
export function microBreakMs(persona: Persona, gestures: number, rng: Rng): number {
  if (!persona.breakEvery || gestures <= 0 || gestures % persona.breakEvery !== 0) return 0;
  return Math.round(rng.range(800, 2500));
}

/**
 * E2 with per-element memory. Callers pass a stable `app|role|name` key when
 * they have it; otherwise "global" keeps the v3 session-wide curve.
 */
const practiceCounts = new Map<string, number>();

export function practiceFactorFor(key: string, rng?: Rng): number {
  const count = practiceCounts.get(key) ?? 0;
  practiceCounts.set(key, count + 1);
  return practiceFactor(count, rng);
}

export function resetPracticeCounts(): void {
  practiceCounts.clear();
}

const session = createSessionState();

/** Process-wide session; mutations are deliberate, reads are plain references. */
export function humanSession(): SessionState {
  return session;
}
