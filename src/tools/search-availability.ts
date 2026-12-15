import { z } from 'zod';
import type { BookingApi } from '../engines/booking.js';
import { describeUser } from '../engines/client.js';
import type { AvailabilityOption, Money, Property } from '../engines/schemas.js';
import { formatMoney, markdownTable, normalize, plural } from '../format.js';
import { defineTool, ToolInputError } from './define.js';

const MAX_NIGHTS = 30;
const MAX_HOTELS = 10;
const DAY_MS = 86_400_000;

/** Why the engine says an option can't be booked, in words a guest would understand. */
const REASONS: Record<string, string> = {
  STOP_SELL: 'the hotel has stopped selling this room for these dates',
  NO_AVAILABILITY: 'sold out on at least one night',
  CTA: 'arrivals are closed on the check-in date',
  CTD: 'departures are closed on the check-out date',
  MIN_LOS: 'the minimum stay is longer than this stay',
};

const CANCELLATION: Record<string, { label: string; text: string }> = {
  FLEX_2D_FIRST_NIGHT: {
    label: 'Free until 2 days before',
    text: 'Free cancellation until 2 days before arrival; after that the first night is charged.',
  },
  NON_REFUNDABLE: {
    label: 'Non-refundable',
    text: 'Non-refundable: cancelling charges the whole stay.',
  },
};

/** Which price to lead with: what an agency sells at, else the hotel's public price, else net. */
const PRICE_BASES = ['sell', 'price', 'net'] as const;
type PriceBasis = (typeof PRICE_BASES)[number];
const TOTAL_KEYS = {
  price: 'priceTotal',
  net: 'netTotal',
  sell: 'sellTotal',
  margin: 'marginTotal',
} as const;

const nightsBetween = (checkIn: string, checkOut: string) =>
  Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / DAY_MS);

/**
 * A calendar date. Not z.iso.date(): its leap-year regex costs ~300 characters of every
 * tools/list response. The short pattern plus a round-trip check rejects 2026-02-30 just the same.
 */
