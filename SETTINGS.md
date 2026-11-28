# Settings

All settings are environment variables. Put them in the `environment` block of the
`computer` MCP entry in `~/.config/opencode/opencode.jsonc`, or export them before
running `node dist/index.js`.

## Safety

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPUTER_USE_REQUIRE_CONFIRM` | `0` | When `1`, `run_command` and `control_service` need `confirm_token`. |
| `COMPUTER_USE_CONFIRM_TOKEN` | empty | Token checked when confirmation is enabled. |
| `COMPUTER_USE_SHELL_ALLOWLIST` | empty = unrestricted | Comma-separated executable names allowed by `run_command`. |
| `COMPUTER_USE_ALLOWED_ROOTS` | home folders, `/tmp`, config, `~/editagent` | Colon-separated paths allowed by file tools. |
| `COMPUTER_USE_AUDIT` | `1` | Write every tool call to `~/.config/computer-use-mcp/audit.jsonl`. |

## Input

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPUTER_USE_USER_IDLE_MS` | `900` | Minimum quiet time before the agent takes control. Includes mouse, clicks and typing. |
| `COMPUTER_USE_USER_IDLE_MAX_WAIT_MS` | `8000` | Maximum time to wait for the user to become idle. |
| `COMPUTER_USE_PASTE_MODIFIERS` | `ctrl` | Paste shortcut for non-Latin text. Use `ctrl shift` for kitty/terminals. |
| `COMPUTER_USE_PERMISSION_NOTIFY` | `1` | Show the black-text 30-second notification before input. |
| `COMPUTER_USE_CURSOR_STEPS` | `14` | Number of visible mouse animation steps. |
| `COMPUTER_USE_AGENT_CURSOR` | `1` | Use the red agent cursor theme while controlling. |

## Session

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPUTER_USE_CLOSE_APPS` | `1` | Close apps launched by `open_app` on `finish_agent_session`. |
| `COMPUTER_USE_APP_IDLE_MS` | `60000` | Agent app idle time before it may be closed. |
| `COMPUTER_USE_CONFIG_DIR` | `~/.config/computer-use-mcp` | Config, audit and cursor-state directory. |

## Arabic OCR

Arabic OCR needs the Tesseract language data package `tesseract-ocr-ara`.
The server does not install packages by itself. Install it with sudo, then the
existing `ocr_screen` tool can request `ara` if it is present in `tesseract --list-langs`.
