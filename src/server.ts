import { McpServer } from '@modelcontextprotocol/server';
import type { Config } from './config.js';
import { BookingApi } from './engines/booking.js';
import { EngineClient, type FetchLike } from './engines/client.js';
import { InventoryApi } from './engines/inventory.js';
import type { ToolDeps } from './tools/define.js';
import { registerTools } from './tools/index.js';
import { VERSION } from './version.js';

/** Sent to the client at initialize; many clients show it to the model as system context. */
export const INSTRUCTIONS = [
  'Tools for two business systems: an ERP inventory engine (stock per item and warehouse) and a',
  'hotel booking engine (rooms, prices and availability).',
  'The server acts as one fixed user per engine, chosen by its operator. Results only contain what',
  'that user may see: for example no costs for a warehouse clerk, only sell prices for an agency',
  'agent. If something is missing or forbidden, say so; the user cannot be changed from a tool call.',
  'Dates are YYYY-MM-DD. On the public demo the data resets every night at 03:00 UTC.',
].join(' ');

export function createDeps(config: Config, fetchImpl?: FetchLike): ToolDeps {
  const client = (name: 'inventory' | 'booking') =>
    new EngineClient({
      name,
      baseUrl: config[name].baseUrl,
      auth: config[name].auth,
      timeoutMs: config.timeoutMs,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  return {
    inventory: new InventoryApi(client('inventory')),
    booking: new BookingApi(client('booking'), {
      paymentToken: config.bookingWrites.enabled ? config.bookingWrites.paymentToken : undefined,
    }),
  };
}

export interface ServerOptions {
  /** Register hold_room and confirm_booking. The operator's choice (BOOKING_WRITES); off by default. */
  bookingWrites?: boolean;
}

export function createServer(deps: ToolDeps, opts: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'inventory-booking-mcp', version: VERSION },
    {
      instructions: INSTRUCTIONS,
      // stdout carries the protocol; SDK warnings go to stderr, debug output is dropped.
      logger: { warn: (...args: unknown[]) => console.error(...args) },
    },
  );
  registerTools(server, deps, { writes: opts.bookingWrites === true });
  return server;
}
