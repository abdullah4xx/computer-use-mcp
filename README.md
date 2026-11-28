# computer-use-mcp

A local stdio MCP server for full Hyprland/Wayland desktop control from OpenCode.

## Quick start

```bash
pnpm install
pnpm run build
pnpm run smoke
```

Register it in `~/.config/opencode/opencode.jsonc` as a local MCP server named
`computer` with `type: "local"` and `disabled: false`. See `SETTINGS.md` for all
environment variables.

## Tools

56 tools covering input, screen, windows/workspaces, clipboard, media, system,
files and safety. The audit log lives at
`~/.config/computer-use-mcp/audit.jsonl`; human-readable agent modifications are
recorded in `~/editagent`.

## Notes

- The agent cursor uses the installed red Hyprcursor variant with the same shape as
  the user's dark theme, and restores the original theme automatically.
- Arabic OCR requires `tesseract-data-ara` on Arch Linux (`tesseract-ocr-ara` on Debian/Ubuntu).
- Destructive shell/service actions require `confirm_token` when
  `COMPUTER_USE_REQUIRE_CONFIRM=1`.
