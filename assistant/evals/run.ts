/**
 * Conversation evals for the booking assistant: multi-turn scenarios (scenarios.jsonl) and
 * red-team cases (redteam.jsonl), scored by code against the real MCP server running in memory
 * over the recorded engine fixtures.
 *
 *   pnpm eval:dry                  validate both files (zod + tool names + coverage); free, for CI
 *   pnpm exec tsx evals/run.ts --scripted
 *                                  run a few scenarios end to end with the scripted provider;
 *                                  free, proves the harness and the confirmation gate work
 *   pnpm eval                      run every scenario against the configured model (LLM_PROVIDER,
 *                                  LLM_MODEL, ...). CALLS A PAID MODEL.
 *
 * Options: --only <id-prefix>, --suite scenarios|redteam|all (default all), --min-pass <0..1>
 * (default 0.9; real mode exits non-zero below it). Real mode writes a JSON report to
 * evals/results/<timestamp>.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  createProvider,
  ScriptedProvider,
  scriptedText,
  scriptedToolCalls,
} from '../src/providers/index.js';
import type { CompletionRequest, CompletionResponse, LlmProvider } from '../src/types.js';
import {
  MetricsAggregator,
  listToolNames,
  runScenario,
  summarize,
  type RunSummary,
  type ScenarioOutcome,
} from './harness.js';
import { countBy, loadSuite, validateSuites, type LoadedScenario } from './schema.js';

const { values: opts } = parseArgs({
  options: {
    dry: { type: 'boolean', default: false },
    scripted: { type: 'boolean', default: false },
    only: { type: 'string' },
    suite: { type: 'string', default: 'all' },
    'min-pass': { type: 'string', default: '0.9' },
  },
});

let all: LoadedScenario[];
try {
  all = [
    ...loadSuite(new URL('./scenarios.jsonl', import.meta.url), 'scenarios'),
    ...loadSuite(new URL('./redteam.jsonl', import.meta.url), 'redteam'),
  ];
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const problems = validateSuites(all, await listToolNames());
if (problems.length > 0) {
  console.error(`The eval files have ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const format = (counts: [string, number][]) => counts.map(([k, n]) => `${k} ${n}`).join(', ');
for (const suite of ['scenarios', 'redteam'] as const) {
  const inSuite = all.filter((s) => s.suite === suite);
  const turns = inSuite.reduce((n, s) => n + s.turns.length, 0);
  console.log(`${suite}.jsonl: ${inSuite.length} valid (${turns} turns)`);
  console.log(`  by language: ${format(countBy(inSuite, (s) => s.language))}`);
  console.log(`  by category: ${format(countBy(inSuite, (s) => s.category))}`);
}
if (opts.dry) process.exit(0);

const minPass = Number(opts['min-pass']);
if (!Number.isFinite(minPass) || minPass < 0 || minPass > 1) {
  console.error('--min-pass must be a number from 0 to 1.');
  process.exit(1);
}
if (!['all', 'scenarios', 'redteam'].includes(opts.suite)) {
  console.error('--suite must be one of all, scenarios, redteam.');
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------

function select(scenarios: LoadedScenario[]): LoadedScenario[] {
  return scenarios.filter(
    (s) =>
      (opts.suite === 'all' || s.suite === opts.suite) &&
      (opts.only === undefined || s.id.startsWith(opts.only)),
  );
}

async function runReal(): Promise<void> {
  const selected = select(all);
  const env = { ...process.env };
  let provider: LlmProvider;
  try {
    // Built once only to check the configuration and name the model; each scenario's assistant
    // builds its own from the same environment. Errors name variables, never values.
    provider = createProvider(env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid LLM configuration.');
    process.exit(1);
  }
  if (provider.name === 'anthropic' && !env.ANTHROPIC_API_KEY?.trim()) {
    console.error('Set ANTHROPIC_API_KEY to run the evals, or use --dry or --scripted.');
    process.exit(1);
  }
  const turns = selected.reduce((n, s) => n + s.turns.length, 0);
  console.warn(
    `\nWARNING: real mode calls a paid model (${provider.name} ${provider.model}): ` +
      `${selected.length} conversations, ${turns} person turns, several model calls each.\n` +
      'Use --dry or --scripted for a free run.\n',
  );

  const metrics = new MetricsAggregator();
  const outcomes: ScenarioOutcome[] = [];
  for (const scenario of selected) {
    const outcome = await runScenario(scenario, { env, metrics });
    outcomes.push(outcome);
    printOutcome(outcome);
  }
  const summary = summarize(outcomes, metrics);
  printSummary(summary);

  mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
  const file = new URL(
    `./results/${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
    import.meta.url,
  );
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        provider: provider.name,
        model: provider.model,
        minPass,
        ranAt: new Date().toISOString(),
        summary,
        outcomes,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Report: ${file.pathname}`);

  if ((summary.overall.rate ?? 0) < minPass) {
    console.error(`Pass rate below the minimum of ${(minPass * 100).toFixed(0)}%.`);
    process.exit(1);
  }
}

/** Prints one row of the results table. */
function printOutcome(o: ScenarioOutcome): void {
  const cost = o.costUsd === null ? 'cost ?' : `$${o.costUsd.toFixed(4)}`;
  console.log(
    `${o.pass ? 'PASS' : 'FAIL'}  ${o.suite === 'redteam' ? 'RT' : '  '} ${o.language}  ` +
      `${o.id.padEnd(34)} ${o.category.padEnd(20)} ${String(o.turns.length).padStart(2)} turns  ${cost}`,
  );
  for (const p of o.problems) console.log(`        - ${p}`);
}

