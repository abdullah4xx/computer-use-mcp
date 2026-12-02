import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

/**
 * R1 parity gate: the same safe call must have the same content shape in both
 * input modes, and human-mode text may not exceed agent-mode text by more than
 * 5% (plus a small fixed allowance for one-word mode labels).
 */
const TEXT_TOLERANCE = 1.05;
const FIXED_ALLOWANCE = 32;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  cwd: process.cwd(),
});
const client = new Client({ name: "computer-use-parity", version: "1.0.0" });
await client.connect(transport);

const initial: any = await client.callTool({ name: "get_mode", arguments: {} });
const initialMode = String(initial?.content?.[0]?.text || "").replace(/^.*?:\s*/, "").trim() || "human";

const SAFE: Array<[string, Record<string, unknown>]> = [
  ["get_screen_size", {}],
  ["get_mouse_position", {}],
  ["get_cursor_state", {}],
  ["get_keyboard_layout", {}],
  ["list_outputs", {}],
  ["list_workspaces", {}],
  ["list_apps", {}],
  ["operator_actions", {}],
  ["get_guide", {}],
  ["get_volume", {}],
  ["list_audio_devices", { kind: "sinks" }],
  ["list_media_players", {}],
  ["get_status", {}],
];

interface Sample {
  bytes: number;
  types: string;
  images: number;
  isError: boolean;
  text: string;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Sample> {
  const result: any = await client.callTool({ name, arguments: args });
  const content: any[] = result?.content ?? [];
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return {
    bytes: Buffer.byteLength(text),
    types: content.map((c) => c.type).join(","),
    images: content.filter((c) => c.type === "image").length,
    isError: Boolean(result?.isError),
    text,
  };
}

async function inMode(mode: "human" | "agent", name: string, args: Record<string, unknown>): Promise<Sample> {
  await client.callTool({ name: "set_mode", arguments: { mode, persist: false } });
  return callTool(name, args);
}

let failed = 0;
for (const [name, args] of SAFE) {
  try {
    const agent = await inMode("agent", name, args);
    const human = await inMode("human", name, args);
    const limit = Math.ceil(agent.bytes * TEXT_TOLERANCE + FIXED_ALLOWANCE);
    const problems: string[] = [];
    if (agent.types !== human.types) problems.push(`shape ${agent.types} != ${human.types}`);
    if (human.images > agent.images) problems.push(`human returned ${human.images} image(s), agent ${agent.images}`);
    if (human.bytes > limit) problems.push(`text ${human.bytes}B > ${limit}B (agent ${agent.bytes}B)`);
    if (agent.isError !== human.isError) problems.push(`isError ${agent.isError} != ${human.isError}`);
    console.log(
      `${problems.length ? "FAIL" : "OK  "} ${name.padEnd(22)} agent=${String(agent.bytes).padStart(5)}B ` +
      `human=${String(human.bytes).padStart(5)}B ${problems.join("; ")}`
    );
    if (problems.length) failed++;
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

await client.callTool({ name: "set_mode", arguments: { mode: initialMode, persist: false } });
await client.close();
console.log(failed ? `PARITY FAILED (${failed})` : "PARITY PASSED");
process.exit(failed ? 1 : 0);
