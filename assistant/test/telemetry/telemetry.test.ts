import { describe, expect, it } from 'vitest';
import {
  MetricsAggregator,
  Telemetry,
  hashSessionId,
  percentile,
  toLogLine,
} from '../../src/telemetry/telemetry.js';
import type { TurnTrace } from '../../src/types.js';

function trace(overrides: Partial<TurnTrace> = {}): TurnTrace {
  return {
    requestId: 'req-1',
    sessionId: 'session-secret-id',
    provider: 'scripted',
    startedAt: '2026-12-16T10:00:00.000Z',
    latencyMs: 1200,
    llmCalls: [
      {
        model: 'claude-opus-5-5',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 900,
        costUsd: 0.01,
        stopReason: 'tool_use',
      },
    ],
    toolCalls: [{ name: 'hold_room', latencyMs: 250, ok: true }],
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalCostUsd: 0.01,
    ...overrides,
  };
}

describe('Telemetry log lines', () => {
  it('writes one JSON line per turn with the measured fields', () => {
    const lines: string[] = [];
    const telemetry = new Telemetry({ write: (l) => lines.push(l) });
    telemetry.record(trace({ stoppedBecause: 'step_limit' }));

    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(line).toMatchObject({
      event: 'turn',
      requestId: 'req-1',
      provider: 'scripted',
      model: 'claude-opus-5-5',
      latencyMs: 1200,
      totalCostUsd: 0.01,
      stoppedBecause: 'step_limit',
      toolCalls: [{ name: 'hold_room', latencyMs: 250, ok: true }],
    });
    expect(line['sessionHash']).toBe(hashSessionId('session-secret-id'));
    expect(lines[0]).not.toContain('session-secret-id');
  });

  it('never logs message text, tool arguments, guest names or secrets', () => {
    const secrets = [
      'Please book for Maryam Ahmadi',
      'Maryam Ahmadi',
      'guest@example.com',
      'sk-ant-api03-SECRET',
      'pay_tok_123',
    ];
    // A trace that (wrongly) carries extra fields: the allowlist must drop them.
    const dirty = {
      ...trace(),
      message: secrets[0],
      reply: 'Booked for Maryam Ahmadi',
      apiKey: secrets[3],
      toolCalls: [
        {
          name: 'hold_room',
          latencyMs: 10,
          ok: false,
          errorKind: 'engine' as const,
          args: { guestName: secrets[1], email: secrets[2], paymentToken: secrets[4] },
        },
      ],
      llmCalls: [{ ...trace().llmCalls[0], prompt: secrets[0] }],
    } as unknown as TurnTrace;

    const lines: string[] = [];
    const telemetry = new Telemetry({ write: (l) => lines.push(l) });
    telemetry.record(dirty);
    telemetry.recordFailure({ requestId: 'r2', sessionId: 'session-secret-id', latencyMs: 5 });

    const all = lines.join('\n');
    for (const secret of secrets) expect(all).not.toContain(secret);
    expect(all).not.toContain('args');
    expect(all).not.toContain('session-secret-id');
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      toolCalls: [{ name: 'hold_room', ok: false, errorKind: 'engine' }],
    });
    expect(JSON.parse(lines[1] ?? '')).toEqual({
      event: 'turn_failed',
      requestId: 'r2',
      sessionHash: hashSessionId('session-secret-id'),
      latencyMs: 5,
      errorKind: 'assistant_error',
    });
  });

  it('reports a null model and null stop reason when the turn made no LLM call', () => {
    const line = toLogLine(trace({ llmCalls: [] }));
    expect(line.model).toBeNull();
    expect(line.stoppedBecause).toBeNull();
  });

  it('keeps going when the writer throws', () => {
    const telemetry = new Telemetry({
      write: () => {
        throw new Error('disk full');
      },
    });
    expect(() => telemetry.record(trace())).not.toThrow();
    expect(telemetry.metrics().turns).toBe(1);
  });
});

describe('percentile', () => {
  it('uses the nearest-rank method', () => {
    const values = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];
    expect(percentile(values, 50)).toBe(5);
    expect(percentile(values, 95)).toBe(10);
    expect(percentile(values, 0)).toBe(1);
    expect(percentile(values, 100)).toBe(10);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([42], 95)).toBe(42);
  });
});

describe('MetricsAggregator', () => {
  it('aggregates count, latency percentiles, cost and tool error rate', () => {
    const agg = new MetricsAggregator();
    for (let i = 1; i <= 20; i += 1) {
      agg.add(
        trace({
          latencyMs: i * 100,
          totalCostUsd: i === 20 ? null : 0.01,
          toolCalls:
            i % 4 === 0
              ? [
                  { name: 'search_availability', latencyMs: 1, ok: true },
                  { name: 'hold_room', latencyMs: 1, ok: false, errorKind: 'engine' },
                ]
              : [{ name: 'search_availability', latencyMs: 1, ok: true }],
          stoppedBecause: i === 7 ? 'step_limit' : undefined,
        }),
      );
    }
    agg.addFailure(50);

    const m = agg.snapshot();
    expect(m.turns).toBe(20);
    expect(m.failedTurns).toBe(1);
    expect(m.latencyMs.p50).toBe(1000);
    expect(m.latencyMs.p95).toBe(1900);
    expect(m.latencyMs.max).toBe(2000);
    expect(m.cost.totalUsd).toBeCloseTo(0.19);
    expect(m.cost.meanUsd).toBeCloseTo(0.01);
    expect(m.cost.turnsWithUnknownCost).toBe(1);
    expect(m.toolCalls).toEqual({ total: 25, errors: 5, errorRate: 0.2 });
    expect(m.llmCalls).toBe(20);
    expect(m.tokens).toEqual({ input: 20_000, output: 4000 });
    expect(m.stoppedBecause).toEqual({ step_limit: 1 });
  });

  it('starts empty with nulls instead of made-up numbers', () => {
    const m = new MetricsAggregator().snapshot();
    expect(m.latencyMs).toEqual({ p50: null, p95: null, mean: null, max: null });
    expect(m.cost.meanUsd).toBeNull();
    expect(m.toolCalls.errorRate).toBeNull();
  });

  it('keeps percentiles over a bounded window', () => {
    const agg = new MetricsAggregator(3);
    for (const ms of [1000, 1000, 1000, 1, 2, 3]) agg.add(trace({ latencyMs: ms }));
    const m = agg.snapshot();
    expect(m.latencyWindow).toBe(3);
    expect(m.latencyMs.p95).toBe(3);
    expect(m.latencyMs.max).toBe(1000);
  });
});
