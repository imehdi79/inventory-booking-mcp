import { z } from 'zod';

/** How the server logs in to one engine. Chosen by the operator in the environment, never by a tool call. */
export type EngineAuth =
  { kind: 'demo'; email: string } | { kind: 'password'; email: string; password: string };

export interface EngineConfig {
  baseUrl: string;
  auth: EngineAuth;
}

/**
 * Whether the booking write tools (hold_room, confirm_booking) exist at all. Off by default: an
 * operator turns them on, and the payment token confirm_booking charges is configuration too,
 * never a tool input.
 */
export type BookingWrites = { enabled: false } | { enabled: true; paymentToken: string };

export interface Config {
  inventory: EngineConfig;
  booking: EngineConfig;
  bookingWrites: BookingWrites;
  timeoutMs: number;
}

/** Treats `""` as unset, so `"INVENTORY_PASSWORD": ""` in a client config means "no password". */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const Env = z.object({
  INVENTORY_API_URL: optional(z.url()).default('https://inventory-api.mehdify.com'),
  BOOKING_API_URL: optional(z.url()).default('https://booking-api.mehdify.com'),
  INVENTORY_USER: optional(z.email()).default('carl@kestrel.example'),
  BOOKING_USER: optional(z.email()).default('alex@bluefin.example'),
  INVENTORY_PASSWORD: optional(z.string().min(1)),
  BOOKING_PASSWORD: optional(z.string().min(1)),
  REQUEST_TIMEOUT_MS: optional(z.coerce.number().int().min(1_000).max(60_000)).default(10_000),
  BOOKING_WRITES: optional(z.enum(['enabled', 'disabled'])).default('disabled'),
  BOOKING_PAYMENT_TOKEN: optional(z.string().min(1).max(200)),
});

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  if (e.BOOKING_WRITES === 'enabled' && e.BOOKING_PAYMENT_TOKEN === undefined) {
    throw new Error(
      'Invalid configuration:\nBOOKING_WRITES=enabled needs BOOKING_PAYMENT_TOKEN, the payment ' +
        'token confirm_booking charges (tok_ok on the demo engine).',
    );
  }
  return {
    timeoutMs: e.REQUEST_TIMEOUT_MS,
    inventory: {
      baseUrl: withoutTrailingSlash(e.INVENTORY_API_URL),
      auth: toAuth(e.INVENTORY_USER, e.INVENTORY_PASSWORD),
    },
    booking: {
      baseUrl: withoutTrailingSlash(e.BOOKING_API_URL),
      auth: toAuth(e.BOOKING_USER, e.BOOKING_PASSWORD),
    },
    bookingWrites:
      e.BOOKING_WRITES === 'enabled' && e.BOOKING_PAYMENT_TOKEN !== undefined
        ? { enabled: true, paymentToken: e.BOOKING_PAYMENT_TOKEN }
        : { enabled: false },
  };
}

function toAuth(email: string, password: string | undefined): EngineAuth {
  return password === undefined ? { kind: 'demo', email } : { kind: 'password', email, password };
}

function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
