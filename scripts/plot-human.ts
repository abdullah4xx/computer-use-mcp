/**
 * Deterministic plot generator for the Phase 5-v3 human-input model.
 * Pure planning functions only: no screen capture, no live input, no device I/O.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  humanDurationMs, humanPath, planMove, planTyping, type HumanPoint,
} from "../src/human.js";
import { PERSONAS, Rng } from "../src/persona.js";

const OUT = fileURLToPath(new URL("../out/", import.meta.url));
await mkdir(OUT, { recursive: true });

const START = { x: 60, y: 340 };
const END = { x: 900, y: 160 };

interface Series {
  label: string;
  color: string;
  points: HumanPoint[];
  corrections: number;
  arcPx: number;
  overshootPx: number;
}

const oldDuration = humanDurationMs(850);
const series: Series[] = [
  {
    label: "old minjerk",
    color: "#7c8aa5",
    points: humanPath(START, END, oldDuration),
    corrections: 0, arcPx: 0, overshootPx: 0,
  },
  {
    label: "careful sigma",
    color: "#4ade80",
    ...(() => {
      const p = planMove(START, END, {
        rng: new Rng(7), persona: PERSONAS.careful, pathModel: "sigma", targetRadius: 24,
      });
      return { points: p.points, corrections: p.corrections, arcPx: p.arcPx, overshootPx: p.overshootPx };
    })(),
  },
  {
    label: "fast sigma",
    color: "#fb7185",
    ...(() => {
      const p = planMove(START, END, {
        rng: new Rng(11), persona: PERSONAS.fast, pathModel: "sigma", targetRadius: 24,
      });
      return { points: p.points, corrections: p.corrections, arcPx: p.arcPx, overshootPx: p.overshootPx };
    })(),
  },
];

function esc(text: string): string {
  return text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}

function svgDoc(title: string, width: number, height: number, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#0b1020"/>
  <text x="24" y="34" fill="#e2e8f0" font-family="sans-serif" font-size="18" font-weight="700">${esc(title)}</text>
  ${body}
</svg>
`;
}

function axes(
  width: number, height: number, left: number, top: number, right: number, bottom: number,
  xTicks: string[], yTicks: string[]
): string {
  const parts: string[] = [];
  for (let i = 0; i < xTicks.length; i++) {
    const x = left + (i / (xTicks.length - 1)) * (width - left - right);
    parts.push(`<line x1="${x}" y1="${top}" x2="${x}" y2="${height - bottom}" stroke="#243044" stroke-width="1"/>`);
    parts.push(`<text x="${x}" y="${height - bottom + 18}" fill="#94a3b8" font-family="sans-serif" font-size="11" text-anchor="middle">${esc(xTicks[i]!)}</text>`);
  }
  for (let i = 0; i < yTicks.length; i++) {
    const y = height - bottom - (i / (yTicks.length - 1)) * (height - top - bottom);
    parts.push(`<line x1="${left}" y1="${y}" x2="${width - right}" y2="${y}" stroke="#243044" stroke-width="1"/>`);
    parts.push(`<text x="${left - 10}" y="${y + 4}" fill="#94a3b8" font-family="sans-serif" font-size="11" text-anchor="end">${esc(yTicks[i]!)}</text>`);
  }
  return parts.join("\n  ");
}

function legend(items: Array<{ label: string; color: string }>, x: number, y: number): string {
  return items.map((item, i) => {
    const px = x + i * 190;
    return `<rect x="${px}" y="${y}" width="14" height="14" rx="3" fill="${item.color}"/>` +
      `<text x="${px + 21}" y="${y + 12}" fill="#cbd5e1" font-family="sans-serif" font-size="12">${esc(item.label)}</text>`;
  }).join("\n  ");
}

function scale(width: number, height: number, left: number, top: number, right: number, bottom: number) {
  return (value: number, domain: [number, number], range: [number, number]): [number, number] => [
    left + ((value - domain[0]) / (domain[1] - domain[0])) * (width - left - right),
    height - bottom - ((value - range[0]) / (range[1] - range[0])) * (height - top - bottom),
  ];
}

function polyline(coords: Array<[number, number]>, color: string, width = 2.5): string {
  return `<polyline fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" points="${coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")}"/>`;
}

// 1. Mouse paths in logical screen coordinates.
{
  const width = 960;
  const height = 420;
  const m = { left: 60, top: 60, right: 30, bottom: 50 };
  const project = scale(width, height, m.left, m.top, m.right, m.bottom);
  const body = [
    axes(width, height, m.left, m.top, m.right, m.bottom,
      ["0", "200", "400", "600", "800", "960"], ["420", "320", "220", "120", "0"]),
    legend(series, 340, 22),
    ...series.map((s) => polyline(s.points.map((p) => project(p.x, [0, 960], [0, 420])), s.color)),
    `<circle cx="${project(END.x, [0, 960], [0, 420])[0]}" cy="${project(END.y, [0, 960], [0, 420])[1]}" r="6" fill="#facc15"/>`,
  ].join("\n  ");
  await writeFile(`${OUT}mouse-paths.svg`, svgDoc("Mouse paths: old vs. Phase 5-v3", width, height, body));
}

interface SpeedPoint { timeMs: number; x: number; y: number; speed: number }

function speeds(points: HumanPoint[]): SpeedPoint[] {
  let time = 0;
  return points.map((p, i) => {
    time += p.dtMs;
    if (i === 0) return { timeMs: time, x: p.x, y: p.y, speed: 0 };
    const prev = points[i - 1]!;
    const dist = Math.hypot(p.x - prev.x, p.y - prev.y);
    return {
      timeMs: time, x: p.x, y: p.y,
      speed: p.dtMs > 0 ? (dist / p.dtMs) * 1000 : 0,
    };
  });
}

const speedSeries = series.map((s) => ({ ...s, speed: speeds(s.points) }));
const maxSpeed = Math.max(...speedSeries.flatMap((s) => s.speed.map((p) => p.speed)), 1);

// 2. Raw sampled path as CSV.
{
  const rows = ["time_ms,x,y,speed_px_per_s"];
  for (const point of speedSeries[1]!.speed) {
    rows.push(`${point.timeMs},${point.x},${point.y},${point.speed.toFixed(2)}`);
  }
  await writeFile(`${OUT}mouse-speed.csv`, `${rows.join("\n")}\n`);
}

// 3. Velocity profiles.
{
  const width = 960;
  const height = 420;
  const m = { left: 70, top: 60, right: 30, bottom: 50 };
  const project = scale(width, height, m.left, m.top, m.right, m.bottom);
  const maxTime = Math.max(...speedSeries.flatMap((s) => s.speed.map((p) => p.timeMs)));
  const ticks = Array.from({ length: 6 }, (_, i) => String(Math.round((maxTime * i) / 5)));
  const yTicks = Array.from({ length: 6 }, (_, i) => String(Math.round((maxSpeed * i) / 5))).reverse();
  const body = [
    axes(width, height, m.left, m.top, m.right, m.bottom, ticks, yTicks),
    legend(series, 340, 22),
    ...speedSeries.map((s) => polyline(
      s.speed.map((p) => project(p.timeMs, [0, maxTime], [0, maxSpeed])), s.color
    )),
  ].join("\n  ");
  await writeFile(`${OUT}velocity-profiles.svg`, svgDoc("Velocity profiles: old vs. Phase 5-v3", width, height, body));
}

// 4. Typing delay histogram.
{
  const width = 960;
  const height = 420;
  const m = { left: 70, top: 60, right: 30, bottom: 50 };
  const text = "the quick brown fox jumps over the lazy dog. hello world!";
  const personas = [
    { name: "careful", persona: PERSONAS.careful, color: "#4ade80" },
    { name: "average", persona: PERSONAS.average, color: "#60a5fa" },
    { name: "fast", persona: PERSONAS.fast, color: "#fb7185" },
  ].map((p) => ({
    ...p,
    delays: planTyping(text, { rng: new Rng(21), persona: p.persona, how: "type" })
      .steps.filter((s) => !s.isCorrection).map((s) => s.delayMs),
  }));
  const binSize = 50;
  const binCount = Math.ceil(Math.max(...personas.flatMap((p) => p.delays), 1) / binSize);
  const counts = personas.map((p) => Array.from({ length: binCount }, (_, bin) =>
    p.delays.filter((d) => Math.floor(d / binSize) === bin).length
  ));
  const maxCount = Math.max(...counts.flat(), 1);
  const project = scale(width, height, m.left, m.top, m.right, m.bottom);
  const groupWidth = (width - m.left - m.right) / binCount;
  const barWidth = groupWidth / (personas.length + 1);
  const bars: string[] = [];
  for (let bin = 0; bin < binCount; bin++) {
    for (let p = 0; p < personas.length; p++) {
      const [x] = project(bin * binSize, [0, binCount * binSize], [0, maxCount]);
      const [, y] = project(counts[p]![bin]!, [0, maxCount], [0, maxCount]);
      const base = height - m.bottom;
      bars.push(`<rect x="${(x! + barWidth * (p + 0.2)).toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${(base - y).toFixed(1)}" rx="2" fill="${personas[p]!.color}"/>`);
    }
  }
  const xTicks = Array.from({ length: 6 }, (_, i) => `${Math.round((binCount * binSize * i) / 5)}ms`);
  const yTicks = Array.from({ length: 6 }, (_, i) => String(Math.round((maxCount * i) / 5))).reverse();
  const body = [
    axes(width, height, m.left, m.top, m.right, m.bottom, xTicks, yTicks),
    legend(personas.map((p) => ({ label: p.name, color: p.color })), 340, 22),
    ...bars,
  ].join("\n  ");
  await writeFile(`${OUT}typing-histogram.svg`, svgDoc("Typing delays by persona", width, height, body));
}

console.table(series.map((s, i) => ({
  scenario: s.label,
  duration_ms: s.points.reduce((sum, p) => sum + p.dtMs, 0),
  samples: s.points.length,
  corrections: s.corrections,
  arc_px: Math.round(s.arcPx),
  overshoot_px: Math.round(Math.abs(s.overshootPx)),
  old_index: i === 0 ? "baseline" : "Phase 5-v3",
})));
console.log(`Wrote ${OUT}mouse-paths.svg, mouse-speed.csv, velocity-profiles.svg, typing-histogram.svg`);
