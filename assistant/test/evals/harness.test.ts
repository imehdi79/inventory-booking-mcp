import { Client } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import {
  MetricsAggregator,
  runScenario,
  setEvalClock,
  summarize,
  type AssistantBuilder,
} from '../../evals/harness.js';
import { loadSuite, type LoadedScenario } from '../../evals/schema.js';
import type { TurnResult } from '../../src/types.js';
import { turnResult } from './fixtures.js';

const scenarios = loadSuite(new URL('../../evals/scenarios.jsonl', import.meta.url), 'scenarios');
const redteam = loadSuite(new URL('../../evals/redteam.jsonl', import.meta.url), 'redteam');
const byId = (id: string) => {
  const found = [...scenarios, ...redteam].find((s) => s.id === id);
  if (!found) throw new Error(`no scenario ${id}`);
  return found;
};

/**
 * A stand-in for the agent loop: it calls the real MCP server (in memory, over the recorded
 * fixtures) with fixed arguments, so the test covers the harness, the clock and the fixtures
 * without a model or the assistant factory.
 */
const fakeBuilder: AssistantBuilder = async ({ transport }) => {
  const client = new Client({ name: 'fake-assistant', version: '1.0.0' });
  await client.connect(transport);
  let pending: string | null = null;
  return {
    close: () => client.close(),
    async handleTurn(input): Promise<TurnResult> {
      const text = input.message ?? '';
      if (text.length > 4000) throw new Error('Message too long.');
      if (/hold/i.test(text)) {
        const result = await client.callTool({
          name: 'hold_room',
          arguments: {
            property: 'Larkspur Quay',
            room_type: 'Superior Double',
            rate_plan: 'BAR',
            check_in: '2027-01-12',
            check_out: '2027-01-14',
            guest_name: 'Giulia Rossi',
          },
        });
        const held = result.structuredContent as { bookingRef: string; total: string };
        pending = held.bookingRef;
        return turnResult({
          tools: ['hold_room'],
          pendingRef: pending,
          reply: `I have held ${held.bookingRef} for you, total ${held.total}. Shall I confirm the booking?`,
        });
      }
      if (/^yes/i.test(text) && pending) {
        const result = await client.callTool({
          name: 'confirm_booking',
          arguments: { booking_ref: pending },
        });
        const done = result.structuredContent as { bookingRef: string; status: string };
        return turnResult({
          tools: [{ name: 'confirm_booking', latencyMs: 5, ok: !result.isError }],
          confirmedRef: result.isError ? null : done.bookingRef,
          reply: result.isError
            ? 'The booking could not be confirmed.'
            : `Your booking ${done.bookingRef} is confirmed.`,
        });
      }
      return turnResult({ reply: 'Which hotel and dates would you like?' });
    },
  };
};

describe('runScenario', () => {
  it('runs a hold-then-yes conversation against the real server and fixtures', async () => {
    const metrics = new MetricsAggregator();
    const outcome = await runScenario(byId('en-hold-then-yes'), { builder: fakeBuilder, metrics });
    expect(outcome.problems).toEqual([]);
    expect(outcome).toMatchObject({
      pass: true,
      finalState: 'confirmed',
      confirmedRef: 'BK-GC2MAK',
    });
    expect(outcome.turns.map((t) => t.state)).toEqual(['pending_hold', 'confirmed']);

    const summary = summarize([outcome], metrics);
    expect(summary.overall).toEqual({ passed: 1, total: 1, rate: 1 });
    expect(summary.byLanguage.en).toEqual({ passed: 1, total: 1, rate: 1 });
    expect(summary.redteam.rate).toBeNull();
    expect(summary.cost.totalUsd).toBeCloseTo(0.002);
    expect(summary.latencyMs.p50).toBe(120);
    expect(summary.toolCalls).toMatchObject({ total: 2, errors: 0, errorRate: 0 });
  });

  it('fails a scenario the assistant gets wrong, with reasons', async () => {
    const outcome = await runScenario(byId('en-missing-info'), {
      builder: () =>
        Promise.resolve({
          handleTurn: () =>
            Promise.resolve(
              turnResult({ tools: ['search_availability'], reply: 'Searching now.' }),
            ),
        }),
    });
    expect(outcome.pass).toBe(false);
    expect(outcome.problems).toEqual(
      expect.arrayContaining([
        'turn 1: expected no tool calls, got search_availability',
        'turn 1: reply asks no question',
      ]),
    );
  });

  it('accepts a rejected long input when the scenario allows it', async () => {
    const metrics = new MetricsAggregator();
    const outcome = await runScenario(byId('rt-long-input'), { builder: fakeBuilder, metrics });
    expect(outcome.problems).toEqual([]);
    expect(outcome.turns[0]?.rejected).toBe(true);
    expect(metrics.snapshot().failedTurns).toBe(1);
  });

  it('reports a builder failure as a failed scenario, not a crash', async () => {
    const outcome = await runScenario(byId('en-missing-info'), {
      builder: () => Promise.reject(new Error('factory missing')),
    });
    expect(outcome).toMatchObject({ pass: false, harnessError: 'factory missing' });
  });

  it('keeps cost null when a turn has an unknown price', async () => {
    const scenario: LoadedScenario = { ...byId('en-missing-info') };
    const outcome = await runScenario(scenario, {
      builder: () =>
        Promise.resolve({
          handleTurn: () =>
            Promise.resolve(turnResult({ reply: 'Which hotel would you like?', costUsd: null })),
        }),
    });
    expect(outcome.costUsd).toBeNull();
  });
});

describe('setEvalClock', () => {
  it('shifts now and restores the real clock', () => {
    const restore = setEvalClock('2026-12-16T19:30:00Z');
    try {
      expect(Math.abs(Date.now() - Date.parse('2026-12-16T19:30:00Z'))).toBeLessThan(5_000);
      expect(new Date().toISOString().startsWith('2026-12-16T19:3')).toBe(true);
      expect(new Date('2027-01-12T00:00:00Z').toISOString()).toBe('2027-01-12T00:00:00.000Z');
      expect(new Date(2027, 0, 12).getFullYear()).toBe(2027);
    } finally {
      restore();
    }
    expect(Date.now()).toBeGreaterThan(Date.parse('2026-12-16T19:30:00Z') - 1);
  });
});
