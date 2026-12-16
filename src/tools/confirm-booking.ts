import { z } from 'zod';
import { describeUser } from '../engines/client.js';
import { BookingStatus } from '../engines/schemas.js';
import { formatMoney, markdownTable, plural } from '../format.js';
import { nightsBetween } from './booking-inputs.js';
import { defineTool, ToolInputError } from './define.js';

const Input = z.object({
  booking_ref: z
    .string()
    .trim()
    .regex(
      /^[Bb][Kk]-[A-Za-z0-9]{4,12}$/,
      'Use the booking reference hold_room returned, e.g. BK-7F3K2Q',
    )
    .describe('Booking reference returned by hold_room, e.g. "BK-7F3K2Q".'),
});

const Output = z.object({
  acting_as: z.string().describe('The engine user whose permissions and prices applied'),
  bookingRef: z.string(),
  bookingId: z.string(),
  status: BookingStatus,
  total: z.string().nullable().describe('What was charged (sell total); null if hidden'),
  currency: z.string(),
  confirmedAt: z.string().nullable(),
  hotel: z.string(),
  checkIn: z.string(),
  checkOut: z.string(),
  nights: z.number().int(),
  rooms: z.number().int(),
  guestName: z.string(),
  alreadyConfirmed: z
    .boolean()
    .describe('True when an earlier identical call had already confirmed it; charged once'),
});
type Out = z.output<typeof Output>;

export const confirmBooking = defineTool({
  name: 'confirm_booking',
  title: 'Confirm a held booking',
  description:
    'Confirm a room hold made with hold_room and charge its total to the payment method the ' +
    'server is configured with. Only call it after the person has explicitly agreed to that hold ' +
    'and its price. Takes just the booking reference. Repeating the call is safe: a booking is ' +
    'charged at most once.',
  inputSchema: Input,
  outputSchema: Output,
  // Writes: it confirms and charges. Not destructive: it completes a hold, removes nothing.
  // Idempotent: the Idempotency-Key is derived from the booking, so a retry charges once.
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },

  async run(input, { booking }) {
    const ref = input.booking_ref.toUpperCase();
    const me = await booking.whoAmI();
    const actingAs = describeUser(me);
    const summary = await booking.findByRef(ref);
    if (!summary) {
      throw new ToolInputError(
        `No booking ${ref} among the bookings ${actingAs} can see. Use the booking reference ` +
          `hold_room returned; a hold made as another user can't be confirmed here.`,
      );
    }
    const { data: confirmed, replayed } = await booking.confirm(summary.id);

    const structured: Out = {
      acting_as: actingAs,
      bookingRef: confirmed.ref,
      bookingId: confirmed.id,
      status: confirmed.status,
      total: confirmed.sellTotal ? formatMoney(confirmed.sellTotal) : null,
      currency: confirmed.currency,
      confirmedAt: confirmed.confirmedAt,
      hotel: summary.propertyName,
      checkIn: confirmed.checkIn,
      checkOut: confirmed.checkOut,
      nights: nightsBetween(confirmed.checkIn, confirmed.checkOut),
      rooms: confirmed.rooms,
      guestName: confirmed.guestName,
      alreadyConfirmed: replayed,
    };
    return { structured, text: toText(structured) };
  },
});

function toText(b: Out): string {
  const charged = b.total === null ? 'the total (hidden from this user)' : b.total;
  const lead = b.alreadyConfirmed
    ? `Booking ${b.bookingRef} was already confirmed by an earlier identical request; ` +
      `${charged} was charged once and nothing more.`
    : `Confirmed booking ${b.bookingRef} for ${b.guestName} at ${b.hotel}: ${charged} charged.`;
  return [
    lead,
    markdownTable(
      ['Booking ref', 'Status', 'Hotel', 'Stay', 'Rooms', 'Guest', 'Charged'],
      [
        [
          b.bookingRef,
          b.status,
          b.hotel,
          `${b.checkIn} to ${b.checkOut} (${plural(b.nights, 'night')})`,
          b.rooms,
          b.guestName,
          b.total ?? '-',
        ],
      ],
    ),
  ].join('\n\n');
}
