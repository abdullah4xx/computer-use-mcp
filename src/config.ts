import {
  appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const HOME = homedir();

export const CONFIG_DIR = resolve(
  process.env.COMPUTER_USE_CONFIG_DIR || join(HOME, ".config", "computer-use-mcp")
);
export const DISABLE_FILE = join(CONFIG_DIR, "disabled");
export const AUDIT_FILE = join(CONFIG_DIR, "audit.jsonl");
export const MODE_FILE = join(CONFIG_DIR, "mode");
// v4 data files. Raw recordings stay local under CONFIG_DIR and are never
// exposed through MCP tools or the audit log.
export const MOUSE_RAW_FILE = join(CONFIG_DIR, "mouse-raw.jsonl");
export const CORPUS_FILE = join(CONFIG_DIR, "corpus.json");
export const PERSONA_DATA_FILE = join(CONFIG_DIR, "persona.json");
export const OUT_DIR = resolve(fileURLToPath(new URL("../out", import.meta.url)));
export const AB_TEST_FILE = join(OUT_DIR, "ab-test.html");
export const GOLDEN_HUMANNESS_FILE = join(OUT_DIR, "golden-humanness.json");
// Phase 10 capture directories stay inside the existing Pictures/Videos roots.
export const SCREENSHOT_DIR = resolve(process.env.COMPUTER_USE_SCREENSHOT_DIR || join(HOME, "Pictures", "computer-use"));
export const VIDEO_DIR = resolve(process.env.COMPUTER_USE_VIDEO_DIR || join(HOME, "Videos", "computer-use"));
export const RECORD_MAX_SECONDS = Math.max(1, Math.min(3600, Number(process.env.COMPUTER_USE_RECORD_MAX_SECONDS || 300)));
export const TYPING_MODEL_FILE = fileURLToPath(new URL("../data/typing-model.json", import.meta.url));
/** Human-readable change log: one Markdown file per agent modification. */
export const EDITAGENT_DIR = join(HOME, "editagent");
/** Same cursor shape as the user's theme, but red. */
export const AGENT_CURSOR_THEME = "XCursor-Pro-Hyprcursor-Red";
export const AGENT_CURSOR_DIR = join(HOME, ".local", "share", "icons", AGENT_CURSOR_THEME, "hyprcursors");

mkdirSync(CONFIG_DIR, { recursive: true });

/** Human-readable change log is opt-in; the JSONL audit log is always available. */
export const EDITAGENT_ENABLED = process.env.COMPUTER_USE_EDITAGENT === "1";
if (EDITAGENT_ENABLED) mkdirSync(EDITAGENT_DIR, { recursive: true });

export type InputMode = "human" | "agent";

const DEFAULT_MODE: InputMode = process.env.COMPUTER_USE_MODE === "agent" ? "agent" : "human";

function loadMode(): InputMode {
  try {
    const saved = readFileSync(MODE_FILE, "utf8").trim();
    if (saved === "human" || saved === "agent") return saved;
  } catch {
    // No saved mode yet; use the environment default.
  }
  return DEFAULT_MODE;
}

let currentMode: InputMode = loadMode();

export function getMode(): InputMode {
  return currentMode;
}

/** By default the change is process-local; persist:true writes CONFIG_DIR/mode. */
export function setMode(mode: InputMode, persist = false): void {
  currentMode = mode;
  if (persist) writeFileSync(MODE_FILE, `${mode}\n`, "utf8");
}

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

/** Deprecated: client permissions gate destructive actions, not these variables. */
export const REQUIRE_CONFIRM = false;
export const CONFIRM_TOKEN = "";
export const AUDIT_ENABLED = process.env.COMPUTER_USE_AUDIT !== "0";
export const AUDIT_MAX_BYTES = Math.max(10_000, Number(process.env.COMPUTER_USE_AUDIT_MAX_BYTES || 1_000_000));
export const AUDIT_KEEP = Math.max(1, Math.min(20, Number(process.env.COMPUTER_USE_AUDIT_KEEP || 3)));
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

// Phase 5-v3: seeded human-input model. Defaults are deterministic so plots and
// tests are reproducible; set a new seed to get a different "person" each run.
export const HUMAN_SEED = Number.isFinite(Number(process.env.COMPUTER_USE_SEED))
  ? Number(process.env.COMPUTER_USE_SEED) >>> 0
  : 20261129;
export const HUMAN_PERSONA_NAME = process.env.COMPUTER_USE_PERSONA || "average";
export const HUMAN_PATH_MODEL = process.env.COMPUTER_USE_PATH_MODEL === "minjerk" ? "minjerk" : "sigma";
/** F1: relative pointer motion is opt-in until Hyprland is tested live. */
export const POINTER_MODE = process.env.COMPUTER_USE_POINTER_MODE === "relative" ? "relative" : "absolute";
export const DRIFT_CHECK = process.env.COMPUTER_USE_DRIFT_CHECK !== "0";
export const DRIFT_TOLERANCE_PX = Math.max(5, Number(process.env.COMPUTER_USE_DRIFT_TOLERANCE_PX || 40));
export const DRIFT_STRIKES = Math.max(1, Math.min(5, Number(process.env.COMPUTER_USE_DRIFT_STRIKES || 2)));
export const HELPER_CHUNK_MS = Math.max(40, Math.min(250, Number(process.env.COMPUTER_USE_HELPER_CHUNK_MS || 120)));
export const HUMAN_PASTE_THRESHOLD = Math.max(1, Number(process.env.COMPUTER_USE_HUMAN_PASTE_THRESHOLD || 400));
export const HUMAN_TYPOS = process.env.COMPUTER_USE_HUMAN_TYPOS === "1";
/** E4: small idle pointer drift; set COMPUTER_USE_HUMAN_IDLE=0 to lock it down. */
export const HUMAN_IDLE = process.env.COMPUTER_USE_HUMAN_IDLE !== "0";
export const HUMAN_MAX_TOTAL_MS = Math.max(1000, Number(process.env.COMPUTER_USE_HUMAN_MAX_TOTAL_MS || 90000));
export const SCREEN_EXTENT_CACHE_MS = Math.max(1000, Number(process.env.COMPUTER_USE_SCREEN_EXTENT_CACHE_MS || 30000));

/** v4 selects real-data models only when their generated files exist. */
export function humanDataStatus() {
  const corpus = existsSync(CORPUS_FILE);
  const typing = existsSync(TYPING_MODEL_FILE);
  return {
    motion_model: corpus ? "v4-corpus" : "v3-fallback",
    typing_model: typing ? "v4-aalto" : "v3-fallback",
    corpus_available: corpus,
    corpus_path: CORPUS_FILE,
    typing_model_available: typing,
    typing_model_path: TYPING_MODEL_FILE,
    raw_recording_path: MOUSE_RAW_FILE,
  };
}
/** Default OCR language; Arabic works when `tesseract-data-ara` is installed. */
export const OCR_LANGUAGE = process.env.COMPUTER_USE_OCR_LANGUAGE || "eng";
/** Tesseract starts far faster with one thread than with its default thread pool. */
export const OCR_THREAD_LIMIT = process.env.COMPUTER_USE_OCR_THREAD_LIMIT || "1";

/** Wait until the user has stopped moving/clicking/typing before taking control. */
export const USER_IDLE_MS = Math.max(100, Number(process.env.COMPUTER_USE_USER_IDLE_MS || 250));
export const USER_IDLE_MAX_WAIT_MS = Math.max(USER_IDLE_MS, Number(process.env.COMPUTER_USE_USER_IDLE_MAX_WAIT_MS || 1500));
/** Never send agent input while the user typed or moved the mouse this recently. */
export const USER_ACTIVE_WINDOW_MS = Math.max(USER_IDLE_MS, Number(process.env.COMPUTER_USE_USER_ACTIVE_WINDOW_MS || 600));
/** Abort agent input instead of interrupting the user. Set to 0 only for unattended runs. */
export const RESPECT_USER_INPUT = process.env.COMPUTER_USE_RESPECT_USER_INPUT !== "0";
/** Agent windows stay below this share of the monitor width; no full-screen maximize. */
export const ALLOW_WINDOW_MAXIMIZE = process.env.COMPUTER_USE_ALLOW_MAXIMIZE === "1";
export const WINDOW_MAX_WIDTH_RATIO = Math.min(1, Math.max(0.3, Number(process.env.COMPUTER_USE_WINDOW_MAX_WIDTH_RATIO || 0.85)));
export const WINDOW_MAX_RESIZE_DELTA = Math.max(20, Math.min(400, Number(process.env.COMPUTER_USE_WINDOW_MAX_RESIZE_DELTA || 200)));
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

function sensitivePath(path: string): boolean {
  return SENSITIVE.some((s) =>
    path.split(/[\\/]/).includes(s) || path.includes(`/${s}`) || path.includes(`\\${s}`)
  );
}

/**
 * Resolve a path that may not exist yet: realpath the nearest existing parent,
 * then append the missing components. This prevents symlink escapes through
 * paths such as allowedRoot/link-to-sensitive/new-file.
 */
function resolveForRootCheck(path: string): string {
  let current = path;
  const missing: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  let resolved = current;
  try {
    resolved = realpathSync(current);
  } catch {
    // Keep the existing parent as-is if realpath is unavailable.
  }
  return normalize(missing.length ? join(resolved, ...missing) : resolved);
}

export function isDisabled(): boolean {
  return process.env.COMPUTER_USE_DISABLED === "1" || existsSync(DISABLE_FILE);
}

export function pathAllowed(inputPath: string): { ok: true; path: string } | { ok: false; reason: string } {
  const expanded = resolve(expandHome(inputPath));
  const normalized = normalize(expanded);
  if (sensitivePath(normalized)) {
    return { ok: false, reason: `Path is inside a protected/sensitive location: ${normalized}` };
  }
  const candidate = resolveForRootCheck(normalized);
  if (sensitivePath(candidate)) {
    return { ok: false, reason: `Path is inside a protected/sensitive location: ${candidate}` };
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

/**
 * Deprecated no-op kept for schema compatibility. Destructive-action approval
 * belongs to the MCP client's permissions (the `computer_*` patterns).
 * The server never asks for or verifies a confirmation token.
 */
export function checkConfirm(_token?: string): string | null {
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
  "open_path", "make_directory", "trash_file",
  "set_clipboard", "clear_clipboard", "paste_clipboard",
  "type_text", "press_key", "mouse_click", "mouse_scroll", "mouse_drag",
  "open_app", "open_url", "close_window", "kill_window",
  "move_window_to_workspace", "resize_window", "toggle_window_floating",
  "center_window", "focus_workspace", "rename_workspace",
  "set_volume", "set_mute", "media_control", "control_service", "run_command",
  "send_notification", "set_agent_cursor", "set_enabled", "finish_agent_session",
]);

let editSeq = 0;

function recordEdit(tool: string, details: AuditEntry, ok: boolean): void {
  if (!EDITAGENT_ENABLED) return;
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

function auditPath(index: number): string {
  return index === 0 ? AUDIT_FILE : join(CONFIG_DIR, `audit.${index}.jsonl`);
}

/** Keep the newest AUDIT_KEEP rotated files; never grow the log without bound. */
function rotateAuditFile(): void {
  for (let i = AUDIT_KEEP; i >= 1; i--) {
    const from = auditPath(i - 1);
    const to = auditPath(i);
    try {
      if (existsSync(to)) unlinkSync(to);
      if (existsSync(from)) renameSync(from, to);
    } catch {
      // Rotation is best-effort; auditing must never break a tool call.
    }
  }
}

export function audit(tool: string, details: AuditEntry, ok = true): void {
  if (!AUDIT_ENABLED) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), tool, ok, ...details });
  try {
    if (existsSync(AUDIT_FILE) && statSync(AUDIT_FILE).size >= AUDIT_MAX_BYTES) rotateAuditFile();
    appendFileSync(AUDIT_FILE, line + "\n", "utf8");
  } catch {
    // Auditing must never break a tool call.
  }
  if (MUTATING_TOOLS.has(tool)) recordEdit(tool, details, ok);
}
