/**
 * Live Hyprland proof: move the pointer through operator_action, save the frames
 * and prove that pixels around the destination changed. No desktop input is
 * sent until wait_for_user_idle reports the user is idle.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { runRaw, sleep } from "../src/lib.js";

const BEFORE = "/tmp/opencode/cursor-before.png";
const AFTER = "/tmp/opencode/cursor-after.png";
const TARGET = { x: 500, y: 400 };

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
});
const client = new Client({ name: "computer-use-cursor-proof", version: "1.0.0" });
await client.connect(transport);

async function textOf(result: any): Promise<string> {
  return (result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}

async function cropHash(path: string): Promise<string> {
  const r = await runRaw("magick", [path, "-crop", `80x80+${TARGET.x - 40}+${TARGET.y - 40}`, "+repage", "png:-"], {
    maxBytes: 4_000_000, timeoutMs: 10_000,
  });
  if (r.code !== 0 || !r.stdout.length) throw new Error(r.stderr.trim() || "magick crop failed");
  return createHash("sha256").update(r.stdout).digest("hex");
}

try {
  const idle = await client.callTool({ name: "wait_for_user_idle", arguments: { max_wait_ms: 12_000 } });
  if (idle.isError) throw new Error(await textOf(idle));
  console.log("IDLE:", await textOf(idle));
  await sleep(700); // USER_ACTIVE_WINDOW_MS can be larger than USER_IDLE_MS; do not race it.

  await client.callTool({ name: "take_screenshot", arguments: { format: "png", include_image: false, save_path: BEFORE } });
  const beforeHash = await cropHash(BEFORE);

  const action = await client.callTool({
    name: "operator_action",
    arguments: {
      action: "mouse_move",
      x: TARGET.x, y: TARGET.y,
      path_model: "curved",
      window: "activewindow",
      verify: true,
      include_cursor: true,
      verify_delay_ms: 120,
    },
  });
  console.log("ACTION:", await textOf(action));
  if (action.isError) throw new Error(await textOf(action));

  await client.callTool({ name: "take_screenshot", arguments: { format: "png", include_image: false, save_path: AFTER } });
  const afterHash = await cropHash(AFTER);
  const position = await client.callTool({ name: "get_mouse_position", arguments: {} });
  console.log("POSITION:", await textOf(position));

  const rawBefore = await readFile(BEFORE);
  const rawAfter = await readFile(AFTER);
  console.log("FRAME_HASHES:", createHash("sha256").update(rawBefore).digest("hex"), createHash("sha256").update(rawAfter).digest("hex"));
  console.log("TARGET_CROP_HASHES:", beforeHash, afterHash);
  if (beforeHash === afterHash) {
    throw new Error("No visible pixel change around the destination; cursor proof failed.");
  }
  console.log("CURSOR PROOF PASSED: pixels near", TARGET, "changed after the visible mouse_move");
  console.log("SAVED:", BEFORE, AFTER);
} finally {
  await client.close();
}
