import type { McpServer } from "@modelcontextprotocol/server";
import { fail } from "./lib.js";

type Handler = (args: any) => Promise<any>;

interface Entry {
  schema: { safeParse: (value: unknown) => { success: true; data: any } | { success: false; error: { message: string } } };
  handler: Handler;
}

/**
 * Register a family of existing tools while keeping their handlers addressable.
 * Group tools dispatch through the same schema and handler, so defaults, audits,
 * guards and response shapes stay identical to the original call.
 */
export function createToolGroup(server: McpServer) {
  const entries = new Map<string, Entry>();

  const register = (name: string, config: any, handler: Handler) => {
    entries.set(name, { schema: config.inputSchema, handler });
    return (server.registerTool as any)(name, config, handler);
  };

  const dispatch = async (name: string, args: Record<string, unknown>) => {
    const entry = entries.get(name);
    if (!entry) return fail(`Unknown grouped action: ${name}`);
    const parsed = entry.schema.safeParse(args);
    if (!parsed.success) return fail(`Invalid arguments for ${name}: ${parsed.error.message}`);
    return entry.handler(parsed.data);
  };

  return { register, dispatch, names: () => [...entries.keys()] };
}

export type ToolGroup = ReturnType<typeof createToolGroup>;
