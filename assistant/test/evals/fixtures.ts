import type { PendingHold, ToolCallTrace, TurnResult } from '../../src/types.js';

/** A synthetic TurnResult for the expectation checker. */
export function turnResult(
  options: {
    reply?: string;
    tools?: (string | ToolCallTrace)[];
    pendingRef?: string | null;
    confirmedRef?: string | null;
    llmCalls?: number;
    costUsd?: number | null;
  } = {},
): TurnResult {
  const pendingHold: PendingHold | null = options.pendingRef
    ? {
        bookingRef: options.pendingRef,
        summary: `Hold ${options.pendingRef}`,
        expiresAt: '2026-12-16T19:39:58.313Z',
        total: '€314.16',
      }
    : null;
  return {
    reply: options.reply ?? 'Here you go.',
    pendingHold,
    confirmedBookingRef: options.confirmedRef ?? null,
    trace: {
      requestId: 'req-1',
      sessionId: 'session-1',
      provider: 'scripted',
      startedAt: '2026-12-16T19:30:00.000Z',
      latencyMs: 120,
      llmCalls: Array.from({ length: options.llmCalls ?? 1 }, () => ({
        model: 'scripted',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 50,
        costUsd: options.costUsd === undefined ? 0.001 : options.costUsd,
        stopReason: 'end_turn' as const,
      })),
      toolCalls: (options.tools ?? []).map((t) =>
        typeof t === 'string' ? { name: t, latencyMs: 10, ok: true } : t,
      ),
      totalInputTokens: 10,
      totalOutputTokens: 5,
      totalCostUsd: options.costUsd === undefined ? 0.001 : options.costUsd,
    },
  };
}
