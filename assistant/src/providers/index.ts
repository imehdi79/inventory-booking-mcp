import { z } from 'zod';

import type { LlmProvider } from '../types.js';
import {
  ANTHROPIC_DEFAULT_EFFORT,
  ANTHROPIC_DEFAULT_MODEL,
  AnthropicProvider,
  type AnthropicMessagesClient,
} from './anthropic.js';
import {
  OPENAI_DEFAULT_BASE_URL,
  OpenAICompatibleProvider,
  type FetchLike,
} from './openai-compatible.js';
import { ScriptedProvider, scriptedText, type Script } from './scripted.js';

export {
  AnthropicProvider,
  ANTHROPIC_DEFAULT_EFFORT,
  ANTHROPIC_DEFAULT_MODEL,
  type AnthropicEffort,
  type AnthropicMessagesClient,
  type AnthropicProviderOptions,
} from './anthropic.js';
export {
  OpenAICompatibleProvider,
  OPENAI_DEFAULT_BASE_URL,
  type FetchLike,
  type OpenAICompatibleProviderOptions,
} from './openai-compatible.js';
export {
  ScriptedProvider,
  scriptedText,
  scriptedToolCalls,
  type RecordedRequest,
  type Script,
  type ScriptStep,
} from './scripted.js';
export { costUsd, priceFor, priceFromEnv, PRICES, type ModelPrice } from './pricing.js';
export {
  assistantMessageFrom,
  providerStateOf,
  type AssistantMessageWithState,
  type CompletionResponseWithState,
  type ProviderState,
} from './state.js';

const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const envSchema = z.object({
  LLM_PROVIDER: z.preprocess(
    blankToUndefined,
    z.enum(['anthropic', 'openai', 'scripted']).default('anthropic'),
  ),
  LLM_MODEL: z.preprocess(blankToUndefined, z.string().trim().min(1).optional()),
  LLM_EFFORT: z.preprocess(
    blankToUndefined,
    z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default(ANTHROPIC_DEFAULT_EFFORT),
  ),
  OPENAI_BASE_URL: z.preprocess(
    blankToUndefined,
    z.url({ protocol: /^https?$/ }).default(OPENAI_DEFAULT_BASE_URL),
  ),
});

const HINTS: Record<string, string> = {
  LLM_PROVIDER: 'must be one of anthropic, openai, scripted',
  LLM_MODEL: 'must be a model id',
  LLM_EFFORT: 'must be one of low, medium, high, xhigh, max',
  OPENAI_BASE_URL: 'must be an http(s) URL such as https://api.openai.com/v1',
};

export type ProviderEnv = Readonly<Record<string, string | undefined>>;

/** Injected dependencies, for tests and the offline demo. */
export interface ProviderDeps {
  anthropicClient?: AnthropicMessagesClient;
  fetch?: FetchLike;
  /** Script for LLM_PROVIDER=scripted. Default: a fixed text reply on every call. */
  script?: Script;
}

export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderConfigError';
  }
}

/**
 * Builds the provider from the environment: LLM_PROVIDER, LLM_MODEL, LLM_EFFORT (Claude only),
 * OPENAI_BASE_URL and OPENAI_API_KEY. Errors name the variable and what it must be; they never
 * repeat a value, so a key pasted into the wrong variable is not echoed.
 */
export function createProvider(
  env: ProviderEnv = process.env,
  deps: ProviderDeps = {},
): LlmProvider {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = [
      ...new Set(
        parsed.error.issues.map((issue) => {
          const key = String(issue.path[0] ?? 'environment');
          return `${key} ${HINTS[key] ?? 'is invalid'}`;
        }),
      ),
    ];
    throw new ProviderConfigError(`Invalid LLM configuration: ${problems.join('; ')}.`);
  }
  const config = parsed.data;

  switch (config.LLM_PROVIDER) {
    case 'anthropic':
      return new AnthropicProvider({
        model: config.LLM_MODEL ?? ANTHROPIC_DEFAULT_MODEL,
        effort: config.LLM_EFFORT,
        client: deps.anthropicClient,
      });
    case 'openai': {
      if (config.LLM_MODEL === undefined) {
        throw new ProviderConfigError(
          'Invalid LLM configuration: LLM_MODEL is required when LLM_PROVIDER=openai ' +
            '(for example gpt-4.1-mini, or llama3.1 on Ollama).',
        );
      }
      const apiKey = env.OPENAI_API_KEY?.trim();
      return new OpenAICompatibleProvider({
        model: config.LLM_MODEL,
        baseUrl: config.OPENAI_BASE_URL,
        apiKey: apiKey === '' ? undefined : apiKey,
        fetch: deps.fetch,
      });
    }
    case 'scripted':
      return new ScriptedProvider(
        deps.script ??
          (() =>
            scriptedText(
              'This is the scripted demo model. Set LLM_PROVIDER=anthropic for real answers.',
            )),
        { model: config.LLM_MODEL ?? 'scripted' },
      );
  }
}
