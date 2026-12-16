import { fileURLToPath } from 'node:url';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../../../src/config.js';
import { createDeps, createServer } from '../../../src/server.js';
import { BOOKING_URL, fakeEngines, INVENTORY_URL } from '../../../test/support/fake-engines.js';
import {
  McpToolBridge,
  outcomeFromError,
  parseCommand,
  SERVER_ENV_ALLOWLIST,
  serverEnv,
} from '../../src/mcp/bridge.js';

const STAY = { check_in: '2026-12-18', check_out: '2026-12-20' };

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function bridgeTo(server: McpServer, timeoutMs?: number): Promise<McpToolBridge> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const bridge = await McpToolBridge.connect(
    clientTransport,
    timeoutMs ? { requestTimeoutMs: timeoutMs } : {},
  );
  cleanup = async () => {
    await bridge.close();
    await server.close();
  };
  return bridge;
}

/** The repo's real MCP server, engines faked from recorded responses (no network). */
function realServer(): McpServer {
  const config = loadConfig({ INVENTORY_API_URL: INVENTORY_URL, BOOKING_API_URL: BOOKING_URL });
  return createServer(createDeps(config, fakeEngines().fetch));
}

/** Stand-in for the write tools while they are being written in the server. */
function stubWriteServer(opts: { holdDelayMs?: number } = {}): McpServer {
  const server = new McpServer({ name: 'stub', version: '0.0.0' });
  server.registerTool(
    'hold_room',
    {
      description: 'Hold a room.',
      inputSchema: z.object({ hotel: z.string(), guestName: z.string() }),
      outputSchema: z.object({
        bookingRef: z.string(),
        bookingId: z.string(),
        status: z.string(),
        holdExpiresAt: z.string(),
        total: z.number(),
        currency: z.string(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ hotel }) => {
      if (opts.holdDelayMs) await new Promise((r) => setTimeout(r, opts.holdDelayMs));
      const structured = {
        bookingRef: 'BK-1001',
        bookingId: 'b1',
        status: 'HELD',
        holdExpiresAt: '2026-12-16T12:15:00Z',
        total: 188.5,
        currency: 'EUR',
      };
      return {
        content: [{ type: 'text' as const, text: `Held a room at ${hotel}: BK-1001.` }],
        structuredContent: structured,
      };
    },
  );
  server.registerTool(
    'confirm_booking',
    {
      description: 'Confirm a hold.',
      inputSchema: z.object({ bookingRef: z.string() }),
      annotations: { readOnlyHint: false },
    },
    ({ bookingRef }) => {
      throw new Error(`The hold ${bookingRef} has expired. Hold the room again.`);
    },
  );
  return server;
}

describe('McpToolBridge against the real server (in-memory)', () => {
  it('lists the read tools as ToolSpecs, and knows which are read-only', async () => {
    const bridge = await bridgeTo(realServer());
    const tools = await bridge.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['check_stock', 'search_availability']);
    for (const tool of tools) {
      expect(Object.keys(tool).sort()).toEqual(['description', 'inputSchema', 'name']);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
    }
    expect([...(await bridge.readOnlyToolNames())].sort()).toEqual([
      'check_stock',
      'search_availability',
    ]);
  });

  it('calls a read tool: text plus validated structured content', async () => {
    const bridge = await bridgeTo(realServer());
    const outcome = await bridge.call({ id: 'c1', name: 'search_availability', args: STAY });
    expect(outcome.isError).toBe(false);
    expect(outcome.errorKind).toBeUndefined();
    expect(outcome.content).toContain('Larkspur');
    expect(outcome.structured).toMatchObject({ stay: { ...STAY, nights: 2 } });
  });

  it('maps an unknown tool to unknown_tool', async () => {
    const bridge = await bridgeTo(realServer());
    const outcome = await bridge.call({ id: 'c1', name: 'book_everything', args: {} });
    expect(outcome).toMatchObject({ isError: true, errorKind: 'unknown_tool' });
    expect(outcome.content).toContain('book_everything');
  });

  it('maps arguments that fail the input schema to invalid_input', async () => {
    const bridge = await bridgeTo(realServer());
    const outcome = await bridge.call({
      id: 'c1',
      name: 'search_availability',
      args: { check_in: '18.12.2026' },
    });
    expect(outcome).toMatchObject({ isError: true, errorKind: 'invalid_input' });
    expect(outcome.content).toContain('YYYY-MM-DD');
    expect(outcome.structured).toBeUndefined();
  });
});

describe('McpToolBridge with write tools (stub server)', () => {
  it('keeps hold_room structured content', async () => {
    const bridge = await bridgeTo(stubWriteServer());
    const outcome = await bridge.call({
      id: 'c1',
      name: 'hold_room',
      args: { hotel: 'Larkspur Quay', guestName: 'Ana Lima' },
    });
    expect(outcome).toEqual({
      content: 'Held a room at Larkspur Quay: BK-1001.',
      isError: false,
      structured: expect.objectContaining({ bookingRef: 'BK-1001', total: 188.5 }) as unknown,
    });
    expect(await bridge.readOnlyToolNames()).toEqual(new Set());
  });

  it('maps a tool that throws to an engine error with its message', async () => {
    const bridge = await bridgeTo(stubWriteServer());
    const outcome = await bridge.call({
      id: 'c1',
      name: 'confirm_booking',
      args: { bookingRef: 'BK-1001' },
    });
    expect(outcome).toMatchObject({ isError: true, errorKind: 'engine' });
    expect(outcome.content).toContain('has expired');
  });

  it('maps a request timeout to timeout', async () => {
    const bridge = await bridgeTo(stubWriteServer({ holdDelayMs: 500 }), 50);
    await bridge.listTools();
    const outcome = await bridge.call({
      id: 'c1',
      name: 'hold_room',
      args: { hotel: 'X', guestName: 'Y' },
    });
    expect(outcome).toMatchObject({ isError: true, errorKind: 'timeout' });
  });

  it('maps an aborted call with a timeout reason to timeout', async () => {
    const bridge = await bridgeTo(stubWriteServer({ holdDelayMs: 500 }));
    const outcome = await bridge.call(
      { id: 'c1', name: 'hold_room', args: { hotel: 'X', guestName: 'Y' } },
      AbortSignal.timeout(30),
    );
    expect(outcome).toMatchObject({ isError: true, errorKind: 'timeout' });
  });
});

describe('outcomeFromError', () => {
  it('never puts an unknown error message in front of the model', () => {
    const outcome = outcomeFromError(new Error('password=hunter2'), 'check_stock');
    expect(outcome).toMatchObject({ isError: true, errorKind: 'internal' });
    expect(outcome.content).not.toContain('hunter2');
  });
});

describe('stdio configuration', () => {
  it('forwards only the server settings and process basics', () => {
    const env = serverEnv({
      PATH: '/usr/bin',
      HOME: '/home/a',
      BOOKING_API_URL: 'http://localhost:3002',
      BOOKING_USER: 'alex@bluefin.example',
      BOOKING_PASSWORD: 'secret',
      BOOKING_WRITES: 'enabled',
      BOOKING_PAYMENT_TOKEN: 'tok_ok',
      INVENTORY_PASSWORD: '',
      ANTHROPIC_API_KEY: 'sk-ant-xxx',
      OPENAI_API_KEY: 'sk-xxx',
      AWS_SECRET_ACCESS_KEY: 'aws',
      LLM_MODEL: 'claude-opus-5-5',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/a',
      BOOKING_API_URL: 'http://localhost:3002',
      BOOKING_USER: 'alex@bluefin.example',
      BOOKING_PASSWORD: 'secret',
      BOOKING_WRITES: 'enabled',
      BOOKING_PAYMENT_TOKEN: 'tok_ok',
    });
  });

  it('allowlists every variable the server reads', () => {
    expect([...SERVER_ENV_ALLOWLIST].sort()).toEqual(
      [
        'BOOKING_API_URL',
        'BOOKING_PASSWORD',
        'BOOKING_PAYMENT_TOKEN',
        'BOOKING_USER',
        'BOOKING_WRITES',
        'INVENTORY_API_URL',
        'INVENTORY_PASSWORD',
        'INVENTORY_USER',
        'REQUEST_TIMEOUT_MS',
      ].sort(),
    );
  });

  it('splits MCP_SERVER_COMMAND without a shell', () => {
    expect(parseCommand('node ../dist/index.js')).toEqual({
      command: 'node',
      args: ['../dist/index.js'],
    });
    expect(parseCommand(`node "/opt/my server/index.js" --flag`)).toEqual({
      command: 'node',
      args: ['/opt/my server/index.js', '--flag'],
    });
    expect(() => parseCommand('   ')).toThrow(/MCP_SERVER_COMMAND/);
  });
});

describe('McpToolBridge over stdio', () => {
  it('spawns the server from source and lists its tools (no engine calls)', async () => {
    const tsx = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));
    const entry = fileURLToPath(new URL('../../../src/index.ts', import.meta.url));
    const bridge = await McpToolBridge.connectStdio({
      command: tsx,
      args: [entry],
      env: { ...process.env, BOOKING_API_URL: BOOKING_URL, INVENTORY_API_URL: INVENTORY_URL },
      stderr: 'ignore',
    });
    cleanup = () => bridge.close();
    const names = (await bridge.listTools()).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['check_stock', 'search_availability']));
  }, 30_000);
});
