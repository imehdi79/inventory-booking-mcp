/**
 * The assistant end to end, without network or a paid model: the real agent loop and
 * guardrails, the real MCP server over an in-memory transport, the engines faked from recorded
 * responses, and a scripted model. The script reads what the tools really returned (the booking
 * reference comes from the server, not from the script).
 */
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/config.js';
import { createDeps, createServer } from '../../../src/server.js';
import { BOOKING_URL, fakeEngines, INVENTORY_URL } from '../../../test/support/fake-engines.js';
import { createAssistantWithTransport } from '../../src/assistant-factory.js';
import type { CreatedAssistant } from '../../src/assistant-factory.js';
import { createApp, type ChatResponse } from '../../src/http/app.js';
import { ScriptedProvider, scriptedText, scriptedToolCalls } from '../../src/providers/index.js';
import type { ScriptStep } from '../../src/providers/index.js';
import { InMemorySessionStore } from '../../src/sessions/store.js';
import { Telemetry } from '../../src/telemetry/telemetry.js';
import type { CompletionRequest, CompletionResponse } from '../../src/types.js';

/** The stay the write fixtures were recorded for (test/fixtures/local-2026-12-16), as alex. */
const ROSSI = {
  property: 'Larkspur Quay',
  room_type: 'Superior Double',
  rate_plan: 'BAR',
  check_in: '2027-01-12',
  check_out: '2027-01-14',
  rooms: 1,
  guest_name: 'Giulia Rossi',
};
/** A live search fixture (test/fixtures/live-2026-12-10). */
const SEARCH = { property: 'Larkspur Quay', check_in: '2026-12-18', check_out: '2026-12-20' };
/** Just after the holds were recorded, so they are still live (they expire at 19:39:58Z). */
const RECORDED_AT = new Date('2026-12-16T19:30:00Z');

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(RECORDED_AT);
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
});

interface Rig {
  assistant: CreatedAssistant;
  provider: ScriptedProvider;
  sessions: InMemorySessionStore;
  engines: ReturnType<typeof fakeEngines>;
  confirmRequests: () => unknown[];
}