const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => {
    const time = Date.parse(`${d}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(d);
  }, 'Not a real date');

const Input = z
  .object({
    check_in: IsoDate.describe('Arrival date, YYYY-MM-DD.'),
    check_out: IsoDate.describe(
      `Departure date, YYYY-MM-DD. After check_in, at most ${MAX_NIGHTS} nights later.`,
    ),
    property: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Hotel name or code such as "Larkspur Quay" or "LQ"; part of a name searches every hotel ' +
          'it matches. Omit to search every hotel the user can book.',
      ),
    rooms: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(1)
      .describe('Rooms needed, each for the whole stay.'),
    guests_per_room: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe('People per room. Room types that sleep fewer are left out.'),
  })
  .refine((i) => nightsBetween(i.check_in, i.check_out) >= 1, {
    path: ['check_out'],
    message: 'check_out must be after check_in',
  })
  .refine((i) => nightsBetween(i.check_in, i.check_out) <= MAX_NIGHTS, {
    path: ['check_out'],
    message: `Search at most ${MAX_NIGHTS} nights at a time`,
  });

const Option = z.object({
  room_type: z.string(),
  rate_plan: z.string(),
  bookable: z.boolean(),
  not_bookable_because: z.array(z.string()),
  rooms_left: z.number().int(),
  price_basis: z
    .enum(PRICE_BASES)
    .nullable()
    .describe('Which price "per_night" and "total" are: sell (agency), price (hotel) or net'),
  per_night: z.string().nullable().describe('One amount, or a range when nights differ'),
  total: z
    .string()
    .nullable()
    .describe('For all nights and rooms; null if the user sees no prices'),
  other_totals: z.record(z.string(), z.string()).optional(),
  cancellation: z.string(),
});

const Hotel = z.object({
  code: z.string(),
  name: z.string(),
  options: z.array(Option),
  left_out_room_types: z.array(z.string()).optional().describe('Too small for guests_per_room'),
});

const Output = z.object({
  acting_as: z.string().describe('The engine user whose permissions and prices applied'),
  stay: z.object({
    check_in: z.string(),
    check_out: z.string(),
    nights: z.number().int(),
    rooms: z.number().int(),
  }),
  hotels: z.array(Hotel),
  note: z.string().optional(),
});

type OptionOut = z.output<typeof Option>;

export const searchAvailability = defineTool({
  name: 'search_availability',
  title: 'Search hotel availability',
  description:
    'Search the hotel booking engine for rooms and prices for a stay. Returns every room type and ' +
    'rate plan with rooms left, price per night and total, the cancellation terms, and why an ' +
    'option cannot be booked (sold out, stop-sell, minimum stay, closed to arrival or departure). ' +
    'Prices are those the configured user may see; an agency agent sees sell prices.',
  inputSchema: Input,
  outputSchema: Output,
  // run() only reads (GET /properties, /availability; the client's login POST changes no data):
  // nothing is held or booked, so a repeat is harmless. Open world: it calls the booking engine.
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },

  async run(input, { booking }) {
    const [me, properties] = await Promise.all([booking.whoAmI(), booking.properties()]);
    const actingAs = describeUser(me);
    const targets = pickHotels(properties, input.property, actingAs);
    const nights = nightsBetween(input.check_in, input.check_out);

    const hotels = await Promise.all(
      targets.slice(0, MAX_HOTELS).map((p) => searchHotel(booking, p, input)),
    );
    const note =
      targets.length > MAX_HOTELS
        ? `Searched the first ${MAX_HOTELS} of ${targets.length} hotels. Name a hotel to search the rest.`
        : undefined;

    const structured = {
      acting_as: actingAs,
      stay: { check_in: input.check_in, check_out: input.check_out, nights, rooms: input.rooms },
      hotels,
      ...(note === undefined ? {} : { note }),
    };
    return { structured, text: toText(structured) };
  },
});

function pickHotels(all: Property[], query: string | undefined, actingAs: string): Property[] {
  const list = all.map((p) => `${p.name} (${p.code})`).join(', ');
  if (all.length === 0) throw new ToolInputError(`${actingAs} can't see any hotels.`);
  if (query === undefined) return all;
  const q = normalize(query);
  const exact = all.filter((p) => normalize(p.code) === q || normalize(p.name) === q);
  if (exact.length > 0) return exact;
  const words = q.split(/\s+/).filter(Boolean);
  const partial = all.filter((p) => words.every((w) => normalize(p.name).includes(w)));
  if (partial.length > 0) return partial;
  throw new ToolInputError(`No hotel matches "${query}". Hotels ${actingAs} can book: ${list}.`);
}

async function searchHotel(
  booking: BookingApi,
  property: Property,
  input: z.output<typeof Input>,
): Promise<z.output<typeof Hotel>> {
  const [options, detail] = await Promise.all([
    booking.availability({
      propertyId: property.id,
      checkIn: input.check_in,
      checkOut: input.check_out,
      rooms: input.rooms,
    }),
    input.guests_per_room === undefined ? undefined : booking.property(property.id),
  ]);

  let kept = options;
  const leftOut = new Set<string>();
  const guests = input.guests_per_room;
  if (detail && guests !== undefined) {
    const sleeps = new Map(detail.roomTypes.map((rt) => [rt.id, rt.maxOccupancy]));
    kept = options.filter((o) => {
      const fits = (sleeps.get(o.roomTypeId) ?? Number.POSITIVE_INFINITY) >= guests;
      if (!fits) leftOut.add(o.roomTypeName);
      return fits;
    });
  }

  const sorted = [...kept].sort(
    (a, b) =>
      Number(b.bookable) - Number(a.bookable) ||
      (leadingTotal(a)?.amountMinor ?? Infinity) - (leadingTotal(b)?.amountMinor ?? Infinity) ||
      a.roomTypeName.localeCompare(b.roomTypeName),
  );

  return {
    code: property.code,
    name: property.name,
    options: sorted.map(toOption),
    ...(leftOut.size > 0 ? { left_out_room_types: [...leftOut] } : {}),
  };
}

function basisOf(o: AvailabilityOption): PriceBasis | null {
  return PRICE_BASES.find((b) => o[TOTAL_KEYS[b]] !== undefined) ?? null;
}

function leadingTotal(o: AvailabilityOption): Money | undefined {
  const basis = basisOf(o);
  return basis === null ? undefined : o[TOTAL_KEYS[basis]];
}

function toOption(o: AvailabilityOption): OptionOut {
  const basis = basisOf(o);
  const total = leadingTotal(o);
  const nightly = basis === null ? [] : o.nights.flatMap((n) => (n[basis] ? [n[basis]] : []));
  const amounts = nightly.map((m) => m.amountMinor);
  const cheapest = nightly.find((m) => m.amountMinor === Math.min(...amounts));
  const dearest = nightly.find((m) => m.amountMinor === Math.max(...amounts));

  const others: Record<string, string> = {};
  for (const key of ['price', 'net', 'sell', 'margin'] as const) {
    const money = o[TOTAL_KEYS[key]];
    if (key !== basis && money) others[key] = formatMoney(money);
  }

  return {
    room_type: o.roomTypeName,
    rate_plan: o.ratePlanCode,
    bookable: o.bookable,
    not_bookable_because: o.reasons.map((r) => REASONS[r] ?? r),
    rooms_left: o.roomsLeft,
    price_basis: basis,
    per_night:
      cheapest && dearest
        ? cheapest.amountMinor === dearest.amountMinor
          ? formatMoney(cheapest)
          : `${formatMoney(cheapest)} to ${formatMoney(dearest)}`
        : null,
    total: total ? formatMoney(total) : null,
    ...(Object.keys(others).length > 0 ? { other_totals: others } : {}),
    cancellation: CANCELLATION[o.cancellationPolicy]?.text ?? o.cancellationPolicy,
  };
}

function toText(out: z.output<typeof Output>): string {
  const { stay } = out;
  const bases = new Set(out.hotels.flatMap((h) => h.options.map((o) => o.price_basis)));
  const priceNote = bases.has(null)
    ? 'Prices are hidden for this role.'
    : `Prices are ${[...bases].join('/')} prices.`;
  const lines = [
    `Availability ${stay.check_in} to ${stay.check_out} (${plural(stay.nights, 'night')}, ` +
      `${plural(stay.rooms, 'room')}) as seen by ${out.acting_as}. ${priceNote}`,
  ];
  if (out.note) lines.push(out.note);
  for (const hotel of out.hotels) {
    lines.push('', `${hotel.name} (${hotel.code})`);
    if (hotel.left_out_room_types) {
      lines.push(`Left out (too small): ${hotel.left_out_room_types.join(', ')}.`);
    }
    if (hotel.options.length === 0) {
      lines.push('No room types match.');
      continue;
    }
    lines.push(
      markdownTable(
        ['Room type', 'Rate plan', 'Rooms left', 'Per night', 'Total', 'Cancellation', 'Bookable'],
        hotel.options.map((o) => [
          o.room_type,
          o.rate_plan,
          o.rooms_left,
          o.per_night ?? '-',
          o.total ?? '-',
          shortCancellation(o.cancellation),
          o.bookable ? 'yes' : `no: ${o.not_bookable_because.join('; ')}`,
        ]),
      ),
    );
  }
  return lines.join('\n');
}

function shortCancellation(text: string): string {
  return Object.values(CANCELLATION).find((c) => c.text === text)?.label ?? text;
}
