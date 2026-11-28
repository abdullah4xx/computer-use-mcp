import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { charSpec } from "../src/tools/input.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
});

const client = new Client({ name: "computer-use-smoke", version: "1.0.0" });
await client.connect(transport);

const listed = await client.listTools();
const names = listed.tools.map((t) => t.name);
console.log(`TOOLS (${names.length}):`, names.join(", "));

const checks: Array<[string, Record<string, unknown>]> = [
  ["get_status", {}],
  ["get_cursor_state", {}],
  ["get_screen_size", {}],
  ["list_windows", { limit: 3 }],
  ["list_workspaces", {}],
  ["get_mouse_position", {}],
  ["list_audio_devices", { kind: "sinks" }],
];

let failed = 0;
const unmapped = Array.from({ length: 0x5f }, (_, i) => String.fromCharCode(0x20 + i))
  .filter((ch) => !charSpec(ch).key);
if (unmapped.length) {
  failed++;
  console.log(`FAIL charSpec: unmapped printable characters: ${unmapped.map((c) => JSON.stringify(c)).join(" ")}`);
} else {
  console.log("OK   charSpec: all printable ASCII characters have key mappings");
}
for (const [name, args] of checks) {
  try {
    const result: any = await client.callTool({ name, arguments: args });
    const text = (result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ").slice(0, 180);
    console.log(`${result?.isError ? "FAIL" : "OK  "} ${name}: ${text.replace(/\n/g, " ")}`);
    if (result?.isError) failed++;
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

await client.close();
console.log(failed ? `SMOKE FAILED (${failed})` : "SMOKE PASSED");
process.exit(failed ? 1 : 0);
