import { z } from 'zod';
import type { EngineClient, PostResult } from './client.js';
import { EngineConfigError } from './errors.js';
import { fingerprint, idempotencyKey } from './idempotency.js';
import {
  AvailabilityResult,
  Booking,
  BookingDetail,
  BookingPage,
  Property,
  PropertyDetail,
  type AvailabilityOption,
  type BookingSummary,
  type HoldRequest,
  type Me,
} from './schemas.js';

/** Bookings are listed newest first; a ref older than this many is not looked for. */
const PAGE_SIZE = 200;
const MAX_PAGES = 5;

export interface BookingApiOptions {
  /** The payment token confirm() charges. Configuration only: no tool ever sees or passes it. */
  paymentToken?: string | undefined;
}

/** The booking engine endpoints this server uses. */
export class BookingApi {
  private readonly paymentToken: string | undefined;

  constructor(
    private readonly client: EngineClient,
    opts: BookingApiOptions = {},
  ) {
    this.paymentToken = opts.paymentToken;
  }

  whoAmI(): Promise<Me> {
    return this.client.whoAmI();
  }

  /** Properties the user can see: a hotel group sees its own, an agency the ones it is contracted with. */
  properties(): Promise<Property[]> {
    return this.client.get('/properties', z.array(Property));
  }

  property(id: string): Promise<PropertyDetail> {
    return this.client.get(`/properties/${encodeURIComponent(id)}`, PropertyDetail);
  }

  /** GET /availability. Money fields are already filtered by the engine for the user's role. */
  async availability(query: {
    propertyId: string;
    checkIn: string;
    checkOut: string;
    rooms: number;
  }): Promise<AvailabilityOption[]> {
    const result = await this.client.get('/availability', AvailabilityResult, query);
    return result.options;
  }

  /**
   * POST /bookings: holds every night of the stay or none. The Idempotency-Key is derived from the
   * request, so the same hold asked for twice is held once. `after` is the id of an earlier hold
   * from the same request that has since expired or been cancelled: it gives a new key, so the
   * same stay can be held again instead of replaying the dead hold.
   */
  hold(req: HoldRequest, opts: { after?: string } = {}): Promise<PostResult<Booking>> {
    const key = idempotencyKey('hold', [req, opts.after ?? null]);
    return this.client.post('/bookings', req, Booking, { idempotencyKey: key });
  }

  /**
   * POST /bookings/:id/confirm with the configured payment token. One key per booking and token,
   * so a retry after PAYMENT_TIMEOUT charges once; the token is in the key only as a fingerprint.
   */
  async confirm(bookingId: string): Promise<PostResult<Booking>> {
    const token = this.paymentToken;
    if (token === undefined) {
      throw new EngineConfigError(
        'No payment token is configured (BOOKING_PAYMENT_TOKEN), so bookings cannot be confirmed.',
      );
    }
    const key = idempotencyKey('confirm', [bookingId, fingerprint(token)]);
    try {
      return await this.client.post(
        `/bookings/${encodeURIComponent(bookingId)}/confirm`,
        { paymentToken: token },
        Booking,
        { idempotencyKey: key },
      );
    } catch (err) {
      throw redact(err, token);
    }
  }

  /** GET /bookings/:id, for the booking's current state. */
  async booking(id: string): Promise<Booking> {
    return (await this.client.get(`/bookings/${encodeURIComponent(id)}`, BookingDetail)).booking;
  }

  /** The booking with this ref among those the user can see, newest first; undefined if none. */
  async findByRef(ref: string): Promise<BookingSummary | undefined> {
    const wanted = ref.trim().toUpperCase();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.client.get('/bookings', BookingPage, {
        limit: PAGE_SIZE,
        cursor,
      });
      const found = result.items.find((b) => b.ref.toUpperCase() === wanted);
      if (found || result.nextCursor === null) return found;
      cursor = result.nextCursor;
    }
    return undefined;
  }
}

/** The token must never reach the model, even if an engine echoes it back in an error. */
function redact(err: unknown, secret: string): unknown {
  if (err instanceof Error && err.message.includes(secret)) {
    err.message = err.message.split(secret).join('[payment token]');
  }
  return err;
}
