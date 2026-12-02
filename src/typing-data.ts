/** v4 typing model types and local loaders. No raw keystrokes are stored. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, TYPING_MODEL_FILE } from "./config.js";

export interface TimingStats { mu: number; sigma: number; n: number }
export interface TypingModel {
  version: 1;
  source?: string;
  /** Bigram -> inter-key interval statistics in log milliseconds. */
  bigrams: Record<string, TimingStats>;
  /** Key -> hold duration statistics in log milliseconds. */
  holds: Record<string, TimingStats>;
  /** Bigram -> probability that the next key is pressed before release. */
  rollover: Record<string, number>;
  /** Word-boundary and punctuation pauses in log milliseconds. */
  wordPauses: TimingStats;
  punctPauses: TimingStats;
  /** Overall IKI statistics used when a bigram has too few observations. */
  overall: TimingStats;
  /** Weighted mean WPM of the source population; used for persona normalization. */
  referenceWpm: number;
  /** Histogram of typer speeds: index = wpm / 5, value = participants. */
  wpmHistogram: number[];
  /** Log-space distribution of consecutive keystrokes per burst. */
  bursts?: TimingStats;
}

export interface PersonalTypingStats {
  version: 1;
  /** Finger-class pairs such as "L:R" -> IKI statistics. */
  ikis: Record<string, TimingStats>;
  /** Finger class -> hold statistics. */
  holds: Record<string, TimingStats>;
  rollover: number;
  samples: number;
}

export const PERSONAL_TYPING_FILE = join(CONFIG_DIR, "typing-personal.json");

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function loadTypingModel(): TypingModel | null {
  const model = readJson<TypingModel>(TYPING_MODEL_FILE);
  return model?.version === 1 && model.bigrams && model.holds ? model : null;
}

export function loadPersonalTyping(): PersonalTypingStats | null {
  const stats = readJson<PersonalTypingStats>(PERSONAL_TYPING_FILE);
  return stats?.version === 1 && stats.ikis ? stats : null;
}
