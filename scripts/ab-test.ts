/**
 * v4 layer 4.2: build the blind A/B HTML deck. Pure statistics plus one local
 * file write to out/ab-test.html. Nothing here touches the desktop or sends
 * input; the 10 real and 10 generated traces are shuffled deterministically.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { AB_TEST_FILE, OUT_DIR } from "../src/config.js";
import {
  buildAbDeck, generateHeldOut, renderAbTestHtml, splitStrokes, type AbItem,
} from "../src/humanness.js";
import { loadMotionCorpus } from "../src/motion-data.js";
import type { MotionCorpus } from "../src/motion-data.js";

/** Returns 10 real + 10 generated traces, or null when there is too little data. */
export function buildAbDeckFromCorpus(corpus: MotionCorpus): AbItem[] | null {
  const { train, test } = splitStrokes(corpus.strokes);
  if (train.length < 5 || test.length < 10) return null;
  const generated = generateHeldOut(test, train, corpus);
  if (generated.length < 10) return null;
  return buildAbDeck(test, generated);
}

export function writeAbTest(deck: AbItem[], file = AB_TEST_FILE): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderAbTestHtml(deck), "utf8");
  return file;
}

function main(): void {
  if (process.argv.includes("--help")) {
    console.log("Usage: pnpm run ab:test (reads CONFIG_DIR/corpus.json, writes out/ab-test.html)");
    return;
  }
  const corpus = loadMotionCorpus();
  if (!corpus) {
    console.log("AB TEST SKIP: corpus.json is missing (v3 parametric fallback).");
    return;
  }
  const deck = buildAbDeckFromCorpus(corpus);
  if (!deck) {
    console.log("AB TEST SKIP: need at least 5 training and 10 held-out strokes.");
    return;
  }
  const file = writeAbTest(deck);
  const real = deck.filter((item) => item.kind === "real").length;
  const generated = deck.length - real;
  console.log(`AB TEST READY: ${file} (${real} real + ${generated} generated traces).`);
  console.log("Reveal the answers only after guessing all traces; target accuracy <= 60%.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
