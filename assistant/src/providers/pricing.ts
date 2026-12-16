import type { Usage } from '../types.js';

/** USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes. */
  cacheWrite: number;
}

export interface PriceTier {
  /** The tier applies to prompts above this many tokens (input + cache read + cache write). */
  aboveTokens: number;
  price: ModelPrice;
}

export interface PriceEntry {
  base: ModelPrice;
  tiers?: PriceTier[];
}

/**
 * Anthropic first-party API prices as of 2026-12-16. Prices change: check
 * https://platform.claude.com/docs/en/about-claude/pricing before relying on these numbers.
 * Bedrock and Vertex AI bill differently and are not covered.
 */
export const PRICES: Readonly<Record<string, PriceEntry>> = {
  'claude-opus-5-5': { base: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
  'claude-sonnet-5-5': { base: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
  'claude-haiku-5-5': {
    base: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    // Long prompts are billed at 5x. Cache rates above the threshold are assumed to scale the
    // same way (published: input 0.50, output 2.50).
    tiers: [
      {
        aboveTokens: 100_000,
        price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
      },
    ],
  },
};

export type PriceEnv = Readonly<Record<string, string | undefined>>;

/**
 * Operator-supplied price for models not in the table (e.g. an OpenAI-compatible model):
 * LLM_PRICE_INPUT_PER_MTOK and LLM_PRICE_OUTPUT_PER_MTOK, both required; cache reads and writes
 * are billed at the input price. Null when unset or not valid non-negative numbers.
 */
export function priceFromEnv(env: PriceEnv): ModelPrice | null {
  const input = parsePrice(env.LLM_PRICE_INPUT_PER_MTOK);
  const output = parsePrice(env.LLM_PRICE_OUTPUT_PER_MTOK);
  if (input === null || output === null) return null;
  return { input, output, cacheRead: input, cacheWrite: input };
}

function parsePrice(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The price that applies to this model and prompt size, or null if unknown. */
export function priceFor(
  model: string,
  usage: Usage,
  env: PriceEnv = process.env,
): ModelPrice | null {
  const entry = PRICES[model];
  if (entry === undefined) return priceFromEnv(env);
  const promptTokens =
    usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  let price = entry.base;
  for (const tier of entry.tiers ?? []) {
    if (promptTokens > tier.aboveTokens) price = tier.price;
  }
  return price;
}

/** Cost of one call in USD, or null when the model has no known price (never a guess). */
export function costUsd(model: string, usage: Usage, env: PriceEnv = process.env): number | null {
  const price = priceFor(model, usage, env);
  if (price === null) return null;
  const micro =
    usage.inputTokens * price.input +
    usage.outputTokens * price.output +
    (usage.cacheReadTokens ?? 0) * price.cacheRead +
    (usage.cacheWriteTokens ?? 0) * price.cacheWrite;
  return micro / 1_000_000;
}