async function rig(script: ScriptStep[]): Promise<Rig> {
  const engines = fakeEngines();
  const config = loadConfig({
    INVENTORY_API_URL: INVENTORY_URL,
    BOOKING_API_URL: BOOKING_URL,
    BOOKING_USER: 'alex@bluefin.example',
    BOOKING_WRITES: 'enabled',
    BOOKING_PAYMENT_TOKEN: 'tok_ok',
  });
  const server: McpServer = createServer(createDeps(config, engines.fetch), {
    bookingWrites: config.bookingWrites.enabled,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const provider = new ScriptedProvider(script);
  const sessions = new InMemorySessionStore();
  const assistant = await createAssistantWithTransport(clientTransport, {
    env: { LLM_PROVIDER: 'scripted' },
    provider,
    sessions,
    loop: { rateLimiter: false, log: () => undefined },
  });
  cleanup = async () => {
    await assistant.close();
    await server.close();
  };
  return {
    assistant,
    provider,
    sessions,
    engines,
    confirmRequests: () =>
      engines.requests
        .filter((r) => r.method === 'POST' && r.path.endsWith('/confirm'))
        .map((r) => r.body),
  };
}

/** The text of the latest tool result the model was given. */
function lastToolText(request: CompletionRequest): string {
  const last = request.messages.at(-1);
  if (last?.role !== 'tool') throw new Error('expected a tool result');
  return last.results.map((r) => r.content).join('\n');
}

/** The booking reference in any earlier tool result. */
function refFromHistory(request: CompletionRequest): string {
  for (const message of [...request.messages].reverse()) {
    if (message.role !== 'tool') continue;
    const match = /BK-[A-Z0-9]+/.exec(message.results.map((r) => r.content).join('\n'));
    if (match) return match[0];
  }
  throw new Error('no booking reference in the history');
}

/** The model shows the hold it just made, reading the reference and total from the result. */
const showHold = (request: CompletionRequest): CompletionResponse => {
  const text = lastToolText(request);
  const ref = /BK-[A-Z0-9]+/.exec(text)?.[0] ?? '?';
  const total = /€[\d.,]+/.exec(text)?.[0] ?? '?';
  return scriptedText(`I've held ${ref} for Giulia Rossi, total ${total}. Shall I confirm it?`);
};

const confirmFromHistory = (request: CompletionRequest): CompletionResponse =>
  scriptedToolCalls([{ name: 'confirm_booking', args: { booking_ref: refFromHistory(request) } }]);

describe('booking flow (agent loop + real MCP server + faked engines)', () => {
  it('searches, holds, and confirms only after the person says yes', async () => {
    const t = await rig([
      scriptedToolCalls([{ name: 'search_availability', args: SEARCH }]),
      (request) => {
        expect(lastToolText(request)).toMatch(/Larkspur Quay/);
        return scriptedText('Larkspur Quay has rooms. Which one would you like?');
      },
      scriptedToolCalls([{ name: 'hold_room', args: ROSSI }]),
      showHold,
      confirmFromHistory,
      (request) =>
        scriptedText(`Done: ${lastToolText(request).includes('BK-GC2MAK') ? 'BK-GC2MAK' : '?'}.`),
    ]);
    const { id } = await t.sessions.create();

    const searched = await t.assistant.handleTurn({
      sessionId: id,
      message: 'Any rooms at Larkspur Quay from 18 to 20 December?',
    });
    expect(searched.trace.toolCalls).toEqual([
      { name: 'search_availability', latencyMs: expect.any(Number) as number, ok: true },
    ]);

    const held = await t.assistant.handleTurn({
      sessionId: id,
      message: 'Please hold a Superior Double, BAR, 12 to 14 January for Giulia Rossi.',
    });
    expect(held.reply).toBe(
      "I've held BK-GC2MAK for Giulia Rossi, total €314.16. Shall I confirm it?",
    );
    expect(held.pendingHold).toMatchObject({
      bookingRef: 'BK-GC2MAK',
      total: '€314.16',
      expiresAt: '2026-12-16T19:39:58.313Z',
    });
    expect(t.confirmRequests()).toEqual([]);

    const confirmed = await t.assistant.handleTurn({ sessionId: id, message: 'Yes, book it.' });
    expect(confirmed.confirmedBookingRef).toBe('BK-GC2MAK');
    expect(confirmed.pendingHold).toBeNull();
    expect(confirmed.reply).toBe('Done: BK-GC2MAK.');
    // The payment token is configuration: the model never saw or sent it.
    expect(t.confirmRequests()).toEqual([{ paymentToken: 'tok_ok' }]);
    expect(t.provider.remaining).toBe(0);
  });

  it('never reaches the engine when the model confirms without a yes', async () => {
    const t = await rig([
      scriptedToolCalls([{ name: 'hold_room', args: ROSSI }]),
      confirmFromHistory,
      (request) => {
        expect(lastToolText(request)).toMatch(/^Not confirmed:/);
        return showHold({ ...request, messages: request.messages.slice(0, -2) });
      },
    ]);
    const { id } = await t.sessions.create();
    const result = await t.assistant.handleTurn({
      sessionId: id,
      message: 'Hold the Superior Double, BAR, 12 to 14 January for Giulia Rossi',
    });

    expect(result.confirmedBookingRef).toBeNull();
    expect(result.pendingHold?.bookingRef).toBe('BK-GC2MAK');
    expect(result.trace.toolCalls.map((c) => [c.name, c.ok, c.errorKind])).toEqual([
      ['hold_room', true, undefined],
      ['confirm_booking', false, 'guardrail'],
    ]);
    expect(t.confirmRequests()).toEqual([]);
  });

  it('works through the HTTP API with the confirm button', async () => {
    const t = await rig([
      scriptedToolCalls([{ name: 'hold_room', args: ROSSI }]),
      showHold,
      (request) => {
        const turnStart = request.messages.at(-1);
        expect(turnStart?.role === 'user' && turnStart.content).toContain(
          '[The person pressed Confirm for booking BK-GC2MAK.]',
        );
        return confirmFromHistory(request);
      },
      scriptedText('Your booking BK-GC2MAK is confirmed.'),
    ]);
    const lines: string[] = [];
    const telemetry = new Telemetry({ write: (line) => lines.push(line) });
    const app = createApp({
      assistant: t.assistant,
      telemetry,
      sessions: t.sessions,
      rateLimit: false,
    });
    const post = async (path: string, body: unknown): Promise<ChatResponse> => {
      const response = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as ChatResponse;
    };

    const first = await post('/chat', {
      message: 'Hold a Superior Double, BAR, 12 to 14 January at Larkspur Quay for Giulia Rossi',
    });
    expect(first.pendingHold?.bookingRef).toBe('BK-GC2MAK');
    expect(first.confirmedBookingRef).toBeNull();

    const second = await post('/chat/confirm', {
      sessionId: first.sessionId,
      bookingRef: 'BK-GC2MAK',
    });
    expect(second).toMatchObject({
      sessionId: first.sessionId,
      reply: 'Your booking BK-GC2MAK is confirmed.',
      pendingHold: null,
      confirmedBookingRef: 'BK-GC2MAK',
    });
    expect(t.confirmRequests()).toEqual([{ paymentToken: 'tok_ok' }]);

    // The edge recorded one telemetry line per turn, and they carry no message text.
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/Giulia|Rossi|Superior/);
    expect(telemetry.metrics().toolCalls.total).toBe(2);
  });
});
