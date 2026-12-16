import type { McpServer } from '@modelcontextprotocol/server';
import { checkStock } from './check-stock.js';
import { confirmBooking } from './confirm-booking.js';
import { registerTool, type ToolDefinition, type ToolDeps } from './define.js';
import { holdRoom } from './hold-room.js';
import { searchAvailability } from './search-availability.js';

/** Every read-only tool. Adding one? Follow .claude/skills/add-mcp-tool/SKILL.md. */
export const readTools: readonly ToolDefinition[] = [checkStock, searchAvailability];

/**
 * Tools that change data in an engine. Registered only when the operator enables them
 * (BOOKING_WRITES=enabled), so the default server, and the shared live demo, stay read-only.
 */
export const writeTools: readonly ToolDefinition[] = [holdRoom, confirmBooking];

/** Every tool the server can expose. */
export const tools: readonly ToolDefinition[] = [...readTools, ...writeTools];

export function registerTools(
  server: McpServer,
  deps: ToolDeps,
  opts: { writes: boolean } = { writes: false },
): void {
  for (const tool of opts.writes ? tools : readTools) registerTool(server, tool, deps);
}
