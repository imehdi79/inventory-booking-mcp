import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, dataOf, textOf } from '../support/connect.js';

interface Hold {
  acting_as: string;
  bookingRef: string;
  bookingId: string;
  status: string;
  holdExpiresAt: string;
  total: string | null;
  currency: string;
  otherTotals?: Record<string, string>;
  alreadyExisted: boolean;
}

/** The stay the fixtures were recorded for (test/fixtures/local-2026-12-16). */
const ROSSI = {
  property: 'Larkspur Quay',
  room_type: 'Superior Double',
  rate_plan: 'BAR',
  check_in: '2027-01-12',
  check_out: '2027-01-14',
  guest_name: 'Giulia Rossi',
};
/** A few seconds after the holds were recorded, so they are still live. */
const RECORDED_AT = new Date('2026-12-16T19:30:00Z');

let session: Awaited<ReturnType<typeof connect>> | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(RECORDED_AT);
});
afterEach(async () => {
  await session?.close();
  session = undefined;
  vi.useRealTimers();
});

const writes = { paymentToken: 'tok_ok' };
const holdRequests = () =>
  (session?.engines.requests ?? []).filter((r) => r.method === 'POST' && r.path === '/bookings');

describe('hold_room', () => {
  it('holds the room and says what confirming will charge and when the hold ends', async () => {
    session = await connect({}, writes);
    const result = await session.call('hold_room', ROSSI);

    expect(dataOf<Hold>(result)).toEqual({
      acting_as: 'Alex Agent (agency_agent)',
      bookingRef: 'BK-GC2MAK',
      bookingId: 'ba604f69-5ec7-4aa8-8aeb-26a356b18437',
      status: 'held',
      holdExpiresAt: '2026-12-16T19:39:58.313Z',
      total: '€314.16',
      currency: 'EUR',
      hotel: 'Larkspur Quay (LQ)',
      roomType: 'Superior Double',
      ratePlan: 'BAR',
      checkIn: '2027-01-12',
      checkOut: '2027-01-14',
      nights: 2,
      rooms: 1,
      guestName: 'Giulia Rossi',
      cancellation:
        'Free cancellation until 2 days before arrival; after that the first night is charged.',
      alreadyExisted: false,
    });
    const text = textOf(result);
    expect(text).toContain(
      'Held 1 room for Giulia Rossi: booking BK-GC2MAK, Superior Double (BAR) at Larkspur Quay (LQ), ' +
        '2027-01-12 to 2027-01-14 (2 nights). Nothing has been charged yet. Confirming charges ' +
        '€314.16 (sell price) to the payment method the server is configured with. The hold ' +
        'expires at 2026-12-16 19:39 UTC (in about 10 minutes)',
    );
    expect(text).toContain('Ask the person before calling confirm_booking with BK-GC2MAK.');
    expect(holdRequests()).toEqual([
      {
        engine: 'booking',
        method: 'POST',
        path: '/bookings',
        query: {},
        body: {
          propertyId: '885d0281-1d2c-53b7-9d93-6ff091bb5e8f',
          roomTypeId: '92cc8f8a-6885-59ca-beab-928235f34043',
          ratePlanId: 'fee9d625-79f2-5ea9-86aa-0fa70b7846f2',
          checkIn: '2027-01-12',
          checkOut: '2027-01-14',
          rooms: 1,
          guestName: 'Giulia Rossi',
        },
        idempotencyKey: expect.stringMatching(/^hold-[A-Za-z0-9_-]{43}$/) as unknown,
      },
    ]);
  });

  it('returns the same hold, with the same key, when the call is repeated', async () => {
    session = await connect({}, writes);
    const first = dataOf<Hold>(await session.call('hold_room', ROSSI));
    const again = await session.call('hold_room', ROSSI);

    expect(dataOf<Hold>(again)).toMatchObject({
      bookingRef: first.bookingRef,
      status: 'held',
      alreadyExisted: true,
    });
    expect(textOf(again)).toContain('This is the same hold as before');
    const [a, b] = holdRequests();
    expect(a?.idempotencyKey).toBeDefined();
    expect(b?.idempotencyKey).toBe(a?.idempotencyKey);
    // The engine replayed its first answer, so the tool read the booking's current state.
    expect(session.engines.requests.at(-1)?.path).toBe(`/bookings/${first.bookingId}`);
  });

  it('derives the key from the request: codes give the same key, another guest a new one', async () => {
    session = await connect({}, writes);
    await session.call('hold_room', ROSSI);
    const byName = holdRequests()[0]?.idempotencyKey;
    await session.close();

    session = await connect({}, writes);
    await session.call('hold_room', {
      ...ROSSI,
      property: 'lq',
      room_type: 'SUP',
      rate_plan: 'bar',
      guest_name: '  Giulia   Rossi ',
    });
    await session.call('hold_room', { ...ROSSI, guest_name: 'Ana Costa' });
    const [byCode, otherGuest] = holdRequests().map((r) => r.idempotencyKey);

    expect(byCode).toBe(byName);
    expect(otherGuest).not.toBe(byName);
  });

  it('shows a manager the restricted totals the engine returns, and the agent none', async () => {
    session = await connect({ booking: 'maya@bluefin.example' }, writes);
    const result = dataOf<Hold>(
      await session.call('hold_room', { ...ROSSI, guest_name: 'Paolo Ferri' }),
    );

    expect(result).toMatchObject({
      acting_as: 'Maya Manager (agency_manager)',
      bookingRef: 'BK-5KE32V',
      total: '€314.16',
      otherTotals: { price: '€330.00', net: '€280.50', margin: '€33.66' },
    });
  });

  it('holds the same stay again once the earlier hold has expired', async () => {
    session = await connect({}, writes);
    const berg = { ...ROSSI, guest_name: 'Tomas Berg' };
    const first = dataOf<Hold>(await session.call('hold_room', berg));
    vi.setSystemTime(new Date('2026-12-16T19:45:00Z'));
    const again = dataOf<Hold>(await session.call('hold_room', berg));

    expect(first.bookingRef).toBe('BK-S72UET');
    expect(again.bookingRef).not.toBe(first.bookingRef);
    expect(again).toMatchObject({ status: 'held', alreadyExisted: false });
    const [k1, k2, k3] = holdRequests().map((r) => r.idempotencyKey);
    expect(k2).toBe(k1); // the retry, replayed by the engine
    expect(k3).not.toBe(k1); // a fresh hold after the dead one
  });

  it('names the valid options when a hotel, room type or rate plan is unknown', async () => {
    session = await connect({}, writes);
    const hotel = await session.call('hold_room', { ...ROSSI, property: 'Berlin' });
    const several = await session.call('hold_room', { ...ROSSI, property: 'Larkspur' });
    const room = await session.call('hold_room', { ...ROSSI, room_type: 'Penthouse' });
    const plan = await session.call('hold_room', { ...ROSSI, rate_plan: 'Breakfast' });

    expect(textOf(hotel)).toBe(
      'No hotel matches "Berlin". Hotels Alex Agent (agency_agent) can book: ' +
        'Larkspur Quay (LQ), Larkspur Pines (LP).',
    );
    expect(textOf(several)).toBe(
      '"Larkspur" matches several hotels: Larkspur Quay (LQ), Larkspur Pines (LP). Name one.',
    );
    expect(textOf(room)).toBe(
      'No room type at Larkspur Quay matches "Penthouse". Room types there: Family Room (FAM), ' +
        'Standard Double (STD), Suite (STE), Superior Double (SUP).',
    );
    expect(textOf(plan)).toBe(
      'No rate plan at Larkspur Quay matches "Breakfast". Rate plans there: ' +
        'Best Available Rate (BAR), Non-refundable (NONREF).',
    );
    expect(holdRequests()).toEqual([]);
  });

  it('rejects invalid input before calling the engine', async () => {
    session = await connect({}, writes);
    const result = await session.call('hold_room', { ...ROSSI, check_out: '2027-01-11' });
    const noGuest = await session.call('hold_room', { ...ROSSI, guest_name: '  ' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('check_out must be after check_in');
    expect(noGuest.isError).toBe(true);
    expect(session.engines.requests).toEqual([]);
  });

  it('explains in plain words why the engine would not hold the stay', async () => {
    session = await connect({}, writes);
    const soldOut = await session.call('hold_room', {
      ...ROSSI,
      room_type: 'Family Room',
      rooms: 5,
      guest_name: 'Group Okafor',
    });
    const minStay = await session.call('hold_room', {
      ...ROSSI,
      room_type: 'Standard Double',
      check_in: '2026-12-18',
      check_out: '2026-12-19',
      guest_name: 'Sara Lind',
    });

    expect(textOf(soldOut)).toBe(
      'Not enough rooms are left on every night of this stay (NO_AVAILABILITY). Nothing was held. ' +
        'Search availability again and pick other dates, another room type or fewer rooms.',
    );
    expect(textOf(minStay)).toBe(
      'The hotel does not sell this stay (RESTRICTION_VIOLATED): the minimum stay is longer than ' +
        'this stay. Nothing was held. Search availability for dates or rooms that are bookable.',
    );
  });

  it('tells the model a user without booking rights cannot be switched', async () => {
    session = await connect({ booking: 'fiona@larkspur.example' }, writes);
    const result = await session.call('hold_room', { ...ROSSI, guest_name: 'Marta Silva' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      'Fiona Desk (front_desk) is not allowed to do this in the booking engine (FORBIDDEN). ' +
        "The user is chosen by the server operator and can't be changed from a tool call.",
    );
  });
});
