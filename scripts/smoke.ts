import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { charSpec } from "../src/tools/input.js";
import { UNTRUSTED_SCREEN_NOTE } from "../src/lib.js";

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

await client.close();
console.log(failed ? `SMOKE FAILED (${failed})` : "SMOKE PASSED");
process.exit(failed ? 1 : 0);
