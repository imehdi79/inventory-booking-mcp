/**
 * Live smoke test: starts the built server (dist/index.js) the way an MCP client does, over stdio,
 * and calls every tool against the engines in the environment (by default the public live demo).
 * Read-only. Besides "it works", it checks that the engines' permissions reach the model intact:
 * the default clerk sees no costs and the default agency agent sees no net prices or margins.
 *
 *   pnpm build && pnpm smoke
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

interface Stock {
  acting_as: string;
  costs_visible: boolean;
  total_rows: number;
  rows: { warehouse: string; avg_cost?: string }[];
}
interface Availability {
  acting_as: string;
  hotels: {
    code: string;
    options: { price_basis: string | null; other_totals?: Record<string, string> }[];
  }[];
}

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${message}`);
  if (!ok) failures.push(message);
}

const env = Object.fromEntries(
  Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  env,
  stderr: 'inherit',
});
const client = new Client({ name: 'smoke-test', version: '1.0.0' });
await client.connect(transport);

try {
  const { tools } = await client.listTools();
  check(tools.length >= 2, `tools/list returns ${tools.map((t) => t.name).join(', ')}`);

  const all = await client.callTool({ name: 'check_stock', arguments: {} });
  const stock = all.structuredContent as Stock | undefined;
  check(
    !all.isError && (stock?.total_rows ?? 0) > 0,
    `check_stock returns ${stock?.total_rows} rows`,
  );
  check(stock?.acting_as.startsWith('Carl Clerk') ?? false, `acting as ${stock?.acting_as}`);
  check(
    stock?.costs_visible === false && (stock.rows.every((r) => r.avg_cost === undefined) ?? false),
    'the clerk sees no costs',
  );

  const rtm = await client.callTool({ name: 'check_stock', arguments: { warehouse: 'RTM' } });
  const rtmRows = (rtm.structuredContent as Stock | undefined)?.rows ?? [];
  check(
    !rtm.isError && rtmRows.length > 0 && rtmRows.every((r) => r.warehouse === 'RTM'),
    'warehouse filter',
  );

  // A stay one week out: inside the 120 nights the demo keeps open.
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const search = await client.callTool({
    name: 'search_availability',
    arguments: { check_in: day(7), check_out: day(9) },
  });
  const availability = search.structuredContent as Availability | undefined;
  const options = availability?.hotels.flatMap((h) => h.options) ?? [];
  check(
    !search.isError && options.length > 0,
    `search_availability ${day(7)} to ${day(9)}: ${options.length} options in ${availability?.hotels.map((h) => h.code).join(', ')}`,
  );
  check(
    availability?.acting_as.startsWith('Alex Agent') ?? false,
    `acting as ${availability?.acting_as}`,
  );
  check(
    options.every((o) => o.price_basis === 'sell' && o.other_totals === undefined),
    'the agency agent sees sell prices only',
  );
} finally {
  await client.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nLive smoke test passed.');
