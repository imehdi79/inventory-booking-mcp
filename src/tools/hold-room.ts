import { z } from 'zod';
import type { BookingApi } from '../engines/booking.js';
import { describeUser } from '../engines/client.js';
import { BookingStatus, type Booking, type HoldRequest } from '../engines/schemas.js';
import { formatMoney, markdownTable, plural } from '../format.js';
import {
  CANCELLATION,
  IsoDate,
  MAX_NIGHTS,
  matchByCodeOrName,
  nightsBetween,
  pickHotels,
  refineStay,
} from './booking-inputs.js';
import { defineTool, ToolInputError } from './define.js';

/** How many times a dead hold (expired, cancelled) is replaced by a fresh one for the same request. */
const MAX_REHOLDS = 3;

const Input = refineStay(
  z.object({
    property: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('Hotel name or code, such as "Larkspur Quay" or "LQ".'),
    room_type: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('Room type name or code, such as "Superior Double" or "SUP".'),
    rate_plan: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('Rate plan code or name from the search, such as "BAR" or "NONREF".'),
    check_in: IsoDate.describe('Arrival date, YYYY-MM-DD.'),
    check_out: IsoDate.describe(`Departure date, YYYY-MM-DD, at most ${MAX_NIGHTS} nights later.`),
    rooms: z.number().int().min(1).max(20).default(1).describe('Rooms to hold, e.g. 1.'),
    guest_name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Lead guest name for the booking, e.g. "Giulia Rossi".'),
  }),
);

const Output = z.object({
  acting_as: z.string().describe('The engine user whose permissions and prices applied'),
  bookingRef: z.string().describe('Pass this to confirm_booking'),
  bookingId: z.string(),
  status: BookingStatus,
  holdExpiresAt: z.string().describe('ISO time; unconfirmed, the hold is released then'),
  total: z
    .string()
    .nullable()
    .describe('What confirm_booking will charge (sell total); null if hidden from this user'),
  currency: z.string(),
  otherTotals: z.record(z.string(), z.string()).optional(),
  hotel: z.string(),
  roomType: z.string(),
  ratePlan: z.string(),
  checkIn: z.string(),
  checkOut: z.string(),
  nights: z.number().int(),
  rooms: z.number().int(),
  guestName: z.string(),
  cancellation: z.string(),
  alreadyExisted: z
    .boolean()
    .describe('True when this same request had already been made; nothing new was held'),
});
type Out = z.output<typeof Output>;

export const holdRoom = defineTool({
  name: 'hold_room',
  title: 'Hold a hotel room',
  description:
    'Hold rooms for a guest for a stay, without charging anything. Returns a booking reference, ' +
    'the total that confirming will charge and when the hold expires (minutes, not hours). Use ' +
    'once the person has chosen a room from search_availability, then ask them before calling ' +
    'confirm_booking. Repeating the same call returns the same hold.',
  inputSchema: Input,
  outputSchema: Output,
  // Writes: it creates a hold. Not destructive (nothing is charged or removed, and the hold lapses
  // by itself). Idempotent: the Idempotency-Key is derived from the request, so a repeat returns
  // the same hold. Open world: it calls the booking engine.
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },

  async run(input, { booking }) {
    const [me, properties] = await Promise.all([booking.whoAmI(), booking.properties()]);
    const actingAs = describeUser(me);
    const hotels = pickHotels(properties, input.property, actingAs);
    if (hotels.length > 1) {
      throw new ToolInputError(
        `"${input.property}" matches several hotels: ${hotels
          .map((p) => `${p.name} (${p.code})`)
          .join(', ')}. Name one.`,
      );
    }
    const hotel = hotels[0];
    if (!hotel) throw new ToolInputError(`No hotel matches "${input.property}".`);
    const detail = await booking.property(hotel.id);
    const roomType = pickOne(detail.roomTypes, input.room_type, 'room type', hotel.name);
    const ratePlan = pickOne(detail.ratePlans, input.rate_plan, 'rate plan', hotel.name);

    const request: HoldRequest = {
      propertyId: hotel.id,
      roomTypeId: roomType.id,
      ratePlanId: ratePlan.id,
      checkIn: input.check_in,
      checkOut: input.check_out,
      rooms: input.rooms,
      // One spelling per name, so "Giulia  Rossi" and "Giulia Rossi" are the same request.
      guestName: input.guest_name.replace(/\s+/g, ' '),
    };
    const { held, alreadyExisted } = await holdOnce(booking, request);

    const otherTotals: Record<string, string> = {};
    for (const [key, money] of [
      ['price', held.priceTotal],
      ['net', held.netTotal],
      ['margin', held.marginTotal],
    ] as const) {
      if (money) otherTotals[key] = formatMoney(money);
    }
    const structured: Out = {
      acting_as: actingAs,
      bookingRef: held.ref,
      bookingId: held.id,
      status: held.status,
      holdExpiresAt: held.holdExpiresAt,
      total: held.sellTotal ? formatMoney(held.sellTotal) : null,
      currency: held.currency,
      ...(Object.keys(otherTotals).length > 0 ? { otherTotals } : {}),
      hotel: `${hotel.name} (${hotel.code})`,
      roomType: roomType.name,
      ratePlan: ratePlan.code,
      checkIn: held.checkIn,
      checkOut: held.checkOut,
      nights: nightsBetween(held.checkIn, held.checkOut),
      rooms: held.rooms,
      guestName: held.guestName,
      cancellation: CANCELLATION[ratePlan.cancellationPolicy]?.text ?? ratePlan.cancellationPolicy,
      alreadyExisted,
    };
    return { structured, text: toText(structured) };
  },
});

