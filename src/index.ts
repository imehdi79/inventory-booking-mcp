#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { createDeps, createServer } from './server.js';
import { VERSION } from './version.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createServer(createDeps(config), {
    bookingWrites: config.bookingWrites.enabled,
  });
  await server.connect(new StdioServerTransport());

  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.error(
    `inventory-booking-mcp ${VERSION} on stdio. ` +
      `Inventory: ${config.inventory.auth.email} at ${config.inventory.baseUrl}. ` +
      `Booking: ${config.booking.auth.email} at ${config.booking.baseUrl}. ` +
      `Booking writes (hold_room, confirm_booking): ${config.bookingWrites.enabled ? 'enabled' : 'disabled'}.`,
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
