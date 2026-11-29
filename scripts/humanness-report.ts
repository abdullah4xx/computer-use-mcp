/**
 * v4 layer 4: statistical humanness report.
 *
 * Reads only local data files, compares generated output with a stable 80/20
 * held-out split, writes the animated A/B deck and golden snapshot to out/,
 * and never touches the desktop or sends input.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AB_TEST_FILE, CONFIG_DIR, CORPUS_FILE, GOLDEN_HUMANNESS_FILE,
  OUT_DIR, TYPING_MODEL_FILE,
} from "../src/config.js";
import {
  featureDistances, fittsComparison, generateHeldOut, goldenRegression,
  goldenSnapshot, HUMANNESS_SEED, splitStrokes, typingBigramPearson,
  typingDistributionReport,
} from "../src/humanness.js";
import { loadMotionCorpus } from "../src/motion-data.js";
import { loadTypingModel } from "../src/typing-data.js";
import { buildAbDeckFromCorpus, writeAbTest } from "./ab-test.js";

const REPORT_FILE = join(CONFIG_DIR, "humanness-report.json");
const lines: string[] = [];

function say(text = ""): void {
  lines.push(text);
  console.log(text);
}

function diffLines(expected: string, actual: string): string[] {
  const a = expected.trimEnd().split("\n");
  const b = actual.trimEnd().split("\n");
  const output: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      output.push(`line ${i + 1}: - ${JSON.stringify(a[i] ?? null)}`);
      output.push(`line ${i + 1}: + ${JSON.stringify(b[i] ?? null)}`);
      if (output.length >= 12) break;
    }
  }
  return output;
}

say("# Humanness report");
say(`seed: ${HUMANNESS_SEED}`);
say(`corpus: ${CORPUS_FILE}`);
say(`typing model: ${TYPING_MODEL_FILE}`);
say();

let failures = 0;
const summary: Record<string, unknown> = { seed: HUMANNESS_SEED };

const golden = goldenRegression();
const snapshotText = `${JSON.stringify(goldenSnapshot(), null, 2)}\n`;
mkdirSync(dirname(GOLDEN_HUMANNESS_FILE), { recursive: true });
if (!existsSync(GOLDEN_HUMANNESS_FILE)) {
  writeFileSync(GOLDEN_HUMANNESS_FILE, snapshotText, "utf8");
  say(`golden file created: ${GOLDEN_HUMANNESS_FILE}`);
}
const goldenFileText = readFileSync(GOLDEN_HUMANNESS_FILE, "utf8");
const goldenFileChanged = goldenFileText !== snapshotText;
const goldenDiff = goldenFileChanged
  ? diffLines(goldenFileText, snapshotText).slice(0, 12)
  : [];
summary.golden = { ...golden, fileChanged: goldenFileChanged };
say(`golden snapshot: ${golden.digest} ${golden.pass ? "PASS" : "FAIL"}`);
say(`golden file: ${GOLDEN_HUMANNESS_FILE} ${goldenFileChanged ? "CHANGED" : "PASS"}`);
for (const line of goldenDiff) say(`  ${line}`);
if (!golden.pass || goldenFileChanged) failures += 1;
say();

const corpus = loadMotionCorpus();
if (!corpus) {
  say("motion distances: SKIP (corpus.json missing; v3 parametric fallback)");
  say("Fitts comparison: SKIP (needs a local recorded corpus)");
  say("A/B deck: SKIP (needs a local recorded corpus)");
} else {
  const { train, test } = splitStrokes(corpus.strokes);
  say(`motion split: ${train.length} training / ${test.length} held-out strokes`);
  if (test.length < 3 || train.length < 5) {
    say("motion distances: SKIP (need at least 5 training and 3 held-out strokes)");
  } else {
    const generated = generateHeldOut(test, train, corpus);
    const distances = featureDistances(test, generated);
    const pass = distances.every((distance) => distance.pass);
    summary.motionPass = pass;
    summary.motion = distances;
    for (const distance of distances) {
      say(
        `  ${distance.feature.padEnd(18)} baseline=${String(distance.realBaseline).padStart(8)}` +
        ` generated=${String(distance.generated).padStart(8)}` +
        ` ratio=${String(distance.ratio).padStart(6)} ${distance.pass ? "PASS" : "FAIL"}`
      );
    }
    say(`motion distances: ${pass ? "PASS" : "FAIL"} (each ratio <= 1.5x real-vs-real)`);
    if (!pass) failures += 1;

    const fitts = fittsComparison(test, generated);
    summary.fitts = fitts;
    say(`Fitts real: a=${fitts.real.a} b=${fitts.real.b} R2=${fitts.real.r2}`);
    say(`Fitts generated: a=${fitts.generated.a} b=${fitts.generated.b} R2=${fitts.generated.r2} ${fitts.pass ? "PASS" : "FAIL"}`);
    if (!fitts.pass) failures += 1;

    const deck = buildAbDeckFromCorpus(corpus);
    if (deck) {
      const file = writeAbTest(deck, AB_TEST_FILE);
      summary.abDeck = { file, traces: deck.length };
      say(`A/B deck: ${file} (${deck.length} animated traces; manual guess accuracy must be <= 60%)`);
    } else {
      say("A/B deck: SKIP (need 10 held-out strokes and 10 generated paths)");
    }
  }
}
say();

const typing = loadTypingModel();
if (!typing) {
  say("typing metrics: SKIP (typing model missing; v3 fallback)");
} else {
  const bigram = typingBigramPearson(typing);
  summary.bigram = bigram;
  say(`typing bigram Pearson: r=${bigram.r} pairs=${bigram.pairs} ${bigram.pass ? "PASS" : "FAIL"}`);
  if (!bigram.pass) failures += 1;

  const distribution = typingDistributionReport(typing);
  summary.typingDistribution = distribution;
  const format = (name: string, d: { realBaseline: number; generated: number; ratio: number; pass: boolean; samples: number }) =>
    `${name}: KS=${d.generated} baseline=${d.realBaseline} ratio=${d.ratio} n=${d.samples} ${d.pass ? "PASS" : "FAIL"}`;
  say(format("typing IKI ", distribution.iki));
  say(format("typing hold", distribution.hold));
  if (distribution.burstsAvailable) {
    say(format("typing burst", distribution.bursts));
  } else {
    say("typing burst: SKIP (no burst statistics in the model)");
  }
  say(`typing rollover: real=${distribution.rollover.real} generated=${distribution.rollover.generated} ${distribution.rollover.pass ? "PASS" : "FAIL"}`);
  if (!distribution.iki.pass || !distribution.hold.pass || !distribution.rollover.pass) failures += 1;
  if (distribution.burstsAvailable && !distribution.bursts.pass) failures += 1;
}

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(REPORT_FILE, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
say();
say(`report json: ${REPORT_FILE}`);
say(failures === 0 ? "HUMANNESS REPORT PASSED" : `HUMANNESS REPORT FAILED (${failures} gate(s))`);
process.exitCode = failures === 0 ? 0 : 1;
