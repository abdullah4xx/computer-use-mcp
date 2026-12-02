import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { charSpec } from "../src/tools/input.js";
import { runCommand, sleep, UNTRUSTED_SCREEN_NOTE } from "../src/lib.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
});

const client = new Client({ name: "computer-use-smoke", version: "1.0.0" });
await client.connect(transport);

const listed = await client.listTools();
const names = listed.tools.map((t) => t.name);
console.log(`TOOLS (${names.length}):`, names.join(", "));

let failed = 0;
const instructions = client.getInstructions() || "";
const instructionLines = instructions.split("\n").length;
if (!instructions || instructionLines > 25) {
  failed++;
  console.log(`FAIL instructions: ${instructionLines} line(s), expected 1-25`);
} else {
  console.log(`OK   instructions: ${instructionLines} line(s) passed at initialize`);
}

const checks: Array<[string, Record<string, unknown>]> = [
  ["get_status", {}],
  ["get_cursor_state", {}],
  ["get_screen_size", {}],
  ["list_windows", { limit: 3 }],
  ["list_workspaces", {}],
  ["get_mouse_position", {}],
  ["list_audio_devices", { kind: "sinks" }],
  ["window_layout", { action: "active" }],
  ["file_ops", { action: "list", path: process.cwd(), limit: 2 }],
  ["operator_sequence", { steps: [{ action: "wait", seconds: 0 }] }],
  ["screen_ctl", { action: "take_screenshot", params: {} }],
];

const unmapped = Array.from({ length: 0x5f }, (_, i) => String.fromCharCode(0x20 + i))
  .filter((ch) => !charSpec(ch).key);
if (unmapped.length) {
  failed++;
  console.log(`FAIL charSpec: unmapped printable characters: ${unmapped.map((c) => JSON.stringify(c)).join(" ")}`);
} else {
  console.log("OK   charSpec: all printable ASCII characters have key mappings");
}
const textByTool: Record<string, string> = {};
for (const [name, args] of checks) {
  try {
    const result: any = await client.callTool({ name, arguments: args });
    const fullText = (result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
    textByTool[name] = fullText;
    console.log(`${result?.isError ? "FAIL" : "OK  "} ${name}: ${fullText.slice(0, 180).replace(/\n/g, " ")}`);
    if (result?.isError) failed++;
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

for (const name of ["get_screen_size", "list_windows", "list_workspaces"]) {
  if (!textByTool[name]?.includes(UNTRUSTED_SCREEN_NOTE)) {
    failed++;
    console.log(`FAIL ${name}: missing untrusted-screen line`);
  }
}
try {
  const status = JSON.parse(textByTool.get_status || "{}");
  const missing = ["seed", "persona", "path_model", "flags"].filter((key) => !(key in status));
  if (missing.length) {
    failed++;
    console.log(`FAIL get_status: missing ${missing.join(", ")}`);
  } else {
    console.log(`OK   get_status: seed=${status.seed} persona=${status.persona} path_model=${status.path_model}`);
  }
} catch (e) {
  failed++;
  console.log(`FAIL get_status JSON: ${e instanceof Error ? e.message : String(e)}`);
}
try {
  const guide: any = await client.callTool({ name: "get_guide", arguments: {} });
  if (guide?.isError || !String(guide?.content?.[0]?.text || "").includes("Computer-use guide")) {
    failed++;
    console.log("FAIL get_guide: missing full guide");
  } else {
    console.log("OK   get_guide: fallback guide available");
  }
} catch (e) {
  failed++;
  console.log(`FAIL get_guide: ${e instanceof Error ? e.message : String(e)}`);
}

// Phase 10 read-only dependency probe. Capture tools must degrade, never crash.
for (const name of ["grim", "slurp", "wf-recorder", "ffmpeg", "ffprobe", "magick", "gdbus"]) {
  const probe = await runCommand("bash", ["-lc", `command -v -- ${name}`], { timeoutMs: 4000 });
  console.log(`${probe.code === 0 ? "OK  " : "MISS"} dependency ${name}`);
}

// A short capture-only recording; no mouse or keyboard input is sent.
const recPath = join(tmpdir(), "computer-use-smoke-rec.mp4");
try {
  const start: any = await client.callTool({
    name: "start_recording",
    arguments: { target: "full", fps: 5, max_seconds: 3, save_to: recPath },
  });
  if (start?.isError) {
    failed++;
    console.log(`FAIL start_recording: ${start?.content?.[0]?.text || "unknown error"}`);
  } else {
    await sleep(700);
    const stop: any = await client.callTool({ name: "stop_recording", arguments: {} });
    const stopText = String(stop?.content?.[0]?.text || "");
    console.log(`${stop?.isError ? "FAIL" : "OK  "} stop_recording: ${stopText.slice(0, 180).replace(/\n/g, " ")}`);
    if (stop?.isError) failed++;
    const info: any = await client.callTool({ name: "get_video_info", arguments: { path: recPath } });
    console.log(`${info?.isError ? "FAIL" : "OK  "} get_video_info: ${String(info?.content?.[0]?.text || "").slice(0, 120).replace(/\n/g, " ")}`);
    if (info?.isError) failed++;
  }
} catch (e) {
  failed++;
  console.log(`FAIL recording smoke: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  await unlink(recPath).catch(() => {});
}

await client.close();
console.log(failed ? `SMOKE FAILED (${failed})` : "SMOKE PASSED");
process.exit(failed ? 1 : 0);
