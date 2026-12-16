import { existsSync, readFileSync } from 'node:fs';
import type { FetchLike } from '../../src/engines/client.js';

/**
 * Both engines, faked from responses recorded on the live demo (test/fixtures/live-2026-12-10) and,
 * for the booking write endpoints, on a local engine (test/fixtures/local-2026-12-16).
 * It checks the bearer token like the real engines do, so tests cover login, token reuse and
 * the re-login after a 401, and it keeps the engines' Idempotency-Key semantics, so tests cover
 * retries. Unknown requests throw instead of guessing: record a fixture instead.
 */

export const INVENTORY_URL = 'https://inventory.engine.test';
export const BOOKING_URL = 'https://booking.engine.test';

const FIXTURES = new URL('../fixtures/live-2026-12-10/', import.meta.url);
const LOCAL = new URL('../fixtures/local-2026-12-16/', import.meta.url);

function fixture(path: string): unknown {
  const base = existsSync(new URL(path, FIXTURES)) ? FIXTURES : LOCAL;
  return JSON.parse(readFileSync(new URL(path, base), 'utf8')) as unknown;
}

/** One request and the engine's answer, recorded by scripts/record-write-fixtures.ts. */
interface Exchange {
  file: string;
  user: string;
  request: { method: string; path: string; body?: unknown };
  response: { status: number; replayed: boolean; body: unknown };
}

/**
 * The recorded exchanges in the order they were recorded: when the same request was made more than
 * once (a confirm that timed out, then its retry), the fake answers in that order.
 */
const EXCHANGES = [
  'hold-berg',
  'hold-rossi',
  'detail-rossi-held',
  'confirm-rossi',
  'confirm-rossi-replayed',
  'detail-rossi-confirmed',
  'hold-ferri-maya',
  'hold-costa',
  'confirm-costa-declined',
  'confirm-costa-declined-replayed',
  'hold-weber',
  'confirm-weber-timeout',
  'confirm-weber-retry',
  'hold-novak',
  'cancel-novak-maya',
  'confirm-novak-cancelled',
  'hold-no-availability',
  'hold-min-los',
  'hold-forbidden-fiona',
  'hold-race-a',
  'hold-race-b',
  'confirm-berg-expired',
  'detail-berg-expired',
  'hold-berg-replayed',
  'hold-berg-again',
  'list-alex',
].map((file): Exchange => ({
  file,
  ...(fixture(`booking/${file}.json`) as Omit<Exchange, 'file'>),
}));

/** JSON with sorted keys, so two bodies compare equal whatever their key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

function fixtureExists(path: string): boolean {
  return existsSync(new URL(path, FIXTURES));
}

type Engine = 'inventory' | 'booking';

/** Demo users the fixtures cover, by engine: email -> fixture key. */
const USERS: Record<Engine, Record<string, string>> = {
  inventory: { 'carl@kestrel.example': 'carl', 'ava@kestrel.example': 'ava' },
  booking: {
    'alex@bluefin.example': 'alex',
    'maya@bluefin.example': 'maya',
    'fiona@larkspur.example': 'fiona',
  },
};

interface DemoUser {
  id: string;
  email: string;
}

interface Property {
  id: string;
  code: string;
}

export interface Request {
  engine: Engine;
  method: string;
  path: string;
  query: Record<string, string>;
  /** Parsed JSON body of a POST. */
  body?: unknown;
  idempotencyKey?: string;
}

const json = (status: number, body: unknown, replayed = false) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...(replayed ? { 'idempotent-replayed': 'true' } : {}),
    },
  });

const unauthenticated = (path: string) =>
  json(401, {
    type: 'https://github.com/imehdi79/resume_projects/blob/main/docs/errors.md#unauthenticated',
    title: 'Authentication required',
    status: 401,
    code: 'UNAUTHENTICATED',
    instance: path,
  });

