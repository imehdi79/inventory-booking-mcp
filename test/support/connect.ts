import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { loadConfig } from '../../src/config.js';
import { createDeps, createServer } from '../../src/server.js';
import { BOOKING_URL, fakeEngines, INVENTORY_URL } from './fake-engines.js';

/**
 * A real MCP client talking to the real server over an in-memory transport, with the engines
 * faked from recorded responses. Tests go through the protocol, the way a model's client would.
 */
export async function connect(
  users: { inventory?: string; booking?: string } = {},
  /** Turns the booking write tools on, as an operator would with BOOKING_WRITES=enabled. */
  writes: { paymentToken: string } | undefined = undefined,
) {
  const engines = fakeEngines();
  const config = loadConfig({
    INVENTORY_API_URL: INVENTORY_URL,
    BOOKING_API_URL: BOOKING_URL,
    INVENTORY_USER: users.inventory ?? 'carl@kestrel.example',
    BOOKING_USER: users.booking ?? 'alex@bluefin.example',
    ...(writes ? { BOOKING_WRITES: 'enabled', BOOKING_PAYMENT_TOKEN: writes.paymentToken } : {}),
  });
  const server = createServer(createDeps(config, engines.fetch), {
    bookingWrites: config.bookingWrites.enabled,
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    engines,
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

export function textOf(result: CallToolResult): string {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** structuredContent, typed loosely for assertions. */
export function dataOf<T = Record<string, unknown>>(result: CallToolResult): T {
  if (result.isError) throw new Error(`Tool returned an error: ${textOf(result)}`);
  return result.structuredContent as T;
}
