import { appendFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, normalize, resolve, sep } from "node:path";

export const HOME = homedir();

export const CONFIG_DIR = resolve(
  process.env.COMPUTER_USE_CONFIG_DIR || join(HOME, ".config", "computer-use-mcp")
);
export const DISABLE_FILE = join(CONFIG_DIR, "disabled");
export const AUDIT_FILE = join(CONFIG_DIR, "audit.jsonl");
/** Human-readable change log: one Markdown file per agent modification. */
export const EDITAGENT_DIR = join(HOME, "editagent");
/** Same cursor shape as the user's theme, but red. */
export const AGENT_CURSOR_THEME = "XCursor-Pro-Hyprcursor-Red";
export const AGENT_CURSOR_DIR = join(HOME, ".local", "share", "icons", AGENT_CURSOR_THEME, "hyprcursors");

mkdirSync(CONFIG_DIR, { recursive: true });
mkdirSync(EDITAGENT_DIR, { recursive: true });

function expandHome(p: string): string {
  if (p === "~") return HOME;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(HOME, p.slice(2));
  return p;
}

const envRoots = process.env.COMPUTER_USE_ALLOWED_ROOTS;
export const ALLOWED_ROOTS: string[] = (
  envRoots
    ? envRoots.split(":").filter(Boolean)
    : [
        join(HOME, "Desktop"),
        join(HOME, "Documents"),
        join(HOME, "Downloads"),
        join(HOME, "Pictures"),
        join(HOME, "Videos"),
        join(HOME, "Music"),
        tmpdir(),
        CONFIG_DIR,
        EDITAGENT_DIR,
      ]
).map((p) => resolve(expandHome(p)));

const envAllowlist = process.env.COMPUTER_USE_SHELL_ALLOWLIST;
export const SHELL_ALLOWLIST: string[] | undefined = envAllowlist
  ? envAllowlist.split(",").map((s) => s.trim()).filter(Boolean)
  : undefined;

export const REQUIRE_CONFIRM = process.env.COMPUTER_USE_REQUIRE_CONFIRM === "1";
export const CONFIRM_TOKEN = process.env.COMPUTER_USE_CONFIRM_TOKEN || "";
export const AUDIT_ENABLED = process.env.COMPUTER_USE_AUDIT !== "0";
export const COMMAND_TIMEOUT_MS = Number(process.env.COMPUTER_USE_COMMAND_TIMEOUT_MS || 20000);

export const AGENT_CURSOR_ENABLED = process.env.COMPUTER_USE_AGENT_CURSOR !== "0";
export const AGENT_CURSOR_IDLE_MS = Number(process.env.COMPUTER_USE_CURSOR_IDLE_MS || 8000);
/** Treat consecutive input calls within this window as one agent burst. */
export const AGENT_BURST_MS = Math.max(500, Math.min(60000, Number(process.env.COMPUTER_USE_AGENT_BURST_MS || 15000)));
export const AGENT_CURSOR_STEPS = Math.max(2, Math.min(40, Number(process.env.COMPUTER_USE_CURSOR_STEPS || 24)));
/** Longer than the old 260ms default so pointer motion stays visible. */
export const AGENT_MOVE_DURATION_MS = Math.max(0, Math.min(3000, Number(process.env.COMPUTER_USE_MOVE_DURATION_MS || 500)));
/** Modifiers used to paste non-Latin text; terminals usually need "ctrl shift". */
export const PASTE_MODIFIERS = process.env.COMPUTER_USE_PASTE_MODIFIERS || "ctrl";
/** Small pause between typed characters so typing is visible rather than instantaneous. */
export const TYPE_GAP_MS = Math.max(0, Math.min(200, Number(process.env.COMPUTER_USE_TYPE_GAP_MS || 18)));
/** Default OCR language; Arabic works when `tesseract-data-ara` is installed. */
export const OCR_LANGUAGE = process.env.COMPUTER_USE_OCR_LANGUAGE || "eng";
/** Tesseract starts far faster with one thread than with its default thread pool. */
export const OCR_THREAD_LIMIT = process.env.COMPUTER_USE_OCR_THREAD_LIMIT || "1";

/** Wait until the user has stopped moving/clicking/typing before taking control. */
export const USER_IDLE_MS = Math.max(100, Number(process.env.COMPUTER_USE_USER_IDLE_MS || 250));
export const USER_IDLE_MAX_WAIT_MS = Math.max(USER_IDLE_MS, Number(process.env.COMPUTER_USE_USER_IDLE_MAX_WAIT_MS || 1500));
/** Send a desktop notification before the first input of an agent burst. */
export const PERMISSION_NOTIFY_ENABLED = process.env.COMPUTER_USE_PERMISSION_NOTIFY !== "0";
/** Close the permission notice explicitly after this delay; also used as `expire_timeout`. */
export const PERMISSION_NOTIFY_MS = Math.max(1000, Number(process.env.COMPUTER_USE_PERMISSION_NOTIFY_MS || 30000));
/** Close apps that the agent launched once it has been idle for this long. */
export const AGENT_APP_IDLE_MS = Math.max(5000, Number(process.env.COMPUTER_USE_APP_IDLE_MS || 60000));
export const AGENT_CLOSE_APPS = process.env.COMPUTER_USE_CLOSE_APPS !== "0";

