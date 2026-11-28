/**
 * Pure helpers for the human-like input mode. No I/O happens here: callers
 * translate the returned points and delays into wlinput/wlkey commands.
 */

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

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function randInt(min: number, max: number): number {
  return Math.floor(rand(min, max + 1));
}

function minJerk(t: number): number {
  return 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
}

function bezier(a: number, b: number, c: number, d: number, t: number): number {
  const mt = 1 - t;
  return mt ** 3 * a + 3 * mt ** 2 * t * b + 3 * mt * t ** 2 * c + t ** 3 * d;
}

/** Fitts-law duration, clamped then varied by ±15%. */
export function humanDurationMs(distancePx: number): number {
  const distance = Math.max(0, distancePx);
  const fitts = 150 + 120 * Math.log2(distance / 20 + 1);
  const clamped = Math.min(1200, Math.max(150, fitts));
  return Math.round(clamped * rand(0.85, 1.15));
}

function bezierPoints(from: Vec, to: Vec, durationMs: number): HumanPoint[] {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const total = Math.max(1, Math.round(durationMs));
  if (distance < 5) return [{ x: to.x, y: to.y, dtMs: total }];

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const ux = dx / distance;
  const uy = dy / distance;
  const sign = Math.random() < 0.5 ? -1 : 1;
  const offset = distance * rand(0.05, 0.15) * sign;
  const px = -uy;
  const py = ux;

  const c1: Vec = { x: from.x + dx * 0.33 + px * offset, y: from.y + dy * 0.33 + py * offset };
  const c2: Vec = { x: from.x + dx * 0.66 - px * offset, y: from.y + dy * 0.66 - py * offset };

  // Enough points for both the requested cadence and a bounded step length.
  const steps = Math.max(1, Math.ceil(total / 8), Math.ceil(distance / 15));
  const times = Array.from({ length: steps + 1 }, (_, i) => Math.round((i / steps) * total));
  times[steps] = total;

  const points: HumanPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const s = minJerk(t);
    const rawX = bezier(from.x, c1.x, c2.x, to.x, s);
    const rawY = bezier(from.y, c1.y, c2.y, to.y, s);
    const jitter = i === 0 || i === steps ? 0 : 1;
    const jx = jitter ? rand(-1, 1) : 0;
    const jy = jitter ? rand(-1, 1) : 0;
    points.push({
      x: Math.round(rawX + jx),
      y: Math.round(rawY + jy),
      dtMs: i === 0 ? 0 : times[i]! - times[i - 1]!,
    });
  }
  // The pointer must land exactly on the target, never on a jittered point.
  points[points.length - 1] = { x: to.x, y: to.y, dtMs: points[points.length - 1]!.dtMs };
  return points;
}

/** Cubic Bezier + minimum-jerk path with optional overshoot correction. */
export function humanPath(from: Vec, to: Vec, durationMs: number): HumanPoint[] {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const total = Math.max(1, Math.round(durationMs));
  if (distance < 5) return [{ x: to.x, y: to.y, dtMs: total }];
  if (distance <= 300) return bezierPoints(from, to, total);

  const correctionMs = total > 160 ? randInt(80, 160) : Math.max(1, Math.floor(total / 2));
  const mainMs = total - correctionMs;
  const ux = (to.x - from.x) / distance;
  const uy = (to.y - from.y) / distance;
  const overshoot = distance * rand(0.03, 0.08);
  const beyond: Vec = { x: to.x + ux * overshoot, y: to.y + uy * overshoot };

  const main = bezierPoints(from, beyond, mainMs);
  const correction = bezierPoints(beyond, to, correctionMs);
  return [...main, ...correction.slice(1)];
}

export function clickTimings(): { preMs: number; holdMs: number; doubleGapMs: number; postMs: number } {
  return {
    preMs: randInt(80, 250),
    holdMs: randInt(50, 130),
    doubleGapMs: randInt(70, 140),
    postMs: randInt(100, 300),
  };
}

/** One positive delay per character; longer pauses after spaces/punctuation/thought. */
export function typingDelaysMs(text: string): number[] {
  const chars = Array.from(text);
  let untilThink = randInt(5, 12);
  return chars.map((ch, index) => {
    let delay = randInt(55, 140);
    if (ch === " ") delay += randInt(30, 80);
    if (`.,!?:;\n`.includes(ch)) delay += randInt(120, 300);
    if (index > 0) {
      untilThink -= 1;
      if (untilThink <= 0) {
        delay += randInt(200, 500);
        untilThink = randInt(5, 12);
      }
    }
    return Math.round(delay);
  });
}

/** Gaps between single-notch scrolls. Length is amount - 1. */
export function scrollNotches(amount: number): number[] {
  const count = Math.max(0, Math.round(amount));
  const gaps: number[] = [];
  for (let i = 1; i < count; i++) gaps.push(randInt(60, 140));
  return gaps;
}
