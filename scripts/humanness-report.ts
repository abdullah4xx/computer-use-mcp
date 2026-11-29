/**
 * v4 layer 4: statistical humanness report.
 *
 * Reads only local data files, compares generated motions against a stable
 * 80/20 held-out split, checks bigram correlation, writes a self-contained A/B
 * HTML deck, and verifies the golden seed snapshot. It never touches the
 * desktop and never sends input.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, CORPUS_FILE, TYPING_MODEL_FILE } from "../src/config.js";
import {
  buildAbDeck, featureDistances, generateHeldOut, goldenRegression,
  HUMANNESS_SEED, renderAbTestHtml, splitStrokes, typingBigramPearson,
} from "../src/humanness.js";
import { loadMotionCorpus } from "../src/motion-data.js";
import { loadTypingModel } from "../src/typing-data.js";

const AB_FILE = join(CONFIG_DIR, "ab-test.html");
const REPORT_FILE = join(CONFIG_DIR, "humanness-report.json");
const lines: string[] = [];

function say(text = ""): void {
  lines.push(text);
  console.log(text);
}

say("# Humanness report");
say(`seed: ${HUMANNESS_SEED}`);
say(`corpus: ${CORPUS_FILE}`);
say(`typing model: ${TYPING_MODEL_FILE}`);
say();

let failures = 0;
const summary: Record<string, unknown> = { seed: HUMANNESS_SEED };

const golden = goldenRegression();
summary.golden = golden;
say(`golden snapshot: ${golden.digest} ${golden.pass ? "PASS" : "FAIL"}`);
if (!golden.pass) failures += 1;
say();

const corpus = loadMotionCorpus();
if (!corpus) {
  say("motion distances: SKIP (corpus.json missing; v3 parametric fallback)");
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
        `  ${distance.feature.padEnd(15)} baseline=${String(distance.realBaseline).padStart(8)}` +
        ` generated=${String(distance.generated).padStart(8)}` +
        ` ratio=${String(distance.ratio).padStart(6)} ${distance.pass ? "PASS" : "FAIL"}`
      );
    }
    say(`motion distances: ${pass ? "PASS" : "FAIL"} (each ratio <= 1.5x real-vs-real)`);
    if (!pass) failures += 1;

    if (test.length >= 10 && generated.length >= 10) {
      const deck = buildAbDeck(test, generated);
      writeFileSync(AB_FILE, renderAbTestHtml(deck), "utf8");
      summary.abDeck = { file: AB_FILE, traces: deck.length };
      say(`A/B deck: ${AB_FILE} (${deck.length} traces; manual guess accuracy must be <= 60%)`);
    } else {
      say("A/B deck: SKIP (need 10 held-out strokes and 10 generated paths)");
    }
  }
}
say();

const typing = loadTypingModel();
if (!typing) {
  say("typing bigram correlation: SKIP (typing model missing; v3 fallback)");
} else {
  const result = typingBigramPearson(typing);
  summary.typing = result;
  say(`typing bigram Pearson: r=${result.r} pairs=${result.pairs} ${result.pass ? "PASS" : "FAIL"}`);
  if (!result.pass) failures += 1;
}

writeFileSync(REPORT_FILE, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
say();
say(`report json: ${REPORT_FILE}`);
say(failures === 0 ? "HUMANNESS REPORT PASSED" : `HUMANNESS REPORT FAILED (${failures} gate(s))`);
process.exitCode = failures === 0 ? 0 : 1;
