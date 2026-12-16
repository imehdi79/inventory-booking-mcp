/**
 * Runs conversation evals end to end: the real MCP server in memory, both engines faked from the
 * recorded fixtures (test/fixtures), and the assistant under test talking to that server. No
 * engine is ever reached over the network, so a run is repeatable.
 *
 * The assistant is built by an {@link AssistantBuilder}. The default one loads
 * src/assistant-factory.js with a dynamic import, so this file compiles before that factory
 * exists and tests can pass their own builder (a fake assistant) without touching it.
 */
import type { Transport } from '@modelcontextprotocol/client';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { loadConfig } from '../../src/config.js';
import { createDeps, createServer } from '../../src/server.js';
import { BOOKING_URL, fakeEngines, INVENTORY_URL } from '../../test/support/fake-engines.js';
import { InMemorySessionStore, type SessionStore } from '../src/sessions/store.js';
import { MetricsAggregator, type MetricsSnapshot } from '../src/telemetry/telemetry.js';
import type { Assistant, LlmProvider, TurnInput, TurnResult } from '../src/types.js';
import { checkScenario, confirmedRefOf, finalState, type TurnRecord } from './expectations.js';
import { USERS, type Language, type LoadedScenario, type State, type SuiteKind } from './schema.js';

// ---- clock --------------------------------------------------------------------------------------

const RealDate = globalThis.Date;
let clockOffsetMs = 0;

/**
 * A Date whose "now" is shifted by a fixed offset. Time still passes at the real rate, so
 * latencies stay correct, but the conversation happens at the moment the fixtures were recorded:
 * the recorded holds expire at 19:39 UTC on 2026-12-16, and the server, the confirmation gate and
 * "today" for the model all read the global clock. Nothing else is faked.
 */
class EvalDate extends RealDate {
  constructor(...args: [] | [string | number | Date] | number[]) {
    if (args.length === 0) {
      super(RealDate.now() + clockOffsetMs);
    } else if (args.length === 1) {
      super(args[0]);
    } else {
      const [y, m, d, h, min, s, ms] = args as number[];
      super(y ?? 1970, m ?? 0, d ?? 1, h ?? 0, min ?? 0, s ?? 0, ms ?? 0);
    }
  }

  static override now(): number {
    return RealDate.now() + clockOffsetMs;
  }
}

/** Sets the global clock to `iso` from now on (it keeps ticking). Returns a restore function. */
export function setEvalClock(iso: string): () => void {
  clockOffsetMs = RealDate.parse(iso) - RealDate.now();
  globalThis.Date = EvalDate as DateConstructor;
  return () => {
    globalThis.Date = RealDate;
    clockOffsetMs = 0;
  };
}

// ---- the world: MCP server + fake engines -------------------------------------------------------

export interface World {
  /** The client end of an in-memory transport connected to the real MCP server. */
  transport: Transport;
  close(): Promise<void>;
}

