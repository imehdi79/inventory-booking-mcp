import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EngineClient, type FetchLike } from '../../src/engines/client.js';
import { EngineContractError, EngineError } from '../../src/engines/errors.js';
import { InventoryApi } from '../../src/engines/inventory.js';
import { connect, textOf } from '../support/connect.js';
import { BOOKING_URL, fakeEngines, INVENTORY_URL } from '../support/fake-engines.js';

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

const inventoryApi = (fetch: FetchLike) =>
  new InventoryApi(
    new EngineClient({
      name: 'inventory',
      baseUrl: INVENTORY_URL,
      auth: { kind: 'demo', email: 'carl@kestrel.example' },
      fetch,
    }),
  );

const bookingClient = (fetch: FetchLike) =>
  new EngineClient({
    name: 'booking',
    baseUrl: BOOKING_URL,
    auth: { kind: 'demo', email: 'alex@bluefin.example' },
    fetch,
  });

/** A hold body recorded twice at once on the local engine: once held, once REQUEST_IN_PROGRESS. */
const raceBody = (
  JSON.parse(
    readFileSync(
      new URL('../fixtures/local-2026-12-16/booking/hold-race-a.json', import.meta.url),
      'utf8',
    ),
  ) as { request: { body: unknown } }
).request.body;
const Held = z.object({ ref: z.string(), status: z.string() });

describe('engine client', () => {
  it('logs in once and reuses the token', async () => {
    session = await connect();
    await session.call('check_stock');
    await session.call('check_stock', { warehouse: 'AMS' });

    expect(session.engines.logins.inventory).toBe(1);
  });

  it('shares one login between parallel calls', async () => {
    session = await connect();
    await Promise.all([session.call('check_stock'), session.call('check_stock', { item: 'tape' })]);

    expect(session.engines.logins.inventory).toBe(1);
  });

  it('logs in again once when the engine stops accepting the token', async () => {
    session = await connect();
    await session.call('check_stock');
    session.engines.revokeAllTokens(); // what the nightly demo reset does
    const result = await session.call('check_stock');

    expect(result.isError).toBeFalsy();
    expect(session.engines.logins.inventory).toBe(2);
  });

  it('turns a network failure into an error the model can act on', async () => {
    session = await connect();
    session.engines.setUnreachable(true);
    const result = await session.call('check_stock');

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Can't reach the inventory engine at ${INVENTORY_URL} (the request failed). Try again in a minute.`,
    );
  });

  it('names the demo users when the configured one does not exist', async () => {
    session = await connect({ inventory: 'nobody@kestrel.example' });
    const result = await session.call('check_stock');

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^No demo user nobody@kestrel\.example on the inventory engine/);
    expect(textOf(result)).toContain('carl@kestrel.example');
  });

  it('passes engine validation errors on in plain words', async () => {
    const api = inventoryApi(fakeEngines().fetch);
    const error = await api.stock({ warehouseId: 'not-a-uuid' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe('VALIDATION_FAILED');
    expect((error as Error).message).toBe(
      'The inventory engine rejected the request: warehouseId: Invalid GUID.',
    );
  });

  it('fails loudly when a response no longer matches the contract', async () => {
    const engines = fakeEngines();
    const drifted: FetchLike = async (url, init) => {
      const res = await engines.fetch(url, init);
      if (url.pathname !== '/stock') return res;
      const rows = (await res.json()) as Record<string, unknown>[];
      return Response.json(rows.map(({ available: _dropped, ...rest }) => rest));
    };
    const error = await inventoryApi(drifted)
      .stock({})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineContractError);
    expect((error as Error).message).toContain('/stock');
  });

  it('logs in with /auth/login when a password is configured', async () => {
    const seen: { path: string; body: unknown }[] = [];
    const fetch: FetchLike = (url, init) => {
      seen.push({
        path: url.pathname,
        body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
      });
      if (url.pathname === '/auth/login') {
        return Promise.resolve(
          Response.json({
            token: 'secret-token',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            user: {
              userId: 'u1',
              name: 'Pat',
              email: 'pat@example.com',
              orgName: 'Org',
              roles: [],
              permissions: [],
            },
          }),
        );
      }
      return Promise.resolve(Response.json([]));
    };
    const api = new InventoryApi(
      new EngineClient({
        name: 'inventory',
        baseUrl: INVENTORY_URL,
        auth: { kind: 'password', email: 'pat@example.com', password: 'pw' },
        fetch,
      }),
    );
    await api.warehouses();

    expect(seen.map((s) => s.path)).toEqual(['/auth/login', '/warehouses']);
    expect(seen[0]?.body).toEqual({ email: 'pat@example.com', password: 'pw' });
  });

  it('posts with the Idempotency-Key and tells a replayed answer from a new one', async () => {
    const engines = fakeEngines();
    const client = bookingClient(engines.fetch);
    const first = await client.post('/bookings', raceBody, Held, { idempotencyKey: 'race-key-1' });
    const again = await client.post('/bookings', raceBody, Held, { idempotencyKey: 'race-key-1' });

    expect(first).toEqual({ data: { ref: 'BK-UQ8XDX', status: 'held' }, replayed: false });
    expect(again).toEqual({ data: first.data, replayed: true });
    expect(engines.requests.filter((r) => r.method === 'POST').at(-1)?.idempotencyKey).toBe(
      'race-key-1',
    );
  });

  it('asks the model to retry unchanged when the same request is still running', async () => {
    const engines = fakeEngines();
    const client = bookingClient(engines.fetch);
    await client.post('/bookings', raceBody, Held, { idempotencyKey: 'race-key-1' });
    const second = client.post('/bookings', raceBody, Held, { idempotencyKey: 'race-key-2' });

    await expect(second).rejects.toThrow(
      'The booking engine is still working on this same request (REQUEST_IN_PROGRESS). ' +
        'Wait a few seconds and repeat the call unchanged; it will not run twice.',
    );
  });

  it('logs in again once when a POST meets an expired token', async () => {
    const engines = fakeEngines();
    const client = bookingClient(engines.fetch);
    await client.whoAmI();
    engines.revokeAllTokens();
    await client.post('/bookings', raceBody, Held, { idempotencyKey: 'race-key-1' });

    expect(engines.logins.booking).toBe(2);
  });

  it('refuses an Idempotency-Key the engines would reject, before any request', async () => {
    const engines = fakeEngines();
    const client = bookingClient(engines.fetch);

    await expect(client.post('/bookings', {}, Held, { idempotencyKey: 'short' })).rejects.toThrow(
      'Invalid Idempotency-Key',
    );
    expect(engines.requests).toEqual([]);
  });

  it('tells the model that a forbidden action cannot be fixed by switching users', () => {
    const error = new EngineError(
      'booking',
      403,
      { code: 'FORBIDDEN', title: 'Forbidden', status: 403 },
      'Alex Agent (agency_agent)',
    );

    expect(error.message).toBe(
      'Alex Agent (agency_agent) is not allowed to do this in the booking engine (FORBIDDEN). ' +
        "The user is chosen by the server operator and can't be changed from a tool call.",
    );
  });
});
