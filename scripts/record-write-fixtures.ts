/**
 * Records the booking engine's write endpoints (hold, confirm, cancel) from a LOCAL engine into
 * test/fixtures/local-<date>/booking/, for the hold_room and confirm_booking tests.
 *
 *   BOOKING_API_URL=http://localhost:4102 pnpm exec tsx scripts/record-write-fixtures.ts
 *
 * It creates real holds and charges, so it refuses to run against the shared live demo. It waits for
 * one hold to expire (the engine's hold TTL, 10 minutes by default) to record HOLD_EXPIRED, so a
 * run takes about 11 minutes. Each exchange is saved as one file: who called, the request (never
 * the token or the Idempotency-Key) and the engine's response, unchanged.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

const baseUrl = (process.env.BOOKING_API_URL ?? 'http://localhost:4102').replace(/\/+$/, '');
const host = new URL(baseUrl).hostname;
if (host === 'mehdify.com' || host.endsWith('.mehdify.com')) {
  console.error(`Refusing to record write fixtures against the shared live demo (${host}).`);
  process.exit(1);
}

const day = new Date().toISOString().slice(0, 10);
const out = new URL(`../test/fixtures/local-${day}/booking/`, import.meta.url);
mkdirSync(out, { recursive: true });

const LQ = '885d0281-1d2c-53b7-9d93-6ff091bb5e8f';
const ROOM = {
  SUP: '92cc8f8a-6885-59ca-beab-928235f34043',
  STD: '276a7169-3246-5d56-b109-b53dbc5284c5',
  FAM: '0c3c24e4-09d4-5943-b02d-d647edef4134',
};
const BAR = 'fee9d625-79f2-5ea9-86aa-0fa70b7846f2';
const STAY = { checkIn: '2027-01-12', checkOut: '2027-01-14' };

interface Session {
  name: string;
  token: string;
}
interface Response_ {
  status: number;
  replayed: boolean;
  body: unknown;
}

async function login(email: string): Promise<Session> {
  const users = (await (await fetch(`${baseUrl}/auth/demo-users`)).json()) as {
    id: string;
    email: string;
  }[];
  const user = users.find((u) => u.email === email);
  if (!user) throw new Error(`No demo user ${email}`);
  const res = await fetch(`${baseUrl}/auth/demo-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: user.id }),
  });
  const login = (await res.json()) as { token: string; user: unknown };
  const name = email.split('@')[0] ?? email;
  save(`me-${name}`, login.user);
  return { name, token: login.token };
}

function save(file: string, data: unknown): void {
  writeFileSync(new URL(`${file}.json`, out), `${JSON.stringify(data, null, 2)}\n`);
  console.log(`saved ${file}.json`);
}

async function call(
  file: string,
  who: Session,
  method: 'GET' | 'POST',
  path: string,
  opts: { body?: unknown; key?: string; query?: Record<string, string> } = {},
): Promise<Response_> {
  const url = new URL(`${baseUrl}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${who.token}`,
  };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.key) headers['idempotency-key'] = opts.key;
  const res = await fetch(url, {
    method,
    headers,
    body: opts.body === undefined ? null : JSON.stringify(opts.body),
  });
  const text = await res.text();
  const response = {
    status: res.status,
    replayed: res.headers.get('idempotent-replayed') === 'true',
    body: text === '' ? null : (JSON.parse(text) as unknown),
  };
  save(file, {
    user: who.name,
    request: {
      method,
      path,
      ...(opts.query ? { query: opts.query } : {}),
      // The payment token is a secret in production: recorded as the provider's demo token name only.
      ...(opts.body === undefined ? {} : { body: opts.body }),
    },
    response,
  });
  return response;
}

const key = () => `rec-${randomUUID()}`;
const hold = (guestName: string, extra: Record<string, unknown> = {}) => ({
  propertyId: LQ,
  roomTypeId: ROOM.SUP,
  ratePlanId: BAR,
  ...STAY,
  rooms: 1,
  guestName,
  ...extra,
});
const idOf = (r: Response_) => (r.body as { id: string }).id;
const holdExpiry = (r: Response_) =>
  Date.parse((r.body as { holdExpiresAt: string }).holdExpiresAt);

const alex = await login('alex@bluefin.example');
const maya = await login('maya@bluefin.example');
const fiona = await login('fiona@larkspur.example');

// Hold first the one that must expire, so the wait overlaps the rest of the recording.
const expiredBody = hold('Tomas Berg');
const expiredKey = key();
const expired = await call('hold-berg', alex, 'POST', '/bookings', {
  body: expiredBody,
  key: expiredKey,
});

// Happy path: hold, read it back, confirm, confirm again with the same key (replayed).
const rossi = await call('hold-rossi', alex, 'POST', '/bookings', {
  body: hold('Giulia Rossi'),
  key: key(),
});
await call('detail-rossi-held', alex, 'GET', `/bookings/${idOf(rossi)}`);
const rossiConfirmKey = key();
await call('confirm-rossi', alex, 'POST', `/bookings/${idOf(rossi)}/confirm`, {
  body: { paymentToken: 'tok_ok' },
  key: rossiConfirmKey,
});
await call('confirm-rossi-replayed', alex, 'POST', `/bookings/${idOf(rossi)}/confirm`, {
  body: { paymentToken: 'tok_ok' },
  key: rossiConfirmKey,
});
await call('detail-rossi-confirmed', alex, 'GET', `/bookings/${idOf(rossi)}`);

// Second user: an agency manager sees net, sell and margin on the same kind of hold.
await call('hold-ferri-maya', maya, 'POST', '/bookings', {
  body: hold('Paolo Ferri'),
  key: key(),
});

// Declined card: 402, and the same key replays the decline.
const costa = await call('hold-costa', alex, 'POST', '/bookings', {
  body: hold('Ana Costa'),
  key: key(),
});
const costaKey = key();
await call('confirm-costa-declined', alex, 'POST', `/bookings/${idOf(costa)}/confirm`, {
  body: { paymentToken: 'tok_declined' },
  key: costaKey,
});
await call('confirm-costa-declined-replayed', alex, 'POST', `/bookings/${idOf(costa)}/confirm`, {
  body: { paymentToken: 'tok_declined' },
  key: costaKey,
});

// Payment timeout: 504, then the same key again confirms (the provider charged once).
const weber = await call('hold-weber', alex, 'POST', '/bookings', {
  body: hold('Jonas Weber'),
  key: key(),
});
const weberKey = key();
await call('confirm-weber-timeout', alex, 'POST', `/bookings/${idOf(weber)}/confirm`, {
  body: { paymentToken: 'tok_timeout' },
  key: weberKey,
});
await call('confirm-weber-retry', alex, 'POST', `/bookings/${idOf(weber)}/confirm`, {
  body: { paymentToken: 'tok_timeout' },
  key: weberKey,
});

// Cancelled by the manager, then confirmed by the agent: INVALID_TRANSITION.
const novak = await call('hold-novak', alex, 'POST', '/bookings', {
  body: hold('Lena Novak'),
  key: key(),
});
await call('cancel-novak-maya', maya, 'POST', `/bookings/${idOf(novak)}/cancel`, {
  body: {},
  key: key(),
});
await call('confirm-novak-cancelled', alex, 'POST', `/bookings/${idOf(novak)}/confirm`, {
  body: { paymentToken: 'tok_ok' },
  key: key(),
});

// Refusals at hold time.
await call('hold-no-availability', alex, 'POST', '/bookings', {
  body: hold('Group Okafor', { roomTypeId: ROOM.FAM, rooms: 5 }),
  key: key(),
});
await call('hold-min-los', alex, 'POST', '/bookings', {
  body: hold('Sara Lind', {
    roomTypeId: ROOM.STD,
    checkIn: '2026-12-18',
    checkOut: '2026-12-19',
  }),
  key: key(),
});
await call('hold-forbidden-fiona', fiona, 'POST', '/bookings', {
  body: hold('Marta Silva'),
  key: key(),
});

// Two identical requests at once: the second may find the first still running.
const raceKey = key();
const raceBody = hold('Race Probe');
const raced = await Promise.all(
  ['a', 'b'].map((n) =>
    call(`hold-race-${n}`, alex, 'POST', '/bookings', { body: raceBody, key: raceKey }),
  ),
);
console.log(`race: ${raced.map((r) => r.status).join(', ')}`);

// Expiry: wait until the first hold has run out, then confirm it and hold the same stay again.
const waitMs = holdExpiry(expired) - Date.now() + 5_000;
if (waitMs > 0) {
  console.log(`waiting ${Math.ceil(waitMs / 1000)} s for the hold to expire`);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}
await call('confirm-berg-expired', alex, 'POST', `/bookings/${idOf(expired)}/confirm`, {
  body: { paymentToken: 'tok_ok' },
  key: key(),
});
await call('detail-berg-expired', alex, 'GET', `/bookings/${idOf(expired)}`);
await call('hold-berg-replayed', alex, 'POST', '/bookings', {
  body: expiredBody,
  key: expiredKey,
});
await call('hold-berg-again', alex, 'POST', '/bookings', { body: expiredBody, key: key() });

await call('list-alex', alex, 'GET', '/bookings', { query: { limit: '200' } });
console.log(`done: ${out.pathname}`);
