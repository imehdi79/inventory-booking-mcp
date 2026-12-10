import { afterEach, describe, expect, it } from 'vitest';
import { connect, dataOf, textOf } from '../support/connect.js';

interface Row {
  sku: string;
  warehouse: string;
  available: number;
  reorder_point: number | null;
  low: boolean;
  avg_cost?: string;
  value?: string;
}
interface Stock {
  acting_as: string;
  costs_visible: boolean;
  rows: Row[];
  total_rows: number;
  truncated: boolean;
  note?: string;
}

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe('check_stock', () => {
  it('lists every row for a clerk, without costs', async () => {
    session = await connect();
    const result = await session.call('check_stock');
    const stock = dataOf<Stock>(result);

    expect(stock.acting_as).toBe('Carl Clerk (clerk)');
    expect(stock.total_rows).toBe(23);
    expect(stock.costs_visible).toBe(false);
    expect(stock.rows.every((r) => r.avg_cost === undefined && r.value === undefined)).toBe(true);
    expect(textOf(result)).toContain('Costs are hidden for this role.');
  });

  it('includes costs when the user may see them', async () => {
    session = await connect({ inventory: 'ava@kestrel.example' });
    const stock = dataOf<Stock>(await session.call('check_stock', { item: 'COF-1KG' }));

    expect(stock.acting_as).toBe('Ava Admin (admin)');
    expect(stock.costs_visible).toBe(true);
    expect(stock.rows[0]).toMatchObject({
      warehouse: 'AMS',
      avg_cost: '€18.50',
      value: '€38,850.00',
    });
  });

  it('finds an item by SKU, ignoring case', async () => {
    session = await connect();
    const stock = dataOf<Stock>(await session.call('check_stock', { item: 'glv-nit-m' }));

    expect(stock.rows.map((r) => `${r.sku}@${r.warehouse}:${r.available}`)).toEqual([
      'GLV-NIT-M@AMS:380',
      'GLV-NIT-M@RTM:200',
    ]);
  });

  it('finds items by words in the name, plural or not', async () => {
    session = await connect();
    const gloves = dataOf<Stock>(await session.call('check_stock', { item: 'nitrile gloves' }));
    const cartons = dataOf<Stock>(await session.call('check_stock', { item: 'cartons' }));

    expect(new Set(gloves.rows.map((r) => r.sku))).toEqual(new Set(['GLV-NIT-M']));
    expect(new Set(cartons.rows.map((r) => r.sku))).toEqual(new Set(['CTN-L', 'CTN-M']));
  });

  it('filters by warehouse code or name and sends the warehouse id to the engine', async () => {
    session = await connect();
    const byCode = dataOf<Stock>(await session.call('check_stock', { warehouse: 'rtm' }));
    const byName = dataOf<Stock>(await session.call('check_stock', { warehouse: 'Rotterdam' }));

    expect(byCode.total_rows).toBe(11);
    expect(byCode.rows.every((r) => r.warehouse === 'RTM')).toBe(true);
    expect(byName.rows).toEqual(byCode.rows);
    expect(session.engines.requests).toContainEqual(
      expect.objectContaining({
        path: '/stock',
        query: { warehouseId: 'febb5af5-a90b-50e2-932e-6ec139c0e3bf' },
      }),
    );
  });

  it('returns only rows below their reorder point when asked', async () => {
    session = await connect();
    const stock = dataOf<Stock>(await session.call('check_stock', { low_stock_only: true }));

    expect(stock.rows).toEqual([
      expect.objectContaining({
        sku: 'TAPE-50',
        warehouse: 'RTM',
        available: 40,
        reorder_point: 100,
        low: true,
      }),
    ]);
    expect(session.engines.requests).toContainEqual(
      expect.objectContaining({ path: '/stock', query: { lowOnly: 'true' } }),
    );
  });

  it('answers an unknown warehouse with the warehouses that exist', async () => {
    session = await connect();
    const result = await session.call('check_stock', { warehouse: 'Berlin' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      'No warehouse matches "Berlin". Warehouses: AMS (Amsterdam DC), RTM (Rotterdam Port).',
    );
  });

  it('explains an empty match instead of failing', async () => {
    session = await connect();
    const stock = dataOf<Stock>(
      await session.call('check_stock', { item: 'gloves', low_stock_only: true }),
    );

    expect(stock.rows).toEqual([]);
    expect(stock.note).toMatch(/^No low-stock row matches "gloves"/);
  });

  it('rejects input that does not match the schema before calling the engine', async () => {
    session = await connect();
    const result = await session.call('check_stock', { low_stock_only: 'yes' });

    expect(result.isError).toBe(true);
    expect(session.engines.requests).toEqual([]);
  });
});
