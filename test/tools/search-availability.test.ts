import { afterEach, describe, expect, it } from 'vitest';
import { connect, dataOf, textOf } from '../support/connect.js';

interface Option {
  room_type: string;
  rate_plan: string;
  bookable: boolean;
  not_bookable_because: string[];
  rooms_left: number;
  price_basis: string | null;
  per_night: string | null;
  total: string | null;
  other_totals?: Record<string, string>;
  cancellation: string;
}
interface Hotel {
  code: string;
  name: string;
  options: Option[];
  left_out_room_types?: string[];
}
interface Availability {
  acting_as: string;
  stay: { check_in: string; check_out: string; nights: number; rooms: number };
  hotels: Hotel[];
}

const STAY = { check_in: '2026-12-18', check_out: '2026-12-20' };

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe('search_availability', () => {
  it('searches every hotel the agent can book, cheapest bookable option first', async () => {
    session = await connect();
    const result = await session.call('search_availability', STAY);
    const data = dataOf<Availability>(result);

    expect(data.acting_as).toBe('Alex Agent (agency_agent)');
    expect(data.stay).toEqual({ ...STAY, nights: 2, rooms: 1 });
    expect(data.hotels.map((h) => [h.code, h.options.length])).toEqual([
      ['LQ', 8],
      ['LP', 6],
    ]);
    expect(data.hotels[0]?.options[0]).toEqual({
      room_type: 'Standard Double',
      rate_plan: 'NONREF',
      bookable: true,
      not_bookable_because: [],
      rooms_left: 58,
      price_basis: 'sell',
      per_night: '€123.38',
      total: '€246.76',
      cancellation: 'Non-refundable: cancelling charges the whole stay.',
    });
    expect(textOf(result)).toContain('Prices are sell prices.');
  });

  it('matches a hotel by code, by name or by part of a name', async () => {
    session = await connect();
    const codes = async (property: string) =>
      dataOf<Availability>(
        await session!.call('search_availability', { ...STAY, property }),
      ).hotels.map((h) => h.code);

    expect(await codes('lq')).toEqual(['LQ']);
    expect(await codes('Larkspur Pines')).toEqual(['LP']);
    expect(await codes('larkspur')).toEqual(['LQ', 'LP']);
  });

  it('says why an option cannot be booked and lists it after the bookable ones', async () => {
    session = await connect();
    const data = dataOf<Availability>(
      await session.call('search_availability', {
        property: 'LQ',
        check_in: '2026-12-18',
        check_out: '2026-12-19',
      }),
    );
    const options = data.hotels[0]?.options ?? [];
    const standard = options.filter((o) => o.room_type === 'Standard Double');

    expect(standard).toHaveLength(2);
    expect(standard.every((o) => !o.bookable)).toBe(true);
    expect(standard[0]?.not_bookable_because).toEqual([
      'the minimum stay is longer than this stay',
    ]);
    expect(options.slice(-2).map((o) => o.room_type)).toEqual([
      'Standard Double',
      'Standard Double',
    ]);
  });

  it('leaves out room types that sleep fewer guests than asked', async () => {
    session = await connect();
    const data = dataOf<Availability>(
      await session.call('search_availability', { ...STAY, property: 'LQ', guests_per_room: 3 }),
    );
    const hotel = data.hotels[0];

    expect(new Set(hotel?.options.map((o) => o.room_type))).toEqual(
      new Set(['Family Room', 'Suite']),
    );
    expect(hotel?.left_out_room_types).toEqual(['Standard Double', 'Superior Double']);
  });

  it('shows every total the role may see, leading with the sell price', async () => {
    session = await connect({ booking: 'maya@bluefin.example' });
    const data = dataOf<Availability>(
      await session.call('search_availability', { ...STAY, property: 'LQ' }),
    );
    const family = data.hotels[0]?.options.find(
      (o) => o.room_type === 'Family Room' && o.rate_plan === 'BAR',
    );

    expect(data.acting_as).toBe('Maya Manager (agency_manager)');
    expect(family).toMatchObject({
      price_basis: 'sell',
      total: '€479.80',
      other_totals: { price: '€504.00', net: '€428.40', margin: '€51.40' },
    });
  });

  it('rejects check_out before check_in without calling the engine', async () => {
    session = await connect();
    const result = await session.call('search_availability', {
      check_in: '2026-12-20',
      check_out: '2026-12-18',
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('check_out must be after check_in');
    expect(session.engines.requests).toEqual([]);
  });

  it('rejects dates that do not exist', async () => {
    session = await connect();
    const result = await session.call('search_availability', {
      check_in: '2027-02-27',
      check_out: '2027-02-30',
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Not a real date');
    expect(session.engines.requests).toEqual([]);
  });

  it('answers an unknown hotel with the hotels the user can book', async () => {
    session = await connect();
    const result = await session.call('search_availability', { ...STAY, property: 'Hilton' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      'No hotel matches "Hilton". Hotels Alex Agent (agency_agent) can book: ' +
        'Larkspur Quay (LQ), Larkspur Pines (LP).',
    );
  });
});
