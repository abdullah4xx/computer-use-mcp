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
| `COMPUTER_USE_AUDIT_MAX_BYTES` | `1000000` | Rotate the JSONL audit log when it reaches this size. |
| `COMPUTER_USE_AUDIT_KEEP` | `3` | Number of rotated audit files to keep (`audit.1.jsonl`, …). |
| `COMPUTER_USE_EDITAGENT` | `0` | Opt in to human-readable change notes in `~/editagent` (`INDEX.md` plus one Markdown file per mutating call). |

## Input

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPUTER_USE_MODE` | `human` | Default `human` (Fitts timing, Bezier paths, per-character delays) or `agent` (fast original behavior). Persisted in `CONFIG_DIR/mode` by `set_mode`. |
| `COMPUTER_USE_USER_IDLE_MS` | `250` | Minimum quiet time before the agent takes control. Includes mouse, clicks and typing. |
| `COMPUTER_USE_USER_IDLE_MAX_WAIT_MS` | `1500` | Maximum time to wait for the user to become idle. |
| `COMPUTER_USE_USER_ACTIVE_WINDOW_MS` | `600` | Input this recent counts as the user being active; the agent aborts instead of interrupting. |
| `COMPUTER_USE_RESPECT_USER_INPUT` | `1` | Set to `0` only for unattended runs; every input action checks the user first. |
| `COMPUTER_USE_ALLOW_MAXIMIZE` | `0` | Maximizing through `set_window_fullscreen` is refused; set to `1` only to re-enable it. |
| `COMPUTER_USE_WINDOW_MAX_WIDTH_RATIO` | `0.85` | Resizing refuses to grow a window past this share of the monitor width. |
| `COMPUTER_USE_WINDOW_MAX_RESIZE_DELTA` | `200` | Maximum pixels per resize call. |
| `COMPUTER_USE_PASTE_MODIFIERS` | `ctrl` | Paste shortcut for non-Latin text. Use `ctrl shift` for kitty/terminals. |
| `COMPUTER_USE_TYPE_GAP_MS` | `18` | Pause between typed characters; set `0` for maximum speed. |
| `COMPUTER_USE_PERMISSION_NOTIFY` | `1` | Show the black-text notification before input. |
| `COMPUTER_USE_PERMISSION_NOTIFY_MS` | `30000` | Notification lifetime; the server also calls `CloseNotification` explicitly after this delay. |
| `COMPUTER_USE_OCR_LANGUAGE` | `eng` | Default language for `ocr_screen`; set `ara` after installing `tesseract-data-ara`. |
| `COMPUTER_USE_OCR_THREAD_LIMIT` | `1` | Tesseract OpenMP threads; one thread avoids a ~4s startup penalty on this desktop. |
| `COMPUTER_USE_CURSOR_STEPS` | `24` | Number of visible mouse animation steps. |
| `COMPUTER_USE_MOVE_DURATION_MS` | `500` | Default duration of a smooth mouse move; longer makes motion easier to follow. |
| `COMPUTER_USE_CURSOR_IDLE_MS` | `8000` | Time after the last input before the red cursor reverts; refreshed on every input event. |
| `COMPUTER_USE_AGENT_BURST_MS` | `15000` | Consecutive tool calls inside this window skip the idle wait and permission notice so input stays fast. |
| `COMPUTER_USE_AGENT_CURSOR` | `1` | Use the red agent cursor theme while controlling. |

Use `set_mode({mode: "human"|"agent"})` and `get_mode({})` to switch or read the
mode at runtime. `mouse_move`, `mouse_click`, `mouse_scroll`, `mouse_drag`,
`press_key` and `type_text` also accept an optional `mode` for a one-call override.
`type_text` saves the clipboard once when non-Latin text needs pasting and restores
the exact previous selection (including an empty one) afterwards.

Pointer coordinates use the union of all monitors, so virtual-pointer motion can
reach a second monitor; coordinates passed to tools stay in logical Hyprland pixels.
`take_screenshot` reports the logical-to-image scale in its text note.

Window tools refuse ambiguous selectors such as `class:kitty` when more than one
window matches; use `address:0x...` from `list_windows` in that case. `resize_window`
checks the target window's own monitor, refuses resizing a fullscreen window, and
never grows it past `COMPUTER_USE_WINDOW_MAX_WIDTH_RATIO`.

## Session

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPUTER_USE_CLOSE_APPS` | `1` | Close apps launched by `open_app` on `finish_agent_session`. |
| `COMPUTER_USE_APP_IDLE_MS` | `60000` | Kept for compatibility; apps launched by `open_app` close only via `finish_agent_session`. |
| `COMPUTER_USE_CONFIG_DIR` | `~/.config/computer-use-mcp` | Config, audit and cursor-state directory. |

## Arabic OCR

Arabic OCR needs the Tesseract language data package. On Arch Linux install
`tesseract-data-ara` with sudo; on Debian/Ubuntu the equivalent is
`tesseract-ocr-ara`. The server does not install packages by itself. After
installation, `tesseract --list-langs` should include `ara`, and `ocr_screen`
can request `language: "ara"` (or set `COMPUTER_USE_OCR_LANGUAGE=ara`).
