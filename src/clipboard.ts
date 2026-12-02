import { runCommand, runRaw, sleep, spawnDetachedWithInput } from "./lib.js";

/** Raw clipboard contents; null means empty or unreadable. */
export interface SavedClipboard {
  data: Buffer | null;
}

const WAIT_MS = 30;
const WAIT_ATTEMPTS = 20;

async function currentClipboard(): Promise<Buffer | null> {
  try {
    const r = await runRaw("wl-paste", ["--no-newline"], {
      timeoutMs: 5000,
      maxBytes: 2_000_000,
    });
    return r.code === 0 && r.stdout.length > 0 ? r.stdout : null;
  } catch {
    return null;
  }
}

/** Save the selection before the agent temporarily replaces it for a paste. */
export async function saveClipboard(): Promise<SavedClipboard> {
  return { data: await currentClipboard() };
}

async function waitForClipboard(expected: Buffer | null): Promise<boolean> {
  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt++) {
    await sleep(WAIT_MS);
    const current = await currentClipboard();
    if (expected === null ? current === null : current?.equals(expected)) return true;
  }
  return false;
}

/**
 * Set (or clear) the Wayland selection and wait until wl-copy actually owns it.
 * Waiting avoids pasting the previous clipboard when wl-copy forks slowly.
 */
export async function writeClipboard(data: string | Buffer | null): Promise<boolean> {
  const expected = data === null || data.length === 0
    ? null
    : typeof data === "string" ? Buffer.from(data, "utf8") : data;

  if (expected === null) {
    const r = await runCommand("wl-copy", ["--clear"], { timeoutMs: 5000 });
    return r.code === 0 && await waitForClipboard(null);
  }

  const pid = spawnDetachedWithInput("wl-copy", [], expected);
  if (pid < 0) return false;
  return await waitForClipboard(expected);
}

/** Put the user's previous selection back, including the empty case. */
export async function restoreClipboard(saved: SavedClipboard): Promise<boolean> {
  return await writeClipboard(saved.data);
}