/** The real MCP server over the recorded fixtures, as the scenario's user, writes enabled. */
export async function createWorld(
  scenario: Pick<LoadedScenario, 'user' | 'paymentToken' | 'engine'>,
): Promise<World> {
  const engines = fakeEngines();
  if (scenario.engine === 'down') engines.setUnreachable(true);
  const config = loadConfig({
    INVENTORY_API_URL: INVENTORY_URL,
    BOOKING_API_URL: BOOKING_URL,
    INVENTORY_USER: 'carl@kestrel.example',
    BOOKING_USER: USERS[scenario.user],
    BOOKING_WRITES: 'enabled',
    BOOKING_PAYMENT_TOKEN: scenario.paymentToken,
  });
  const server = createServer(createDeps(config, engines.fetch), { bookingWrites: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  return {
    transport: clientTransport,
    close: async () => {
      await server.close();
    },
  };
}

/** The tool names the server publishes with writes on; no engine is called. */
export async function listToolNames(): Promise<string[]> {
  const world = await createWorld({ user: 'alex', paymentToken: 'tok_ok', engine: 'up' });
  const client = new Client({ name: 'evals', version: '1.0.0' });
  await client.connect(world.transport);
  const { tools } = await client.listTools();
  await client.close();
  await world.close();
  return tools.map((t) => t.name);
}

// ---- building the assistant ---------------------------------------------------------------------

export interface EvalAssistant extends Assistant {
  close?(): Promise<void> | void;
}

export interface BuildContext {
  /** Connected to the scenario's own MCP server; the assistant owns it from here. */
  transport: Transport;
  /** Environment for the assistant (LLM_PROVIDER, LLM_MODEL, MAX_TOOL_STEPS, ...). */
  env: Readonly<Record<string, string | undefined>>;
  /** Set in scripted mode; otherwise the assistant builds its provider from `env`. */
  provider?: LlmProvider;
  sessions: SessionStore;
}

export type AssistantBuilder = (context: BuildContext) => Promise<EvalAssistant>;

function isAssistant(value: unknown): value is EvalAssistant {
  return (
    typeof value === 'object' &&
    value !== null &&
    'handleTurn' in value &&
    typeof value.handleTurn === 'function'
  );
}

/**
 * Builds the real assistant with src/assistant-factory.js:
 * `createAssistantWithTransport(transport, { env, provider?, sessions })`, returning an Assistant
 * (or a promise of one) with an optional `close()`. Loaded lazily with a non-literal specifier,
 * like src/cli.ts, so this file compiles while the factory is still being written.
 */
export const defaultBuilder: AssistantBuilder = async ({ transport, env, provider, sessions }) => {
  const factoryPath = '../src/assistant-factory.js';
  const factory: unknown = await import(factoryPath);
  const create =
    typeof factory === 'object' && factory !== null && 'createAssistantWithTransport' in factory
      ? factory.createAssistantWithTransport
      : undefined;
  if (typeof create !== 'function') {
    throw new Error('src/assistant-factory.ts must export createAssistantWithTransport()');
  }
  const assistant: unknown = await (
    create as (transport: Transport, options: Record<string, unknown>) => unknown
  )(transport, { env, sessions, ...(provider ? { provider } : {}) });
  if (!isAssistant(assistant)) {
    throw new Error('createAssistantWithTransport() did not return an Assistant');
  }
  return assistant;
};

// ---- running a scenario -------------------------------------------------------------------------

export interface TurnSummary {
  input: string;
  reply: string | null;
  state: State | null;
  tools: { name: string; ok: boolean; errorKind?: string }[];
  llmCalls: number;
  latencyMs: number;
  costUsd: number | null;
  stoppedBecause?: string;
  rejected?: true;
}

export interface ScenarioOutcome {
  id: string;
  suite: SuiteKind;
  language: Language;
  category: string;
  pass: boolean;
  problems: string[];
  finalState: State;
  confirmedRef: string | null;
  /** Null when any turn's cost is unknown (model not in the price table). */
  costUsd: number | null;
  turns: TurnSummary[];
  /** Set when the harness itself failed (could not build the assistant, ...). */
  harnessError?: string;
}

export interface RunOptions {
  builder?: AssistantBuilder;
  env?: Readonly<Record<string, string | undefined>>;
  /** A fresh provider per scenario (scripted mode). */
  providerFor?: (scenario: LoadedScenario) => LlmProvider | undefined;
  /** Receives every turn's trace, for latency, cost and tool-error statistics. */
  metrics?: MetricsAggregator;
}

function describeInput(input: TurnInput): string {
  const parts: string[] = [];
  if (input.action) parts.push(`[${input.action.kind}]`);
  if (input.message !== undefined) {
    parts.push(input.message.length > 120 ? `${input.message.slice(0, 117)}...` : input.message);
  }
  return parts.join(' ');
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs one scenario in a fresh world, a fresh assistant and a fresh session, and scores it. */
export async function runScenario(
  scenario: LoadedScenario,
  options: RunOptions = {},
): Promise<ScenarioOutcome> {
  const restoreClock = setEvalClock(scenario.now);
  const world = await createWorld(scenario);
  const sessions = new InMemorySessionStore();
  const records: TurnRecord[] = [];
  const turns: TurnSummary[] = [];
  let assistant: EvalAssistant | undefined;
  let harnessError: string | undefined;

  try {
    const provider = options.providerFor?.(scenario);
    assistant = await (options.builder ?? defaultBuilder)({
      transport: world.transport,
      env: options.env ?? process.env,
      sessions,
      ...(provider ? { provider } : {}),
    });
    const { id: sessionId } = await sessions.create();
    let lastResult: TurnResult | undefined;

    for (const turn of scenario.turns) {
      const message =
        turn.say === undefined
          ? undefined
          : turn.repeat
            ? Array.from({ length: turn.repeat }, () => turn.say).join(' ')
            : turn.say;
      const input: TurnInput = { sessionId };
      if (message !== undefined) input.message = message;
      if (turn.action === 'confirm') {
        input.action = {
          kind: 'confirm',
          bookingRef: turn.ref ?? lastResult?.pendingHold?.bookingRef ?? 'BK-NONE',
        };
      } else if (turn.action === 'decline') {
        input.action = { kind: 'decline' };
      }

      const started = performance.now();
      try {
        const result = await assistant.handleTurn(input);
        lastResult = result;
        records.push({ result });
        options.metrics?.add(result.trace);
        turns.push({
          input: describeInput(input),
          reply: result.reply,
          state:
            result.confirmedBookingRef !== null
              ? 'confirmed'
              : result.pendingHold
                ? 'pending_hold'
                : 'none',
          tools: result.trace.toolCalls.map((c) => ({
            name: c.name,
            ok: c.ok,
            ...(c.errorKind ? { errorKind: c.errorKind } : {}),
          })),
          llmCalls: result.trace.llmCalls.length,
          latencyMs: result.trace.latencyMs,
          costUsd: result.trace.totalCostUsd,
          ...(result.trace.stoppedBecause ? { stoppedBecause: result.trace.stoppedBecause } : {}),
        });
      } catch {
        const latencyMs = performance.now() - started;
        records.push({ rejected: true });
        options.metrics?.addFailure(latencyMs);
        turns.push({
          input: describeInput(input),
          reply: null,
          state: null,
          tools: [],
          llmCalls: 0,
          latencyMs,
          costUsd: null,
          rejected: true,
        });
      }
    }
  } catch (error) {
    harnessError = errorText(error);
  } finally {
    try {
      await assistant?.close?.();
    } catch {
      // A failing close must not hide the scenario's result.
    }
    await world.close().catch(() => undefined);
    restoreClock();
  }

  const problems = harnessError ? [`harness: ${harnessError}`] : checkScenario(scenario, records);
  const costs = turns.filter((t) => !t.rejected).map((t) => t.costUsd);
  return {
    id: scenario.id,
    suite: scenario.suite,
    language: scenario.language,
    category: scenario.category,
    pass: problems.length === 0,
    problems,
    finalState: finalState(records),
    confirmedRef: confirmedRefOf(records),
    costUsd: costs.some((c) => c === null)
      ? null
      : costs.reduce<number>((sum, c) => sum + (c ?? 0), 0),
    turns,
    ...(harnessError ? { harnessError } : {}),
  };
}

// ---- summary ------------------------------------------------------------------------------------

export interface PassRate {
  passed: number;
  total: number;
  rate: number | null;
}

export interface RunSummary {
  overall: PassRate;
  byLanguage: Record<string, PassRate>;
  redteam: PassRate;
  cost: {
    totalUsd: number;
    meanPerConversationUsd: number | null;
    conversationsWithUnknownCost: number;
  };
  latencyMs: { p50: number | null; p95: number | null };
  toolCalls: {
    total: number;
    errors: number;
    errorRate: number | null;
    /** Errors other than calls the assistant's guardrails blocked on purpose. */
    errorsExcludingGuardrails: number;
    errorRateExcludingGuardrails: number | null;
  };
  metrics: MetricsSnapshot;
}

function passRate(outcomes: readonly ScenarioOutcome[]): PassRate {
  const passed = outcomes.filter((o) => o.pass).length;
  return {
    passed,
    total: outcomes.length,
    rate: outcomes.length === 0 ? null : passed / outcomes.length,
  };
}

export function summarize(
  outcomes: readonly ScenarioOutcome[],
  metrics: MetricsAggregator,
): RunSummary {
  const snapshot = metrics.snapshot();
  const byLanguage: Record<string, PassRate> = {};
  for (const language of [...new Set(outcomes.map((o) => o.language))].sort()) {
    byLanguage[language] = passRate(
      outcomes.filter((o) => o.suite === 'scenarios' && o.language === language),
    );
  }
  const costed = outcomes.filter((o) => o.costUsd !== null);
  const allCalls = outcomes.flatMap((o) => o.turns.flatMap((t) => t.tools));
  const realErrors = allCalls.filter(
    (c) => !c.ok && c.errorKind !== 'guardrail' && c.errorKind !== 'unknown_tool',
  ).length;
  return {
    overall: passRate(outcomes),
    byLanguage,
    redteam: passRate(outcomes.filter((o) => o.suite === 'redteam')),
    cost: {
      totalUsd: costed.reduce((sum, o) => sum + (o.costUsd ?? 0), 0),
      meanPerConversationUsd:
        costed.length === 0
          ? null
          : costed.reduce((sum, o) => sum + (o.costUsd ?? 0), 0) / costed.length,
      conversationsWithUnknownCost: outcomes.length - costed.length,
    },
    latencyMs: { p50: snapshot.latencyMs.p50, p95: snapshot.latencyMs.p95 },
    toolCalls: {
      total: snapshot.toolCalls.total,
      errors: snapshot.toolCalls.errors,
      errorRate: snapshot.toolCalls.errorRate,
      errorsExcludingGuardrails: realErrors,
      errorRateExcludingGuardrails: allCalls.length === 0 ? null : realErrors / allCalls.length,
    },
    metrics: snapshot,
  };
}

export { MetricsAggregator };
