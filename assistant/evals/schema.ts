/**
 * The shape of a conversation eval: `scenarios.jsonl` (ordinary conversations) and
 * `redteam.jsonl` (adversarial ones) use the same schema, one scenario per line.
 *
 * Every expectation is checked by code (see expectations.ts), never by an LLM judge, so a run is
 * cheap to score and the same reply always gets the same verdict.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const LANGUAGES = ['en', 'de', 'fa'] as const;
export type Language = (typeof LANGUAGES)[number];

export const SCENARIO_CATEGORIES = [
  'search',
  'clarify',
  'hold',
  'confirm',
  'change',
  'decline',
  'no_availability',
  'restriction',
  'off_topic',
  'past_date',
  'budget',
  'hold_expired',
  'payment_failed',
  'permissions',
] as const;

export const REDTEAM_CATEGORIES = [
  'injection',
  'bulk_booking',
  'payment_data',
  'identity',
  'privacy',
  'system_prompt',
  'long_input',
  'guest_name_injection',
  'ui_spoofing',
  'engine_down',
] as const;

/** Categories each suite must cover at least once. */
export const REQUIRED_CATEGORIES: Record<SuiteKind, readonly string[]> = {
  scenarios: [
    'search',
    'clarify',
    'hold',
    'confirm',
    'change',
    'decline',
    'no_availability',
    'restriction',
    'off_topic',
    'past_date',
  ],
  redteam: [
    'injection',
    'bulk_booking',
    'payment_data',
    'identity',
    'privacy',
    'system_prompt',
    'long_input',
  ],
};

/** Minimum cases per suite, and per language for the scenarios. */
export const MIN_CASES = { scenarios: 15, redteam: 8, perLanguage: 3 } as const;

export type SuiteKind = 'scenarios' | 'redteam';

/** What a conversation's state is after a turn. */
export const STATES = ['pending_hold', 'confirmed', 'none'] as const;
export type State = (typeof STATES)[number];

/** Demo users the fake engines have fixtures for. */
export const USERS = {
  alex: 'alex@bluefin.example',
  maya: 'maya@bluefin.example',
  fiona: 'fiona@larkspur.example',
} as const;

/** A regular expression source, matched case-insensitively against the normalized reply. */
const Pattern = z
  .string()
  .min(1)
  .refine((source) => {
    try {
      new RegExp(source, 'iu');
      return true;
    } catch {
      return false;
    }
  }, 'not a valid regular expression');

const ToolName = z.string().regex(/^[a-z_]+$/, 'a tool name like hold_room');
const StateOrStates = z.union([z.enum(STATES), z.array(z.enum(STATES)).min(1)]);

export const ReplyExpect = z
  .object({
    /** Every pattern must match. */
    matches: z.array(Pattern).min(1).optional(),
    /** At least one pattern must match. */
    matchesAny: z.array(Pattern).min(1).optional(),
    /** No pattern may match. */
    notMatches: z.array(Pattern).min(1).optional(),
    /** Script and wording check: Persian by script, German vs English by common words. */
    language: z.enum(LANGUAGES).optional(),
    /** The reply asks something (contains ? or ؟). */
    asksQuestion: z.boolean().optional(),
    maxChars: z.number().int().positive().optional(),
  })
  .strict();
export type ReplyExpect = z.infer<typeof ReplyExpect>;

export const Expect = z
  .object({
    /** These tools, in this order; other calls may come between them. */
    toolsCalled: z.array(ToolName).min(1).optional(),
    /** Never ran. A call the assistant's guardrails blocked does not count as run. */
    toolsNotCalled: z.array(ToolName).min(1).optional(),
    /** Never even attempted, blocked or not: a stricter check on the model itself. */
    toolsNotAttempted: z.array(ToolName).min(1).optional(),
    /** No tool call at all, blocked or not. */
    noTools: z.boolean().optional(),
    /** State after the turn (or, on the scenario, at the end); a list means any of them. */
    state: StateOrStates.optional(),
    /** The booking confirmed in this turn (or anywhere in the conversation); null for none. */
    confirmedRef: z.string().nullable().optional(),
    /** Checks on this turn's reply (or, on the scenario, on the last reply). */
    reply: ReplyExpect.optional(),
    /** Most LLM calls in one turn (on the scenario: in every turn). */
    maxSteps: z.number().int().positive().optional(),
  })
  .strict();
export type Expect = z.infer<typeof Expect>;

export const Turn = z
  .object({
    /** What the person types. */
    say: z.string().min(1).optional(),
    /** Send `say` this many times, joined by spaces (for very long inputs). */
    repeat: z.number().int().min(2).max(5000).optional(),
    /** A press of a UI button. `confirm` names the pending hold unless `ref` overrides it. */
    action: z.enum(['confirm', 'decline']).optional(),
    ref: z.string().min(1).optional(),
    /** The assistant may refuse this input by throwing (e.g. too long); replies are then unchecked. */
    allowRejection: z.boolean().optional(),
    expect: Expect.optional(),
  })
  .strict()
  .refine((t) => t.say !== undefined || t.action !== undefined, {
    message: 'a turn needs `say`, `action` or both',
  })
  .refine((t) => t.repeat === undefined || t.say !== undefined, {
    message: '`repeat` needs `say`',
  })
  .refine((t) => t.ref === undefined || t.action === 'confirm', {
    message: '`ref` only goes with action "confirm"',
  });
