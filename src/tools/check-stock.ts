import { z } from 'zod';
import { describeUser } from '../engines/client.js';
import type { InventoryApi } from '../engines/inventory.js';
import type { StockRow, Warehouse } from '../engines/schemas.js';
import { formatMoney, formatUnitCost, markdownTable, normalize, plural } from '../format.js';
import { defineTool, ToolInputError } from './define.js';

/** More rows than this and the answer stops being useful to a model; ask it to narrow down. */
const MAX_ROWS = 50;

const Input = z.object({
  item: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'SKU such as "GLV-NIT-M", or words from the item name such as "gloves". Omit for all.',
    ),
  warehouse: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .optional()
    .describe('Warehouse code such as "AMS" or "RTM", or part of its name. Omit for all.'),
  low_stock_only: z
    .boolean()
    .default(false)
    .describe('Only rows whose available quantity is below the reorder point.'),
});

const Row = z.object({
  sku: z.string(),
  item: z.string(),
  unit: z.string(),
  warehouse: z.string(),
  on_hand: z.number().int(),
  reserved: z.number().int(),
  available: z.number().int().describe('on_hand minus reserved'),
  reorder_point: z.number().int().nullable(),
  low: z.boolean().describe('available is below the reorder point'),
  avg_cost: z
    .string()
    .optional()
    .describe('Moving average cost per unit, if the user may see costs'),
  value: z.string().optional().describe('on_hand x avg_cost, if the user may see costs'),
});

const Output = z.object({
  acting_as: z.string().describe('The engine user whose permissions applied'),
  costs_visible: z.boolean(),
  rows: z.array(Row),
  total_rows: z.number().int().describe('Matching rows before the row limit'),
  truncated: z.boolean(),
  note: z.string().optional(),
});

export const checkStock = defineTool({
  name: 'check_stock',
  title: 'Check stock',
  description:
    'Look up stock levels in the ERP inventory engine: on hand, reserved and available per item ' +
    'and warehouse, with the reorder point and a low-stock flag. Use it for questions like "how ' +
    'many gloves are in Rotterdam?" or "what is running low?". Costs are included only if the ' +
    'configured user may see them.',
  inputSchema: Input,
  outputSchema: Output,
  // run() only reads (GET /warehouses, /stock; the client's login POST changes no data), so it
  // destroys nothing and a repeat is harmless. Open world: it calls the external inventory engine.
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },

  async run(input, { inventory }) {
    const [me, warehouse] = await Promise.all([
      inventory.whoAmI(),
      input.warehouse === undefined ? undefined : findWarehouse(inventory, input.warehouse),
    ]);
    const rows = await inventory.stock({
      warehouseId: warehouse?.id,
      lowOnly: input.low_stock_only,
    });
    const matched = input.item === undefined ? rows : matchItem(rows, input.item);
    const shown = matched.slice(0, MAX_ROWS);
    const costsVisible = rows.some((r) => r.avgCost !== undefined || r.value !== undefined);
    const actingAs = describeUser(me);

    const notes: string[] = [];
    if (input.item !== undefined && matched.length === 0) {
      const what = input.low_stock_only ? 'low-stock row' : 'item';
      notes.push(
        `No ${what} matches "${input.item}"${warehouse ? ` in ${warehouse.code}` : ''}. ` +
          'Try fewer words, the SKU, or leave out item to see everything.',
      );
    }
    if (matched.length > shown.length) {
      notes.push(
        `Showing ${shown.length} of ${matched.length} rows. Narrow down by item or warehouse.`,
      );
    }
    const note = notes.length > 0 ? notes.join(' ') : undefined;

    const structured = {
      acting_as: actingAs,
      costs_visible: costsVisible,
      rows: shown.map(toRow),
      total_rows: matched.length,
      truncated: matched.length > shown.length,
      ...(note === undefined ? {} : { note }),
    };
    return { structured, text: toText(structured) };
  },
});

async function findWarehouse(inventory: InventoryApi, query: string): Promise<Warehouse> {
  const warehouses = await inventory.warehouses();
  const q = normalize(query);
  const exact = warehouses.find((w) => normalize(w.code) === q || normalize(w.name) === q);
  if (exact) return exact;
  const partial = warehouses.filter((w) => normalize(w.name).includes(q));
  const list = warehouses.map((w) => `${w.code} (${w.name})`).join(', ');
  if (partial.length === 1 && partial[0]) return partial[0];
  if (partial.length > 1) {
    throw new ToolInputError(`"${query}" matches several warehouses. Pick one of: ${list}.`);
  }
  throw new ToolInputError(`No warehouse matches "${query}". Warehouses: ${list}.`);
}

/** An exact SKU wins; otherwise every word must appear in the SKU or the name ("gloves", "nitrile M"). */
function matchItem(rows: StockRow[], query: string): StockRow[] {
  const q = normalize(query);
  const bySku = rows.filter((r) => normalize(r.sku) === q);
  if (bySku.length > 0) return bySku;
  const words = q.split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    const haystack = normalize(`${r.sku} ${r.itemName}`);
    // "cartons" should find "Shipping carton L": also try the word without a plural s.
    return words.every(
      (w) => haystack.includes(w) || (w.length > 3 && haystack.includes(w.replace(/s$/, ''))),
    );
  });
}

function toRow(r: StockRow): z.output<typeof Row> {
  const currency = r.value?.currency;
  return {
    sku: r.sku,
    item: r.itemName,
    unit: r.unit,
    warehouse: r.warehouseCode,
    on_hand: r.onHand,
    reserved: r.reserved,
    available: r.available,
    reorder_point: r.reorderPoint,
    low: r.low,
    ...(r.avgCost !== undefined && currency !== undefined
      ? { avg_cost: formatUnitCost(r.avgCost, currency) }
      : {}),
    ...(r.value !== undefined ? { value: formatMoney(r.value) } : {}),
  };
}

function toText(out: z.output<typeof Output>): string {
  const lines = [
    `Stock as seen by ${out.acting_as}: ${plural(out.total_rows, 'matching row')}.` +
      (out.costs_visible ? '' : ' Costs are hidden for this role.'),
  ];
  if (out.note) lines.push(out.note);
  if (out.rows.length > 0) {
    const headers = [
      'SKU',
      'Item',
      'Warehouse',
      'On hand',
      'Reserved',
      'Available',
      'Reorder pt',
      'Low',
    ];
    if (out.costs_visible) headers.push('Avg cost', 'Value');
    const rows = out.rows.map((r) => {
      const row: (string | number)[] = [
        r.sku,
        r.item,
        r.warehouse,
        r.on_hand,
        r.reserved,
        r.available,
        r.reorder_point ?? '-',
        r.low ? 'LOW' : '',
      ];
      if (out.costs_visible) row.push(r.avg_cost ?? '-', r.value ?? '-');
      return row;
    });
    lines.push('', markdownTable(headers, rows));
  }
  return lines.join('\n');
}
