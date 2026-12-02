import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const LIMITS = { total: 70000, perTool: 2500, group: 3500 };
const BUDGET_FILE = "token-budget.json";

async function main() {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], cwd: process.cwd() });
  const client = new Client({ name: "token-budget", version: "1.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const rows = tools.map(t => {
    const bytes = Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    return { name: t.name, bytes };
  }).sort((a, b) => b.bytes - a.bytes);
  const total = rows.reduce((s, r) => s + r.bytes, 0);
  console.log(`TOOLS ${rows.length}  TOTAL_BYTES ${total}  ~TOKENS ${Math.round(total / 3.5)}`);
  for (const r of rows.slice(0, 20)) console.log(`${String(r.bytes).padStart(5)}  ${r.name}`);
  let failed = 0;
  if (total > LIMITS.total) { console.log(`FAIL total ${total} > ${LIMITS.total}`); failed++; }
  for (const r of rows) {
    const lim = r.name.includes("_") && ["window_layout","workspace_ctl","display_ctl","keyboard_ctl","text_edit","browser_action","file_ops","audio_ctl","net_ctl","power_ctl","agent_ctl","vision_ctl"].includes(r.name) ? LIMITS.group : LIMITS.perTool;
    if (r.bytes > lim) { console.log(`FAIL ${r.name} ${r.bytes} > ${lim}`); failed++; }
  }
  const snapshot = { total, tools: rows.length, limits: LIMITS, byName: Object.fromEntries(rows.map(r => [r.name, r.bytes])) };
  if (process.argv.includes("--write")) { writeFileSync(BUDGET_FILE, JSON.stringify(snapshot, null, 2)); console.log(`WROTE ${BUDGET_FILE}`); }
  else if (existsSync(BUDGET_FILE)) {
    const prev = JSON.parse(readFileSync(BUDGET_FILE, "utf8"));
    const delta = total - prev.total;
    console.log(`DELTA ${delta >= 0 ? "+" : ""}${delta} bytes vs baseline (${prev.total})`);
  } else {
    console.log(`NO_BASELINE (run with --write to create ${BUDGET_FILE})`);
  }
  await client.close();
  console.log(failed ? `TOKEN_BUDGET_FAILED ${failed}` : "TOKEN_BUDGET_PASSED");
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
