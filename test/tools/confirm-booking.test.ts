import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, dataOf, textOf } from '../support/connect.js';

interface Confirmed {
  acting_as: string;
  bookingRef: string;
  status: string;
  total: string | null;
  alreadyConfirmed: boolean;
}

/** Holds recorded in test/fixtures/local-2026-12-16 and what happened to each. */
const REF = {
  rossi: 'BK-GC2MAK', // confirmed with tok_ok
  costa: 'BK-RPAY4K', // declined (tok_declined)
  weber: 'BK-H9QRRU', // payment timeout (tok_timeout), then confirmed on retry
  novak: 'BK-JUTRPE', // cancelled by the manager before confirming
  berg: 'BK-S72UET', // left to expire
};

let session: Awaited<ReturnType<typeof connect>> | undefined;
const outputs: CallToolResult[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-16T19:30:00Z'));
});
afterEach(async () => {
  await session?.close();
  session = undefined;
  vi.useRealTimers();
});

async function confirm(token: string, ref: string, times = 1): Promise<CallToolResult[]> {
  session ??= await connect({}, { paymentToken: token });
  const results: CallToolResult[] = [];
  for (let i = 0; i < times; i++) {
    const result = await session.call('confirm_booking', { booking_ref: ref });
    results.push(result);
    outputs.push(result);
  }
  return results;
}

const confirmRequests = () =>
  (session?.engines.requests ?? []).filter(
    (r) => r.method === 'POST' && r.path.endsWith('/confirm'),
  );

describe('confirm_booking', () => {
  it('confirms a hold by its reference and says what was charged', async () => {
    const [result] = await confirm('tok_ok', REF.rossi.toLowerCase());
    if (!result) throw new Error('no result');

    expect(dataOf<Confirmed>(result)).toEqual({
      acting_as: 'Alex Agent (agency_agent)',
      bookingRef: 'BK-GC2MAK',
      bookingId: 'ba604f69-5ec7-4aa8-8aeb-26a356b18437',
      status: 'confirmed',
      total: '€314.16',
      currency: 'EUR',
      confirmedAt: '2026-12-16T19:29:58.345Z',
      hotel: 'Larkspur Quay',
      checkIn: '2027-01-12',
      checkOut: '2027-01-14',
      nights: 2,
      rooms: 1,
      guestName: 'Giulia Rossi',
      alreadyConfirmed: false,
    });
    expect(textOf(result)).toContain(
      'Confirmed booking BK-GC2MAK for Giulia Rossi at Larkspur Quay: €314.16 charged.',
    );
    expect(confirmRequests()).toEqual([
      expect.objectContaining({
        path: '/bookings/ba604f69-5ec7-4aa8-8aeb-26a356b18437/confirm',
        body: { paymentToken: 'tok_ok' },
        idempotencyKey: expect.stringMatching(/^confirm-[A-Za-z0-9_-]{43}$/) as unknown,
      }),
    ]);
  });

  it('charges once when the call is repeated', async () => {
    const [, again] = await confirm('tok_ok', REF.rossi, 2);
    if (!again) throw new Error('no result');

    expect(dataOf<Confirmed>(again)).toMatchObject({ status: 'confirmed', alreadyConfirmed: true });
    expect(textOf(again)).toContain('was already confirmed by an earlier identical request');
    const [a, b] = confirmRequests();
    expect(b?.idempotencyKey).toBe(a?.idempotencyKey);
  });

  it('uses one key per booking', async () => {
    await confirm('tok_ok', REF.rossi);
    await confirm('tok_ok', REF.novak);
    const [a, b] = confirmRequests();

    expect(a?.idempotencyKey).not.toBe(b?.idempotencyKey);
  });

  it('reports a declined payment, and a retry does not charge a second time', async () => {
    const results = await confirm('tok_declined', REF.costa, 2);
    const message =
      'The payment was declined (PAYMENT_DECLINED). Nothing was charged; the hold stays until it ' +
      "expires. The payment method is set by the server operator and can't be changed from a " +
      'tool call, so tell the user.';

    expect(results.map((r) => [r.isError, textOf(r)])).toEqual([
      [true, message],
      [true, message],
    ]);
    const [a, b] = confirmRequests();
    expect(b?.idempotencyKey).toBe(a?.idempotencyKey);
  });

  it('after a payment timeout, retries with the same key and confirms once', async () => {
    const [timedOut, retried] = await confirm('tok_timeout', REF.weber, 2);
    if (!timedOut || !retried) throw new Error('no result');

    expect(timedOut.isError).toBe(true);
    expect(textOf(timedOut)).toBe(
      'The payment provider did not answer in time (PAYMENT_TIMEOUT); the charge may have gone ' +
        'through. Repeat the same call: it is safe and charges at most once.',
    );
    expect(dataOf<Confirmed>(retried)).toMatchObject({
      bookingRef: REF.weber,
      status: 'confirmed',
      total: '€314.16',
    });
    const [a, b] = confirmRequests();
    expect(a?.idempotencyKey).toBeDefined();
    expect(b?.idempotencyKey).toBe(a?.idempotencyKey);
  });

  it('explains why a cancelled or expired hold cannot be confirmed', async () => {
    const [cancelled] = await confirm('tok_ok', REF.novak);
    const [expired] = await confirm('tok_ok', REF.berg);

    expect(textOf(cancelled ?? { content: [] })).toBe(
      'The booking is not in a state that allows this (INVALID_TRANSITION): A cancelled booking ' +
        'cannot become confirmed. Nothing was changed or charged.',
    );
    expect(textOf(expired ?? { content: [] })).toBe(
      'The hold ran out before it was confirmed (HOLD_EXPIRED). Nothing was charged and the rooms ' +
        'are released. Make a new hold, then confirm that one.',
    );
  });

  it('says so when no visible booking has the reference, without confirming anything', async () => {
    const [result] = await confirm('tok_ok', 'BK-ZZZZZZ');

    expect(result?.isError).toBe(true);
    expect(textOf(result ?? { content: [] })).toBe(
      'No booking BK-ZZZZZZ among the bookings Alex Agent (agency_agent) can see. Use the booking ' +
        "reference hold_room returned; a hold made as another user can't be confirmed here.",
    );
    expect(confirmRequests()).toEqual([]);
  });

  it('rejects something that is not a booking reference before calling the engine', async () => {
    const [result] = await confirm('tok_ok', '885d0281-1d2c-53b7-9d93-6ff091bb5e8f');

    expect(result?.isError).toBe(true);
    expect(textOf(result ?? { content: [] })).toContain(
      'Use the booking reference hold_room returned',
    );
    expect(session?.engines.requests).toEqual([]);
  });

  it('never puts the payment token in a result or an error', () => {
    expect(outputs.length).toBeGreaterThan(5);
    for (const result of outputs) {
      expect(JSON.stringify(result)).not.toMatch(/tok_/);
    }
  });

  it('takes no payment token, user or key from the model', async () => {
    session = await connect({}, { paymentToken: 'tok_ok' });
    const { tools } = await session.client.listTools();
    const inputs = tools.find((t) => t.name === 'confirm_booking')?.inputSchema.properties;

    expect(Object.keys(inputs ?? {})).toEqual(['booking_ref']);
  });
});