/**
 * Holds the stay with a key derived from the request. When the engine replays an earlier answer
 * for that key, the booking's current state decides: a live hold or a confirmed booking is
 * returned as it is; an expired or cancelled one is replaced by a fresh hold under a new key.
 */
async function holdOnce(
  booking: BookingApi,
  request: HoldRequest,
): Promise<{ held: Booking; alreadyExisted: boolean }> {
  let after: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const result = await booking.hold(request, after === undefined ? {} : { after });
    if (!result.replayed) return { held: result.data, alreadyExisted: false };
    const current = await booking.booking(result.data.id);
    if (!isDead(current) || attempt >= MAX_REHOLDS) return { held: current, alreadyExisted: true };
    after = current.id;
  }
}

function isDead(b: Booking): boolean {
  return (
    b.status === 'expired' ||
    b.status === 'cancelled' ||
    (b.status === 'held' && Date.parse(b.holdExpiresAt) <= Date.now())
  );
}

function pickOne<T extends { code: string; name: string }>(
  all: T[],
  query: string,
  kind: string,
  hotelName: string,
): T {
  const matches = matchByCodeOrName(all, query, (x) => x.name);
  const [only] = matches;
  if (only && matches.length === 1) return only;
  const list = (matches.length > 1 ? matches : all).map((x) => `${x.name} (${x.code})`).join(', ');
  throw new ToolInputError(
    matches.length > 1
      ? `"${query}" matches several ${kind}s at ${hotelName}: ${list}. Name one.`
      : `No ${kind} at ${hotelName} matches "${query}". ${capitalize(kind)}s there: ${list}.`,
  );
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "2026-12-16T19:39:58.313Z" -> "2026-12-16 19:39 UTC" */
function utc(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function expiry(b: Out): string {
  const minutes = Math.round((Date.parse(b.holdExpiresAt) - Date.now()) / 60_000);
  if (minutes <= 0) return `expired at ${utc(b.holdExpiresAt)}`;
  return `expires at ${utc(b.holdExpiresAt)} (in about ${plural(minutes, 'minute')})`;
}

function toText(b: Out): string {
  const stay = `${b.checkIn} to ${b.checkOut} (${plural(b.nights, 'night')})`;
  const table = markdownTable(
    ['Booking ref', 'Status', 'Hotel', 'Room type', 'Rate plan', 'Stay', 'Rooms', 'Guest', 'Total'],
    [
      [
        b.bookingRef,
        b.status,
        b.hotel,
        b.roomType,
        b.ratePlan,
        stay,
        b.rooms,
        b.guestName,
        b.total ?? '-',
      ],
    ],
  );
  const charge =
    b.total === null
      ? `The total is hidden from ${b.acting_as}.`
      : `Confirming charges ${b.total} (sell price) to the payment method the server is configured with.`;

  if (b.status === 'confirmed') {
    return [
      `Booking ${b.bookingRef} for ${b.guestName} was already held and confirmed by an earlier ` +
        `identical request. Nothing new was held or charged.`,
      table,
    ].join('\n\n');
  }
  if (b.status !== 'held' || Date.parse(b.holdExpiresAt) <= Date.now()) {
    return [
      `This request already made booking ${b.bookingRef}, which is now ${b.status === 'held' ? 'expired' : b.status}. ` +
        `Nothing was held. Search availability again before holding.`,
      table,
    ].join('\n\n');
  }
  const lead = b.alreadyExisted
    ? `This is the same hold as before (the request was already made): booking ${b.bookingRef}`
    : `Held ${plural(b.rooms, 'room')} for ${b.guestName}: booking ${b.bookingRef}`;
  return [
    `${lead}, ${b.roomType} (${b.ratePlan}) at ${b.hotel}, ${stay}. Nothing has been charged ` +
      `yet. ${charge} The hold ${expiry(b)}; if it is not confirmed by then it is released and ` +
      `nothing is charged. Ask the person before calling confirm_booking with ${b.bookingRef}.`,
    table,
    `Cancellation: ${b.cancellation}`,
  ].join('\n\n');
}
