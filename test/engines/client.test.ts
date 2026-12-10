import { afterEach, describe, expect, it } from 'vitest';
import { EngineClient, type FetchLike } from '../../src/engines/client.js';
import { EngineContractError, EngineError } from '../../src/engines/errors.js';
import { InventoryApi } from '../../src/engines/inventory.js';
import { connect, textOf } from '../support/connect.js';
import { fakeEngines, INVENTORY_URL } from '../support/fake-engines.js';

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
