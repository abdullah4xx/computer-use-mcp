/**
 * Pure/local helpers for file transfer verification. No desktop input and no
 * writes outside paths the caller already validated.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Stats } from "node:fs";

export type TransferCheck = "exists" | "size" | "sha256";
export type SourceExpectation = "kept" | "removed" | "any";

export interface TransferRow {
  file: string;
  exists: boolean;
  size: number | null;
  match: boolean;
  source: "kept" | "removed" | "unknown";
  reason?: string;
}

/** Wait until size and mtime stop changing, so large copies are not judged early. */
export async function waitForStableStat(
  path: string, timeoutMs = 15_000, settleMs = 200
): Promise<Stats | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let signature: string | null = null;
  let changedAt = Date.now();
  let last: Stats | null = null;
  for (;;) {
    const current = await stat(path).catch(() => null);
    if (current) {
      last = current;
      const next = `${current.size}:${current.mtimeMs}`;
      if (next !== signature) {
        signature = next;
        changedAt = Date.now();
      } else if (Date.now() - changedAt >= settleMs) {
        return current;
      }
    }
    if (Date.now() >= deadline) return last;
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(10, deadline - Date.now()))));
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function entryCount(path: string, stats: Stats): Promise<number | null> {
  if (!stats.isDirectory()) return null;
  try {
    return (await readdir(path)).length;
  } catch {
    return null;
  }
}

export async function verifyTransferItem(
  source: string,
  destDir: string,
  check: TransferCheck,
  expectSource: SourceExpectation,
  timeoutMs = 15_000
): Promise<TransferRow> {
  const destination = join(destDir, basename(source));
  const file = basename(source);
  const destinationStat = await waitForStableStat(destination, timeoutMs);
  const exists = !!destinationStat;
  const sourceStat = await stat(source).catch(() => null);
  const sourceState: TransferRow["source"] = sourceStat ? "kept" : sourceStat === null ? "removed" : "unknown";
  let match = exists;
  let reason: string | undefined;
  let size: number | null = destinationStat?.size ?? null;

  if (check === "size" && exists && destinationStat) {
    const sourceEntries = sourceStat ? await entryCount(source, sourceStat) : null;
    const destEntries = await entryCount(destination, destinationStat);
    if (sourceEntries !== null && destEntries !== null) {
      size = destEntries;
      match = sourceEntries === destEntries;
    } else if (sourceStat) {
      match = sourceStat.size === destinationStat.size;
    }
  } else if (check === "sha256") {
    if (exists && sourceStat && sourceStat.isFile() && destinationStat?.isFile()) {
      const [sourceHash, destHash] = await Promise.all([sha256File(source), sha256File(destination)]);
      match = sourceHash === destHash;
      if (!match) reason = "sha256 mismatch";
    } else {
      match = false;
      reason = "sha256 needs the source to remain readable and both paths to be files";
    }
  }

  if (expectSource === "kept" && sourceState !== "kept") {
    match = false;
    reason = reason || "source was not kept";
  }
  if (expectSource === "removed" && sourceState !== "removed") {
    match = false;
    reason = reason || "source was not removed";
  }
  if (!exists) reason = reason || "destination missing";
  return { file, exists, size, match, source: sourceState, reason };
}

/** Copy into a directory, verify by size, and leave the source untouched. */
export async function safeCopy(
  source: string, destination: string, timeoutMs = 5000
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const sourceStat = await stat(source);
    await mkdir(destination, { recursive: true });
    const target = join(destination, basename(source));
    if (sourceStat.isDirectory()) await cp(source, target, { recursive: true });
    else await copyFile(source, target);
    const row = await verifyTransferItem(source, destination, "size", "kept", timeoutMs);
    if (!row.match) return { ok: false, reason: row.reason || "destination size mismatch" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Copy, verify by size, then remove the source; never delete on failed verification. */
export async function safeMove(
  source: string, destination: string, timeoutMs = 5000
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const sourceStat = await stat(source);
    await mkdir(dirname(destination), { recursive: true });
    if (sourceStat.isDirectory()) await cp(source, destination, { recursive: true });
    else await copyFile(source, destination);
    const row = await verifyTransferItem(source, dirname(destination), "size", "kept", timeoutMs);
    if (!row.match) return { ok: false, reason: row.reason || "destination size mismatch" };
    await rm(source, { recursive: sourceStat.isDirectory(), force: false });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

const CONFLICT_WORDS = [
  "replace", "conflict", "overwrite", "exists", "skip",
  "استبدال", "تعارض", "موجود", "تخطي",
];

/** Detect a file-manager conflict dialog from window titles and optional button text. */
export function detectConflictDialog(
  windows: Array<{ title?: string; class?: string }>, extraText = ""
): { title: string; matched: string } | null {
  const haystack = `${extraText}\n${windows.map((w) => `${w.title || ""} ${w.class || ""}`).join("\n")}`.toLowerCase();
  const matched = CONFLICT_WORDS.find((word) => haystack.includes(word));
  return matched ? { title: windows.map((w) => w.title || "").find((t) => t.toLowerCase().includes(matched)) || matched, matched } : null;
}
