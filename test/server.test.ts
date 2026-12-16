import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { VERSION } from '../src/version.js';
import { connect } from './support/connect.js';

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe('server', () => {
  it('reports the version in package.json', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    session = await connect();

    expect(VERSION).toBe(pkg.version);
    expect(session.client.getServerVersion()).toMatchObject({
      name: 'inventory-booking-mcp',
      version: pkg.version,
    });
  });

  it('tells the model who it acts as and that it cannot switch users', async () => {
    session = await connect();

    expect(session.client.getInstructions()).toContain('one fixed user per engine');
    expect(session.client.getInstructions()).toContain('cannot be changed from a tool call');
  });

  it('exposes exactly the documented tools', async () => {
    session = await connect();
    const { tools } = await session.client.listTools();

    expect(tools.map((t) => t.name)).toEqual(['check_stock', 'search_availability']);
  });

  it('declares what each tool does to the engines', async () => {
    session = await connect();
    const { tools } = await session.client.listTools();
    // Both only read from an external engine: never destructive, safe to repeat.
    const readOnly = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    };

    expect(Object.fromEntries(tools.map((t) => [t.name, t.annotations]))).toEqual({
      check_stock: { title: 'Check stock', ...readOnly },
      search_availability: { title: 'Search hotel availability', ...readOnly },
    });
  });

  it('adds the booking write tools only when the operator enables them', async () => {
    session = await connect({}, { paymentToken: 'tok_ok' });
    const { tools } = await session.client.listTools();
    // They change data (a hold, a charge) but remove nothing, and a repeat returns the first result.
    const write = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    };

    expect(tools.map((t) => t.name)).toEqual([
      'check_stock',
      'search_availability',
      'hold_room',
      'confirm_booking',
    ]);
    expect(tools.find((t) => t.name === 'hold_room')?.annotations).toEqual({
      title: 'Hold a hotel room',
      ...write,
    });
    expect(tools.find((t) => t.name === 'confirm_booking')?.annotations).toEqual({
      title: 'Confirm a held booking',
      ...write,
    });
  });

  it('refuses to call a write tool that is not enabled', async () => {
    session = await connect();

    await expect(session.call('hold_room', {})).rejects.toThrow('Tool hold_room not found');
    expect(session.engines.requests).toEqual([]);
  });
});
