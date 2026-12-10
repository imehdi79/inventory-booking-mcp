import type { McpServer } from '@modelcontextprotocol/server';
import { checkStock } from './check-stock.js';
import { registerTool, type ToolDefinition, type ToolDeps } from './define.js';
import { searchAvailability } from './search-availability.js';

/** Every tool the server exposes. Adding one? Follow .claude/skills/add-mcp-tool/SKILL.md. */
export const tools: readonly ToolDefinition[] = [checkStock, searchAvailability];

export function registerTools(server: McpServer, deps: ToolDeps): void {
  for (const tool of tools) registerTool(server, tool, deps);
}
