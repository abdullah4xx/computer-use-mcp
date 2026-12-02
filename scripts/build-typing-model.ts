/**
 * v4 layer 1.3: build a compact typing model from the locally downloaded
 * Aalto 136M Keystrokes dataset.
 *
 * Run explicitly:
 *   pnpm run build:typing -- --dir /path/to/aalto/*_keystrokes.txt
 *
 * Only aggregate sufficient statistics are written to data/typing-model.json.
 * No raw keystrokes, typed characters, participant IDs or sentences are stored.
 */
import { createReadStream, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { TYPING_MODEL_FILE } from "../src/config.js";
import type { TimingStats, TypingModel } from "../src/typing-data.js";

interface Acc { n: number; sum: number; sq: number }
interface RolloverAcc { n: number; yes: number }

export interface AaltoRow {
  section: string;
  press: number;
  release: number;
  letter: string;
}

export interface TypingAggregate {
  bigrams: Map<string, Acc>;
  holds: Map<string, Acc>;
  rollover: Map<string, RolloverAcc>;
  wordPauses: Acc;
  punctPauses: Acc;
  overall: Acc;
  bursts: Acc;
  wpmHistogram: number[];
  files: number;
  sections: number;
}

const PUNCT = new Set([".", ",", "!", "?", ":", ";"]);
const MIN_IKI_MS = 30;
const MAX_IKI_MS = 5000;
/** A gap above this ends a burst for the 4.1 burst-length comparison. */
const BURST_GAP_MS = 750;
const MIN_HOLD_MS = 1;
const MAX_HOLD_MS = 1000;

function acc(): Acc {
  return { n: 0, sum: 0, sq: 0 };
}

function add(stat: Acc, value: number): void {
  if (!Number.isFinite(value)) return;
  stat.n += 1;
  stat.sum += value;
  stat.sq += value * value;
}

function addLog(stat: Acc, ms: number): void {
  if (ms > 0) add(stat, Math.log(ms));
}

function finish(stat: Acc): TimingStats {
  if (!stat.n) return { mu: 0, sigma: 0, n: 0 };
  const mu = stat.sum / stat.n;
  return {
    mu: Number(mu.toFixed(4)),
    sigma: Number(Math.sqrt(Math.max(0, stat.sq / stat.n - mu * mu)).toFixed(4)),
    n: stat.n,
  };
}

export function createTypingAggregate(): TypingAggregate {
  return {
    bigrams: new Map(),
    holds: new Map(),
    rollover: new Map(),
    wordPauses: acc(),
    punctPauses: acc(),
    overall: acc(),
    bursts: acc(),
    wpmHistogram: Array.from({ length: 51 }, () => 0),
    files: 0,
    sections: 0,
  };
}

/** Parse one tab-separated Aalto row. Header and malformed rows return null. */
export function parseAaltoLine(line: string): AaltoRow | null {
  if (!line) return null;
  const clean = line.replace(/^\uFEFF/, "");
  if (clean.startsWith("PARTICIPANT_ID")) return null;
  const fields = clean.split("\t");
  if (fields.length < 9) return null;
  const press = Number(fields[5]);
  const release = Number(fields[6]);
  if (!Number.isFinite(press) || !Number.isFinite(release)) return null;
  return {
    section: fields[1] ?? "",
    press,
    release,
    letter: fields[7] ?? "",
  };
}

function printable(letter: string): boolean {
  return letter.length === 1 && /^[\x20-\x7e]$/.test(letter);
}

function normalize(letter: string): string {
  return letter === " " ? "sp" : letter.toLowerCase();
}

function getAcc(map: Map<string, Acc>, key: string): Acc {
  let value = map.get(key);
  if (!value) {
    value = acc();
    map.set(key, value);
  }
  return value;
}

function getRollover(map: Map<string, RolloverAcc>, key: string): RolloverAcc {
  let value = map.get(key);
  if (!value) {
    value = { n: 0, yes: 0 };
    map.set(key, value);
  }
  return value;
}

/**
 * Accumulate one test section. Character presses are sorted by press time;
 * modifier rows are dropped, and the first press of a sentence is excluded
 * from IKI statistics because it contains a reading/planning pause.
 */
export function accumulateTypedRows(rows: AaltoRow[], agg: TypingAggregate): void {
  const keys = rows
    .filter((row) => printable(row.letter))
    .sort((a, b) => a.press - b.press || a.release - b.release);
  if (!keys.length) return;
  agg.sections += 1;

  for (let i = 0; i < keys.length; i++) {
    const row = keys[i]!;
    const holdMs = row.release - row.press;
    if (holdMs >= MIN_HOLD_MS && holdMs <= MAX_HOLD_MS) {
      addLog(getAcc(agg.holds, normalize(row.letter)), holdMs);
    }
    if (i === 0) continue;
    const previous = keys[i - 1]!;
    const iki = row.press - previous.press;
    if (iki < MIN_IKI_MS || iki > MAX_IKI_MS) continue;
    const key = normalize(previous.letter) + normalize(row.letter);
    addLog(getAcc(agg.bigrams, key), iki);
    addLog(agg.overall, iki);
    const roll = getRollover(agg.rollover, key);
    roll.n += 1;
    if (row.press < previous.release) roll.yes += 1;
    if (row.letter === " " && previous.letter !== " ") addLog(agg.wordPauses, iki);
    if (PUNCT.has(row.letter) || PUNCT.has(previous.letter)) addLog(agg.punctPauses, iki);
  }

  let burst = 1;
  for (let i = 1; i < keys.length; i++) {
    const gap = keys[i]!.press - keys[i - 1]!.press;
    if (gap >= MIN_IKI_MS && gap <= BURST_GAP_MS) burst += 1;
    else { addLog(agg.bursts, burst); burst = 1; }
  }
  addLog(agg.bursts, burst);

  const span = keys[keys.length - 1]!.press - keys[0]!.press;
  if (span > 0 && keys.length >= 5) {
    const wpm = (keys.length / 5) / (span / 60_000);
    if (wpm >= 0 && wpm < agg.wpmHistogram.length * 5) {
      agg.wpmHistogram[Math.floor(wpm / 5)]! += 1;
    }
  }
}

function referenceWpm(histogram: number[]): number {
  let total = 0;
  let weighted = 0;
  for (const [index, count] of histogram.entries()) {
    total += count;
    weighted += count * (index * 5 + 2.5);
  }
  return total ? Number((weighted / total).toFixed(2)) : 65;
}

function topEntries<T>(map: Map<string, T>, count: number, n: (value: T) => number): Array<[string, T]> {
  return [...map.entries()]
    .filter(([, value]) => n(value) >= 10)
    .sort((a, b) => n(b[1]) - n(a[1]) || a[0].localeCompare(b[0]))
    .slice(0, count);
}

/** Convert aggregate counters into a bounded JSON model (<400 KB in practice). */
export function buildTypingModel(agg: TypingAggregate, source = "Aalto 136M Keystrokes"): TypingModel {
  const bigrams: Record<string, TimingStats> = {};
  const holds: Record<string, TimingStats> = {};
  const rollover: Record<string, number> = {};
  for (const [key, value] of topEntries(agg.bigrams, 1400, (v) => v.n)) bigrams[key] = finish(value);
  for (const [key, value] of topEntries(agg.holds, 140, (v) => v.n)) holds[key] = finish(value);
  for (const [key, value] of topEntries(agg.rollover, 1400, (v) => v.n)) {
    rollover[key] = Number((value.yes / value.n).toFixed(3));
  }
  return {
    version: 1,
    source,
    bigrams,
    holds,
    rollover,
    wordPauses: finish(agg.wordPauses),
    punctPauses: finish(agg.punctPauses),
    overall: finish(agg.overall),
    referenceWpm: referenceWpm(agg.wpmHistogram),
    wpmHistogram: agg.wpmHistogram,
    bursts: finish(agg.bursts),
  };
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function readAaltoFiles(dir: string, limit: number, agg: TypingAggregate): Promise<void> {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith("_keystrokes.txt"))
    .sort()
    .slice(0, limit);
  if (!files.length) throw new Error(`No *_keystrokes.txt files in ${dir}`);
  for (const name of files) {
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    const sections = new Map<string, AaltoRow[]>();
    const reader = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of reader) {
      const row = parseAaltoLine(line);
      if (!row) continue;
      const list = sections.get(row.section);
      if (list) list.push(row);
      else sections.set(row.section, [row]);
    }
    for (const rows of sections.values()) accumulateTypedRows(rows, agg);
    agg.files += 1;
    if (agg.files % 1000 === 0) console.log(`${agg.files} files, ${agg.sections} sections`);
  }
}

async function main(): Promise<void> {
  const dir = arg("--dir") || process.env.COMPUTER_USE_AALTO_DIR;
  if (!dir || arg("--help")) {
    console.log("Usage: pnpm run build:typing -- --dir /path/to/aalto-keystrokes [--limit 1000]");
    return;
  }
  const limit = Math.max(1, Number(arg("--limit") || 200_000));
  const agg = createTypingAggregate();
  await readAaltoFiles(dir, limit, agg);
  const model = buildTypingModel(agg);
  mkdirSync(dirname(TYPING_MODEL_FILE), { recursive: true });
  writeFileSync(TYPING_MODEL_FILE, `${JSON.stringify(model)}\n`, "utf8");
  const size = statSync(TYPING_MODEL_FILE).size;
  console.log(`Wrote ${TYPING_MODEL_FILE}: ${Object.keys(model.bigrams).length} bigrams, ` +
    `${agg.sections} sections, ${agg.files} files, ${size} bytes, reference ${model.referenceWpm} wpm.`);
  if (size > 400_000) console.warn("Model exceeds 400 KB; rerun with a lower bigram cap.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
