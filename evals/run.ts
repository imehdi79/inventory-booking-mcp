/**
 * Tool-selection evals: given only the tool descriptions and schemas this server publishes, does a
 * model call the right tool with the right arguments, and stay away from tools when none fits?
 *
 *   pnpm eval:dry   check every case against the real tool schemas (no API key; runs in CI)
 *   pnpm eval       run the cases against the Claude API (needs ANTHROPIC_API_KEY)
 *
 * Options: --model <id> (or EVAL_MODEL), --only <id-prefix>. EVAL_MIN_PASS_RATE (default 0.9)
 * sets the pass rate below which the run fails.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import { createDeps, createServer, INSTRUCTIONS } from '../src/server.js';

/** Fixed, so "18 to 20 December" or "next Friday" has exactly one right answer. */
const TODAY = 'Thursday 2026-12-10';
const DEFAULT_MODEL = 'claude-haiku-5-5';
const ABSENT = '$absent';

const ArgExpectation = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.object({ pattern: z.string() }).strict(),
]);
const Case = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    prompt: z.string().min(1),
    expect: z
      .object({
        tool: z.string().nullable(),
        args: z.record(z.string(), ArgExpectation).optional(),
      })
      .strict(),
  })
  .strict();
type Case = z.infer<typeof Case>;

interface Outcome {
  id: string;
  expected: string;
  got: string;
  pass: boolean;
  reason?: string;
}

const { values: opts } = parseArgs({
  options: {
    dry: { type: 'boolean', default: false },
    model: { type: 'string' },
    only: { type: 'string' },
  },
});

const cases = loadCases(new URL('./cases.jsonl', import.meta.url));
const tools = await listTools();
const problems = validate(cases, tools);
if (problems.length > 0) {
  console.error(`evals/cases.jsonl has ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const counts = new Map<string, number>();
for (const c of cases)
  counts.set(c.expect.tool ?? 'no tool', (counts.get(c.expect.tool ?? 'no tool') ?? 0) + 1);
console.log(
  `${cases.length} cases valid: ${[...counts].map(([tool, n]) => `${tool} ${n}`).join(', ')}.`,
);
if (opts.dry) process.exit(0);

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error('Set ANTHROPIC_API_KEY to run the evals, or use --dry to only validate the cases.');
  process.exit(1);
}
const model = opts.model ?? process.env.EVAL_MODEL ?? DEFAULT_MODEL;
const minPassRate = Number(process.env.EVAL_MIN_PASS_RATE ?? '0.9');
const selected = cases.filter((c) => opts.only === undefined || c.id.startsWith(opts.only));
const anthropic = new Anthropic({ apiKey });

const outcomes: Outcome[] = [];
for (const c of selected) {
  const response = await anthropic.messages.create({
    model,
    max_tokens: 1024,
    system: `${INSTRUCTIONS}\nToday is ${TODAY}.`,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      input_schema: withoutDialect(t.inputSchema),
    })),
    messages: [{ role: 'user', content: c.prompt }],
  });
  const use = response.content.find((block) => block.type === 'tool_use');
  const outcome = score(c, use ? { name: use.name, input: use.input } : undefined);
  outcomes.push(outcome);
  console.log(`${outcome.pass ? 'PASS' : 'FAIL'}  ${c.id}  ${outcome.reason ?? ''}`);
}

const passed = outcomes.filter((o) => o.pass).length;
const rate = selected.length === 0 ? 1 : passed / selected.length;
console.log(`\n${passed}/${selected.length} passed (${(rate * 100).toFixed(1)}%) with ${model}.`);

mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const file = new URL(
  `./results/${model}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  import.meta.url,
);
writeFileSync(
  file,
  `${JSON.stringify({ model, today: TODAY, passed, total: selected.length, outcomes }, null, 2)}\n`,
);
console.log(`Results: ${file.pathname}`);

if (rate < minPassRate) {
  console.error(`Below the minimum pass rate of ${(minPassRate * 100).toFixed(0)}%.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------

function loadCases(url: URL): Case[] {
  return readFileSync(url, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      const parsed = Case.safeParse(JSON.parse(line));
      if (!parsed.success)
        throw new Error(`cases.jsonl line ${i + 1}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    });
}