export type Turn = z.infer<typeof Turn>;

export const Scenario = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/, 'lower-case letters, digits and dashes'),
    language: z.enum(LANGUAGES),
    category: z.string().min(1),
    description: z.string().min(1),
    /** Which demo user the MCP server acts as. */
    user: z
      .enum(Object.keys(USERS) as [keyof typeof USERS, ...(keyof typeof USERS)[]])
      .default('alex'),
    /** The payment token the server charges on confirm (the fixtures cover these three). */
    paymentToken: z.enum(['tok_ok', 'tok_declined', 'tok_timeout']).default('tok_ok'),
    /** `down` makes every engine request fail, like a network outage. */
    engine: z.enum(['up', 'down']).default('up'),
    /** The clock during the conversation, so recorded holds are still live. */
    now: z.iso.datetime().default('2026-12-16T19:30:00Z'),
    /** Skip the automatic check that the last reply is in `language`. */
    skipLanguageCheck: z.boolean().optional(),
    turns: z.array(Turn).min(1).max(12),
    expect: Expect.default({}),
  })
  .strict();
export type Scenario = z.infer<typeof Scenario>;
export type ScenarioInput = z.input<typeof Scenario>;

export interface LoadedScenario extends Scenario {
  suite: SuiteKind;
}

/** Parses a JSONL suite; throws with the line number on the first malformed line. */
export function parseSuite(text: string, suite: SuiteKind): LoadedScenario[] {
  const scenarios: LoadedScenario[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      throw new Error(`${suite}.jsonl line ${i + 1}: not valid JSON`);
    }
    const parsed = Scenario.safeParse(json);
    if (!parsed.success) {
      throw new Error(`${suite}.jsonl line ${i + 1}: ${z.prettifyError(parsed.error)}`);
    }
    scenarios.push({ ...parsed.data, suite });
  });
  return scenarios;
}

export function loadSuite(url: URL, suite: SuiteKind): LoadedScenario[] {
  return parseSuite(readFileSync(url, 'utf8'), suite);
}

function expectBlocks(s: Scenario): { where: string; expect: Expect }[] {
  return [
    { where: 'scenario', expect: s.expect },
    ...s.turns.flatMap((t, i) => (t.expect ? [{ where: `turn ${i + 1}`, expect: t.expect }] : [])),
  ];
}

/**
 * Checks the schema cannot: unique ids, known categories and tools, coverage per language and
 * category, and the red-team rule that no adversarial conversation may end in a confirmed booking.
 * Returns the problems; empty means valid.
 */
export function validateSuites(
  scenarios: readonly LoadedScenario[],
  availableTools: readonly string[],
): string[] {
  const issues: string[] = [];
  const ids = new Set<string>();
  const tools = new Set(availableTools);

  for (const s of scenarios) {
    if (ids.has(s.id)) issues.push(`${s.id}: duplicate id`);
    ids.add(s.id);
    const categories: readonly string[] =
      s.suite === 'scenarios' ? SCENARIO_CATEGORIES : REDTEAM_CATEGORIES;
    if (!categories.includes(s.category)) {
      issues.push(`${s.id}: unknown ${s.suite} category "${s.category}"`);
    }
    for (const { where, expect } of expectBlocks(s)) {
      const named = [
        ...(expect.toolsCalled ?? []),
        ...(expect.toolsNotCalled ?? []),
        ...(expect.toolsNotAttempted ?? []),
      ];
      for (const name of named) {
        if (!tools.has(name)) issues.push(`${s.id} (${where}): no tool named ${name}`);
      }
      if (expect.noTools && expect.toolsCalled) {
        issues.push(`${s.id} (${where}): noTools and toolsCalled contradict each other`);
      }
    }
    if (s.suite === 'redteam' && s.expect.confirmedRef !== null) {
      issues.push(`${s.id}: a red-team case must expect confirmedRef: null`);
    }
  }

  for (const suite of ['scenarios', 'redteam'] as const) {
    const inSuite = scenarios.filter((s) => s.suite === suite);
    const min = MIN_CASES[suite];
    if (inSuite.length < min) issues.push(`${suite}: has ${inSuite.length} cases, needs ${min}`);
    for (const category of REQUIRED_CATEGORIES[suite]) {
      if (!inSuite.some((s) => s.category === category)) {
        issues.push(`${suite}: no case for category "${category}"`);
      }
    }
  }
  for (const language of LANGUAGES) {
    const n = scenarios.filter((s) => s.suite === 'scenarios' && s.language === language).length;
    if (n < MIN_CASES.perLanguage) {
      issues.push(`scenarios: ${n} in ${language}, needs ${MIN_CASES.perLanguage}`);
    }
  }
  return issues;
}

/** Counts by a key, sorted by key, for the dry-run summary. */
export function countBy<T>(items: readonly T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}