export function fakeEngines() {
  const requests: Request[] = [];
  const logins: Record<Engine, number> = { inventory: 0, booking: 0 };
  const tokens = new Map<string, { engine: Engine; user: string }>();
  let unreachable = false;
  /** Like the engines: a key's first answer is replayed, except 5xx and VALIDATION_FAILED. */
  const stored = new Map<string, { signature: string; status: number; body: unknown }>();
  /** How often each recorded request has been answered, to step through repeats in order. */
  const served = new Map<string, number>();

  const fetch: FetchLike = (url, init) => {
    if (unreachable) return Promise.reject(new TypeError('fetch failed'));
    const engine: Engine = url.origin === INVENTORY_URL ? 'inventory' : 'booking';
    if (url.origin !== INVENTORY_URL && url.origin !== BOOKING_URL) {
      throw new Error(`Fake engines got a request for ${url.href}`);
    }
    const method = init.method ?? 'GET';
    const query = Object.fromEntries(url.searchParams);
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const idempotencyKey = headers.get('idempotency-key') ?? undefined;
    requests.push({
      engine,
      method,
      path: url.pathname,
      query,
      ...(body === undefined ? {} : { body }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });

    // ---- public auth endpoints ----
    if (method === 'GET' && url.pathname === '/auth/demo-users') {
      return Promise.resolve(json(200, fixture(`${engine}/demo-users.json`)));
    }
    if (method === 'POST' && url.pathname === '/auth/demo-login') {
      const body = typeof init.body === 'string' ? init.body : '{}';
      const { userId } = JSON.parse(body) as { userId: string };
      const users = fixture(`${engine}/demo-users.json`) as DemoUser[];
      const email = users.find((u) => u.id === userId)?.email ?? '';
      const user = USERS[engine][email];
      if (!user) throw new Error(`No fixture for demo user ${email || userId} on ${engine}`);
      logins[engine] += 1;
      const token = `${engine}-${user}-${logins[engine]}`;
      tokens.set(token, { engine, user });
      return Promise.resolve(
        json(200, {
          token,
          expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
          user: fixture(`${engine}/me-${user}.json`),
        }),
      );
    }

    // ---- everything else needs a valid token ----
    const header = headers.get('authorization') ?? '';
    const session = tokens.get(header.replace(/^Bearer /, ''));
    if (!session || session.engine !== engine)
      return Promise.resolve(unauthenticated(url.pathname));

    if (engine === 'inventory')
      return Promise.resolve(inventory(url.pathname, query, session.user));
    if (method === 'POST') return Promise.resolve(write(url.pathname, body, session.user));
    const recorded = exchange('GET', url.pathname, undefined, session.user);
    if (recorded) return Promise.resolve(json(recorded.status, recorded.body));
    return Promise.resolve(booking(url.pathname, query, session.user));

    function write(path: string, payload: unknown, user: string): Response {
      if (idempotencyKey === undefined) throw new Error(`POST ${path} without an Idempotency-Key`);
      const signature = `${user} ${path} ${canonical(payload)}`;
      const scope = `${user} ${idempotencyKey}`;
      const previous = stored.get(scope);
      if (previous) {
        // The engine answers 422 IDEMPOTENCY_KEY_REUSED here; a test that gets this has a bug.
        if (previous.signature !== signature) {
          throw new Error(`Idempotency-Key reused for a different request: ${signature}`);
        }
        return json(previous.status, previous.body, true);
      }
      const recorded = exchange('POST', path, payload, user);
      if (!recorded) throw new Error(`No recorded exchange for POST ${signature}`);
      const code = (recorded.body as { code?: string } | null)?.code;
      if (recorded.status < 500 && code !== 'VALIDATION_FAILED') {
        stored.set(scope, { signature, status: recorded.status, body: recorded.body });
      }
      return json(recorded.status, recorded.body);
    }
  };

  /** The next recorded answer to this request (engine replays are not answers: the fake replays). */
  function exchange(
    method: string,
    path: string,
    payload: unknown,
    user: string,
  ): Exchange['response'] | undefined {
    const matches = EXCHANGES.filter(
      (e) =>
        !e.response.replayed &&
        e.user === user &&
        e.request.method === method &&
        e.request.path === path &&
        (method === 'GET' || canonical(e.request.body) === canonical(payload)),
    );
    if (matches.length === 0) return undefined;
    const signature = `${user} ${method} ${path} ${canonical(payload)}`;
    const n = served.get(signature) ?? 0;
    served.set(signature, n + 1);
    return matches[Math.min(n, matches.length - 1)]?.response;
  }

  return {
    fetch,
    requests,
    logins,
    /** Simulates the nightly demo reset: every issued token stops working. */
    revokeAllTokens: () => tokens.clear(),
    /** Simulates a network failure for every following request. */
    setUnreachable: (value: boolean) => {
      unreachable = value;
    },
  };
}

function inventory(path: string, query: Record<string, string>, user: string): Response {
  if (path === '/warehouses') return json(200, fixture('inventory/warehouses.json'));
  if (path === '/stock') {
    let rows = fixture(`inventory/stock-${user}.json`) as { warehouseId: string; low: boolean }[];
    if (query.warehouseId !== undefined) {
      if (!/^[0-9a-f-]{36}$/.test(query.warehouseId)) {
        return json(400, fixture('inventory/problem-invalid-warehouse.json'));
      }
      rows = rows.filter((r) => r.warehouseId === query.warehouseId);
    }
    // Same as the engine: `lowOnly` filters after computing `low`.
    if (query.lowOnly === 'true') rows = rows.filter((r) => r.low);
    return json(200, rows);
  }
  throw new Error(`No inventory fixture for ${path}`);
}

function booking(path: string, query: Record<string, string>, user: string): Response {
  const properties = fixture('booking/properties.json') as Property[];
  if (path === '/properties') return json(200, properties);
  const detail = /^\/properties\/([^/]+)$/.exec(path);
  if (detail) {
    const property = properties.find((p) => p.id === detail[1]);
    if (!property) throw new Error(`No property fixture for ${detail[1]}`);
    return json(200, fixture(`booking/property-${property.code}.json`));
  }
  if (path === '/availability') {
    const { propertyId, checkIn, checkOut } = query;
    if (!checkIn || !checkOut || checkOut <= checkIn) {
      return json(400, fixture('booking/problem-check-out-before-check-in.json'));
    }
    const property = properties.find((p) => p.id === propertyId);
    const file = `booking/availability-${user}-${property?.code}-${checkIn}-${checkOut}.json`;
    if (!fixtureExists(file)) throw new Error(`No fixture ${file}; record one from the live demo`);
    return json(200, fixture(file));
  }
  throw new Error(`No booking fixture for ${path}`);
}