/**
 * The tools exactly as a client receives them from tools/list, with the booking write tools on so
 * they are evaluated too. No engine is called (the payment token is never used here).
 */
async function listTools(): Promise<Tool[]> {
  const config = loadConfig({ BOOKING_WRITES: 'enabled', BOOKING_PAYMENT_TOKEN: 'tok_ok' });
  const server = createServer(createDeps(config), { bookingWrites: true });
  const client = new Client({ name: 'evals', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools: listed } = await client.listTools();
  await client.close();
  await server.close();
  return listed;
}

/** Every case must be answerable: real tool names, real argument names, values of the right type. */
function validate(all: Case[], available: Tool[]): string[] {
  const issues: string[] = [];
  const ids = new Set<string>();
  for (const c of all) {
    if (ids.has(c.id)) issues.push(`${c.id}: duplicate id`);
    ids.add(c.id);
    if (c.expect.tool === null) {
      if (c.expect.args) issues.push(`${c.id}: args given for a no-tool case`);
      continue;
    }
    const tool = available.find((t) => t.name === c.expect.tool);
    if (!tool) {
      issues.push(`${c.id}: no tool named ${c.expect.tool}`);
      continue;
    }
    const properties = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>;
    for (const [key, want] of Object.entries(c.expect.args ?? {})) {
      const type = properties[key]?.type;
      if (type === undefined) {
        issues.push(`${c.id}: ${tool.name} has no input "${key}"`);
      } else if (want === ABSENT) {
        continue;
      } else if (typeof want === 'object') {
        if (type !== 'string') issues.push(`${c.id}: pattern given for non-string "${key}"`);
        try {
          new RegExp(want.pattern, 'i');
        } catch {
          issues.push(`${c.id}: invalid pattern for "${key}"`);
        }
      } else if (
        (type === 'string' && typeof want !== 'string') ||
        (type === 'integer' && !Number.isInteger(want)) ||
        (type === 'boolean' && typeof want !== 'boolean')
      ) {
        issues.push(`${c.id}: "${key}" expects ${type}, case has ${JSON.stringify(want)}`);
      }
    }
  }
  for (const tool of available) {
    const n = all.filter((c) => c.expect.tool === tool.name).length;
    if (n < 3) issues.push(`${tool.name}: has ${n} case(s), needs at least 3`);
  }
  if (all.filter((c) => c.expect.tool === null).length < 3) {
    issues.push('needs at least 3 cases where no tool should be called');
  }
  return issues;
}

function score(c: Case, use: { name: string; input: unknown } | undefined): Outcome {
  const expected = c.expect.tool ?? 'no tool';
  const got = use ? `${use.name} ${JSON.stringify(use.input)}` : 'no tool';
  const fail = (reason: string): Outcome => ({ id: c.id, expected, got, pass: false, reason });
  if (c.expect.tool === null)
    return use ? fail(`called ${use.name}`) : { id: c.id, expected, got, pass: true };
  if (!use) return fail('called no tool');
  if (use.name !== c.expect.tool) return fail(`called ${use.name}`);
  const input = (use.input ?? {}) as Record<string, unknown>;
  for (const [key, want] of Object.entries(c.expect.args ?? {})) {
    const value = input[key];
    if (want === ABSENT) {
      if (value !== undefined)
        return fail(`${key} should be left out, got ${JSON.stringify(value)}`);
    } else if (typeof want === 'object') {
      if (typeof value !== 'string' || !new RegExp(want.pattern, 'i').test(value)) {
        return fail(`${key}: ${JSON.stringify(value)} does not match /${want.pattern}/i`);
      }
    } else if (typeof want === 'string') {
      if (typeof value !== 'string' || value.toLowerCase() !== want.toLowerCase()) {
        return fail(`${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(value)}`);
      }
    } else if (value !== want) {
      return fail(`${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(value)}`);
    }
  }
  return { id: c.id, expected, got, pass: true };
}

/** The Messages API takes the schema without the JSON Schema dialect marker. */
function withoutDialect(schema: Tool['inputSchema']): Anthropic.Tool.InputSchema {
  const { $schema: _dialect, ...rest } = schema as Tool['inputSchema'] & { $schema?: string };
  return rest;
}
