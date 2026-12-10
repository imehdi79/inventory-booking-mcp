import { existsSync, readFileSync } from 'node:fs';
import type { FetchLike } from '../../src/engines/client.js';

/**
 * Both engines, faked from responses recorded on the live demo (test/fixtures/live-2026-12-10).
 * It checks the bearer token like the real engines do, so tests cover login, token reuse and
 * the re-login after a 401. Unknown requests throw instead of guessing: record a fixture instead.
 */

export const INVENTORY_URL = 'https://inventory.engine.test';
export const BOOKING_URL = 'https://booking.engine.test';

const FIXTURES = new URL('../fixtures/live-2026-12-10/', import.meta.url);

function fixture(path: string): unknown {
  return JSON.parse(readFileSync(new URL(path, FIXTURES), 'utf8')) as unknown;
}

function fixtureExists(path: string): boolean {
  return existsSync(new URL(path, FIXTURES));
}

type Engine = 'inventory' | 'booking';

/** Demo users the fixtures cover, by engine: email -> fixture key. */
const USERS: Record<Engine, Record<string, string>> = {
  inventory: { 'carl@kestrel.example': 'carl', 'ava@kestrel.example': 'ava' },
  booking: { 'alex@bluefin.example': 'alex', 'maya@bluefin.example': 'maya' },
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
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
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

  const fetch: FetchLike = (url, init) => {
    if (unreachable) return Promise.reject(new TypeError('fetch failed'));
    const engine: Engine = url.origin === INVENTORY_URL ? 'inventory' : 'booking';
    if (url.origin !== INVENTORY_URL && url.origin !== BOOKING_URL) {
      throw new Error(`Fake engines got a request for ${url.href}`);
    }
    const method = init.method ?? 'GET';
    const query = Object.fromEntries(url.searchParams);
    requests.push({ engine, method, path: url.pathname, query });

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
    const header = new Headers(init.headers).get('authorization') ?? '';
    const session = tokens.get(header.replace(/^Bearer /, ''));
    if (!session || session.engine !== engine)
      return Promise.resolve(unauthenticated(url.pathname));

    if (engine === 'inventory')
      return Promise.resolve(inventory(url.pathname, query, session.user));
    return Promise.resolve(booking(url.pathname, query, session.user));
  };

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
