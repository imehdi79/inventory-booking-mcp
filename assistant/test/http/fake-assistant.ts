import type { Assistant, PendingHold, TurnInput, TurnResult, TurnTrace } from '../../src/types.js';

export const HOLD: PendingHold = {
  bookingRef: 'BK-1001',
  summary: 'Double room, 2 guests, Fri 18 Dec to Sun 20 Dec',
  expiresAt: '2026-12-16T10:15:00.000Z',
  total: '€188.50',
};

export function fakeTrace(sessionId: string, overrides: Partial<TurnTrace> = {}): TurnTrace {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    sessionId,
    provider: 'scripted',
    startedAt: '2026-12-16T10:00:00.000Z',
    latencyMs: 640,
    llmCalls: [
      {
        model: 'scripted-model',
        inputTokens: 500,
        outputTokens: 80,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 600,
        costUsd: 0.0042,
        stopReason: 'end_turn',
      },
    ],
    toolCalls: [],
    totalInputTokens: 500,
    totalOutputTokens: 80,
    totalCostUsd: 0.0042,
    ...overrides,
  };
}

type Responder = (
  input: TurnInput,
) => Promise<Omit<TurnResult, 'trace'>> | Omit<TurnResult, 'trace'>;

/** Records every turn and answers with a scripted responder. */
export class FakeAssistant implements Assistant {
  readonly inputs: TurnInput[] = [];

  constructor(private readonly respond: Responder = defaultResponder) {}

  async handleTurn(input: TurnInput): Promise<TurnResult> {
    this.inputs.push(input);
    const result = await this.respond(input);
    return { ...result, trace: fakeTrace(input.sessionId) };
  }
}

/** Holds a room on any message, confirms on a confirm action, drops the hold on decline. */
export function defaultResponder(input: TurnInput): Omit<TurnResult, 'trace'> {
  if (input.action?.kind === 'confirm') {
    return {
      reply: `Your booking ${input.action.bookingRef} is confirmed.`,
      pendingHold: null,
      confirmedBookingRef: input.action.bookingRef,
    };
  }
  if (input.action?.kind === 'decline') {
    return {
      reply: 'No problem, I released the hold.',
      pendingHold: null,
      confirmedBookingRef: null,
    };
  }
  return {
    reply: 'I found a double room and held it for 15 minutes.',
    pendingHold: HOLD,
    confirmedBookingRef: null,
  };
}
