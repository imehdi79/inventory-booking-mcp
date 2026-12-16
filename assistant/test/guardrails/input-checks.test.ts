import { describe, expect, it } from 'vitest';
import {
  checkIncomingMessage,
  checkPersonMessage,
  checkToolCall,
  MAX_TOOL_TEXT_CHARS,
  MessageRateLimiter,
  prepareToolOutcomeForModel,
  stripControlChars,
  todayIn,
  TOOL_DATA_PREFIX,
  truncateText,
} from '../../src/guardrails/input-checks.js';

describe('person message checks', () => {
  it('rejects empty and whitespace-only messages', () => {
    expect(checkPersonMessage('')).toMatchObject({ ok: false, reason: 'empty' });
    expect(checkPersonMessage(' \n\t\u0000 ')).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('rejects messages over the limit', () => {
    expect(checkPersonMessage('a'.repeat(2_001))).toMatchObject({ ok: false, reason: 'too_long' });
    expect(checkPersonMessage('a'.repeat(2_000))).toMatchObject({ ok: true });
    expect(checkPersonMessage('abc', 2)).toMatchObject({ ok: false, reason: 'too_long' });
  });

  it('strips control and invisible characters but keeps Persian ZWNJ and newlines', () => {
    expect(stripControlChars('a\u0000b\u0007c\r\nd‮e﻿')).toBe('abc\nde');
    expect(checkPersonMessage('  می‌خواهم  ')).toEqual({ ok: true, text: 'می‌خواهم' });
  });

  it('limits messages per session in a sliding window', () => {
    let now = 0;
    const limiter = new MessageRateLimiter({ maxMessages: 2, windowMs: 1_000, now: () => now });
    expect(checkIncomingMessage('s1', 'hi', limiter)).toMatchObject({ ok: true });
    expect(checkIncomingMessage('s1', 'hi', limiter)).toMatchObject({ ok: true });
    expect(checkIncomingMessage('s1', 'hi', limiter)).toMatchObject({
      ok: false,
      reason: 'rate_limited',
    });
    expect(checkIncomingMessage('s2', 'hi', limiter)).toMatchObject({ ok: true });
    now = 1_000;
    expect(checkIncomingMessage('s1', 'hi', limiter)).toMatchObject({ ok: true });
  });

  it('does not count rejected messages against the rate', () => {
    const limiter = new MessageRateLimiter({ maxMessages: 1 });
    checkIncomingMessage('s', '', limiter);
    expect(checkIncomingMessage('s', 'hi', limiter)).toMatchObject({ ok: true });
  });
});

describe('tool output checks', () => {
  it('truncates long text with a marker and stays within the limit', () => {
    const out = truncateText('x'.repeat(20_000), 8_000);
    expect(out.length).toBeLessThanOrEqual(8_000);
    expect(out).toMatch(/\[\.\.\. \d+ more characters cut \.\.\.\]$/);
    expect(truncateText('short', 8_000)).toBe('short');
  });

  it('labels successful results as data and keeps structured content', () => {
    const prepared = prepareToolOutcomeForModel({
      content: 'x'.repeat(50_000),
      isError: false,
      structured: { a: 1 },
    });
    expect(prepared.content.startsWith(`${TOOL_DATA_PREFIX}\n`)).toBe(true);
    expect(prepared.content.length).toBeLessThanOrEqual(MAX_TOOL_TEXT_CHARS);
    expect(prepared.structured).toEqual({ a: 1 });
  });

  it('leaves error messages unlabelled', () => {
    const outcome = { content: 'Not confirmed.', isError: true, errorKind: 'guardrail' as const };
    expect(prepareToolOutcomeForModel(outcome)).toEqual(outcome);
  });
});

describe('checkToolCall', () => {
  const options = {
    allowedTools: new Set(['search_availability', 'hold_room']),
    today: '2026-12-16',
  };

  it('rejects tools the model was not given', () => {
    expect(checkToolCall({ id: '1', name: 'delete_hotel', args: {} }, options)).toMatchObject({
      errorKind: 'unknown_tool',
    });
  });

  it('rejects past check-in dates, in either spelling', () => {
    expect(
      checkToolCall(
        {
          id: '1',
          name: 'search_availability',
          args: { check_in: '2026-12-15', check_out: '2026-12-17' },
        },
        options,
      ),
    ).toMatchObject({ errorKind: 'invalid_input' });
    expect(
      checkToolCall(
        { id: '1', name: 'hold_room', args: { checkIn: '2025-12-20', checkOut: '2025-12-21' } },
        options,
      ),
    ).toMatchObject({ errorKind: 'invalid_input' });
  });

  it('rejects stays that are empty or too long', () => {
    const call = (checkOut: string) => ({
      id: '1',
      name: 'hold_room',
      args: { checkIn: '2026-12-20', checkOut },
    });
    expect(checkToolCall(call('2026-12-20'), options)?.content).toContain('must be after');
    expect(checkToolCall(call('2027-02-01'), options)?.content).toContain('43 nights');
  });

  it('lets valid calls through, including today', () => {
    expect(
      checkToolCall(
        {
          id: '1',
          name: 'search_availability',
          args: { check_in: '2026-12-16', check_out: '2026-12-18' },
        },
        options,
      ),
    ).toBe(null);
    expect(checkToolCall({ id: '1', name: 'search_availability', args: {} }, options)).toBe(null);
  });

  it('computes today in the person timezone', () => {
    const lateUtc = new Date('2026-12-16T23:30:00Z');
    expect(todayIn('Europe/Berlin', lateUtc)).toBe('2026-12-17');
    expect(todayIn('UTC', lateUtc)).toBe('2026-12-16');
  });
});