const SENSITIVE = [
  ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config/gh", ".netrc",
  ".env", "id_rsa", "id_ed25519", "credentials", "private_key", ".password-store",
];

export function isDisabled(): boolean {
  return process.env.COMPUTER_USE_DISABLED === "1" || existsSync(DISABLE_FILE);
}

export function pathAllowed(inputPath: string): { ok: true; path: string } | { ok: false; reason: string } {
  const expanded = resolve(expandHome(inputPath));
  const normalized = normalize(expanded);
  if (SENSITIVE.some((s) => normalized.split(/[\\/]/).includes(s) || normalized.includes(`/${s}`))) {
    return { ok: false, reason: `Path is inside a protected/sensitive location: ${normalized}` };
  }
  let candidate = normalized;
  try {
    candidate = realpathSync(normalized);
  } catch {
    // Path does not exist yet — the parent must still be inside an allowed root.
  }
  const inside = ALLOWED_ROOTS.some((root) => candidate === root || candidate.startsWith(root + sep));
  if (!inside) {
    return {
      ok: false,
      reason: `Path is outside allowed roots. Allowed: ${ALLOWED_ROOTS.join(", ")}`,
    };
  }
  return { ok: true, path: candidate };
}

export function checkConfirm(token?: string): string | null {
  if (!REQUIRE_CONFIRM) return null;
  if (!token) return "This action requires confirmation. Pass confirm_token=<token>.";
  if (!CONFIRM_TOKEN) return "COMPUTER_USE_CONFIRM_TOKEN is not configured; confirmation cannot be verified.";
  if (token !== CONFIRM_TOKEN) return "confirm_token does not match.";
  return null;
}

export function checkShell(command: string): string | null {
  if (!SHELL_ALLOWLIST) return null;
  const exe = command.trim().split(/\s+/)[0]?.split("/").pop() || "";
  if (!SHELL_ALLOWLIST.includes(exe)) {
    return `Command '${exe}' is not in COMPUTER_USE_SHELL_ALLOWLIST. Allowed: ${SHELL_ALLOWLIST.join(", ")}`;
  }
  return null;
}

export type AuditEntry = Record<string, unknown>;

/** Tools that actually change something on the desktop or in files. */
const MUTATING_TOOLS = new Set([
  "write_file", "append_file", "copy_file", "move_file", "delete_file",
  "set_clipboard", "clear_clipboard", "paste_clipboard",
  "type_text", "press_key", "mouse_click", "mouse_scroll", "mouse_drag",
  "open_app", "open_url", "close_window", "kill_window",
  "move_window_to_workspace", "resize_window", "toggle_window_floating",
  "set_window_fullscreen", "center_window", "focus_workspace", "rename_workspace",
  "set_volume", "set_mute", "media_control", "control_service", "run_command",
  "send_notification", "set_agent_cursor", "set_enabled", "finish_agent_session",
]);

let editSeq = 0;

function recordEdit(tool: string, details: AuditEntry, ok: boolean): void {
  try {
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    editSeq += 1;
    const safeTool = tool.replace(/[^a-z0-9_-]/gi, "_");
    const file = join(EDITAGENT_DIR, `${stamp}-${String(editSeq).padStart(3, "0")}-${safeTool}.md`);
    const body = [
      "---",
      `time: ${now.toISOString()}`,
      `tool: ${tool}`,
      `success: ${ok}`,
      "---",
      "",
      `# ${tool}`,
      "",
      "```json",
      JSON.stringify(details, null, 2).slice(0, 20_000),
      "```",
      "",
    ].join("\n");
    writeFileSync(file, body, "utf8");
    appendFileSync(join(EDITAGENT_DIR, "INDEX.md"), `- [${now.toISOString()}] ${tool} → \`${file}\`\n`, "utf8");
  } catch {
    // Logging must never break the tool call.
  }
}

export function audit(tool: string, details: AuditEntry, ok = true): void {
  if (!AUDIT_ENABLED) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), tool, ok, ...details });
  try {
    appendFileSync(AUDIT_FILE, line + "\n", "utf8");
  } catch {
    // Auditing must never break a tool call.
  }
  if (MUTATING_TOOLS.has(tool)) recordEdit(tool, details, ok);
}
