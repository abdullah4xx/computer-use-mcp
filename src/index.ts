#!/usr/bin/env node
import "./environment.js";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { isDisabled } from "./config.js";
import { restoreAgentCursor } from "./cursor.js";
import { installGestureCleanup } from "./gestures.js";
import { SERVER_INSTRUCTIONS } from "./guide.js";
import { rememberSessionStartLayout } from "./session.js";
import { fail } from "./lib.js";
import { registerCaptureTools } from "./tools/capture.js";
import { registerClipboardTools } from "./tools/clipboard.js";
import { registerFileClipboardTools } from "./tools/fileclipboard.js";
import { registerFileTools } from "./tools/files.js";
import { registerGuiActionTools } from "./tools/guiactions.js";
import { registerInputTools } from "./tools/input.js";
import { registerMediaTools } from "./tools/media.js";
import { registerOperatorTools } from "./tools/operator.js";
import { installRecorderShutdownHooks } from "./recorder.js";
import { registerRecordingTools } from "./tools/recording.js";
import { registerScreenCtlTools } from "./tools/screen-ctl.js";
import { registerSafetyTools } from "./tools/safety.js";
import { registerScreenTools } from "./tools/screen.js";
import { registerSystemTools } from "./tools/system.js";
import { registerTransferTools } from "./tools/transfer.js";
import { registerWindowTools } from "./tools/window.js";

/** Tools that must remain available when the global kill switch is off. */
const SAFE_TOOLS = new Set(["get_status", "set_enabled", "get_audit_log", "get_guide"]);

function createServer(): McpServer {
  const server = new McpServer(
    { name: "computer-use-mcp-server", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS }
  );
  const register = server.registerTool.bind(server) as (...args: any[]) => any;

  // Wrap every handler so the kill switch applies uniformly without touching each tool.
  (server as any).registerTool = (name: string, config: any, handler: any) =>
    register(name, config, async (args: unknown, ctx: unknown) => {
      if (isDisabled() && !SAFE_TOOLS.has(name)) {
        return fail("Computer control is disabled. Call set_enabled({enabled: true}) to re-enable it.");
      }
      return handler(args, ctx);
    });

  registerInputTools(server);
  const screenGroup = registerScreenTools(server);
  const captureGroup = registerCaptureTools(server);
  const recordingGroup = registerRecordingTools(server);
  registerScreenCtlTools(server, captureGroup, screenGroup, recordingGroup);
  registerWindowTools(server);
  registerClipboardTools(server);
  registerMediaTools(server);
  registerSystemTools(server);
  registerFileTools(server);
  registerFileClipboardTools(server);
  registerTransferTools(server);
  registerGuiActionTools(server);
  registerOperatorTools(server);
  registerSafetyTools(server);
  return server;
}

void rememberSessionStartLayout();
installRecorderShutdownHooks();
installGestureCleanup();
serveStdio(createServer);
console.error("computer-use-mcp-server ready on stdio");

process.on("beforeExit", () => {
  void restoreAgentCursor();
});