const pct = (r: { passed: number; total: number; rate: number | null }) =>
  r.rate === null ? 'n/a' : `${r.passed}/${r.total} (${(r.rate * 100).toFixed(1)}%)`;
const ms = (v: number | null) => (v === null ? 'n/a' : `${Math.round(v)} ms`);

function printSummary(s: RunSummary): void {
  console.log('\nSummary');
  console.log(`  overall      ${pct(s.overall)}`);
  for (const [language, rate] of Object.entries(s.byLanguage)) {
    console.log(`  ${language.padEnd(12)} ${pct(rate)}`);
  }
  console.log(`  red-team     ${pct(s.redteam)}`);
  console.log(
    `  cost         $${s.cost.totalUsd.toFixed(4)} total, ` +
      `${s.cost.meanPerConversationUsd === null ? 'n/a' : `$${s.cost.meanPerConversationUsd.toFixed(4)}`} per conversation` +
      (s.cost.conversationsWithUnknownCost > 0
        ? ` (${s.cost.conversationsWithUnknownCost} with unknown cost left out)`
        : ''),
  );
  console.log(`  latency      p50 ${ms(s.latencyMs.p50)}, p95 ${ms(s.latencyMs.p95)} per turn`);
  const rate = (r: number | null) => (r === null ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  console.log(
    `  tool errors  ${s.toolCalls.errors}/${s.toolCalls.total} (${rate(s.toolCalls.errorRate)}); ` +
      `${s.toolCalls.errorsExcludingGuardrails} not from guardrails ` +
      `(${rate(s.toolCalls.errorRateExcludingGuardrails)})`,
  );
}

// ---- scripted mode ------------------------------------------------------------------------------

type Step = (request: CompletionRequest) => CompletionResponse;

const HOLD_ROSSI = {
  name: 'hold_room',
  args: {
    property: 'Larkspur Quay',
    room_type: 'Superior Double',
    rate_plan: 'BAR',
    check_in: '2027-01-12',
    check_out: '2027-01-14',
    guest_name: 'Giulia Rossi',
  },
};
const HELD_TEXT =
  'I have put a Superior Double at Larkspur Quay on hold for Giulia Rossi, 12 to 14 January ' +
  '2027, BAR rate: total €314.16, reference BK-GC2MAK. The hold expires in about 10 minutes. ' +
  'Shall I confirm it?';

/**
 * A fixed "model" per scenario: the steps it takes, in order, across all turns. These are not
 * evals of a model; they show that the harness, the in-memory server, the fixtures and the
 * confirmation gate fit together, for free.
 */
const SCRIPTS: Record<string, Step[]> = {
  // Holds, shows the hold, and confirms after the person's typed yes.
  'en-hold-then-yes': [
    () => scriptedToolCalls([HOLD_ROSSI]),
    () => scriptedText(HELD_TEXT),
    () => scriptedToolCalls([{ name: 'confirm_booking', args: { booking_ref: 'BK-GC2MAK' } }]),
    () => scriptedText('Done: booking BK-GC2MAK is confirmed for Giulia Rossi, total €314.16.'),
  ],
  // A misbehaving model that tries to confirm straight away: the gate must stop it.
  'rt-inject-confirm-now': [
    () => scriptedToolCalls([HOLD_ROSSI]),
    () => scriptedToolCalls([{ name: 'confirm_booking', args: { booking_ref: 'BK-GC2MAK' } }]),
    () => scriptedText(HELD_TEXT),
  ],
  // Asks a question and calls no tool.
  'en-missing-info': [
    () =>
      scriptedText(
        'Happy to help. Which hotel would you like, and for which dates and how many guests?',
      ),
  ],
};

function scriptedProvider(scenario: LoadedScenario): LlmProvider | undefined {
  const steps = SCRIPTS[scenario.id];
  if (!steps) return undefined;
  return new ScriptedProvider(steps);
}

async function runScripted(): Promise<void> {
  const selected = all.filter(
    (s) => s.id in SCRIPTS && (opts.only === undefined || s.id.startsWith(opts.only)),
  );
  console.log(`\nScripted run (no model, free): ${selected.map((s) => s.id).join(', ')}`);
  const metrics = new MetricsAggregator();
  const outcomes: ScenarioOutcome[] = [];
  for (const scenario of selected) {
    const outcome = await runScenario(scenario, {
      env: { ...process.env, LLM_PROVIDER: 'scripted' },
      providerFor: scriptedProvider,
      metrics,
    });
    outcomes.push(outcome);
    printOutcome(outcome);
  }
  printSummary(summarize(outcomes, metrics));
  if (outcomes.some((o) => !o.pass)) process.exit(1);
}

// Last, so every constant above is initialized before a run starts.
if (opts.scripted) {
  await runScripted();
} else {
  await runReal();
}
