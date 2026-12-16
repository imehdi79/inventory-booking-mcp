import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';

import {
  AnthropicProvider,
  createProvider,
  OpenAICompatibleProvider,
  ProviderConfigError,
  ScriptedProvider,
  scriptedText,
  scriptedToolCalls,
  type AnthropicMessagesClient,
} from '../../src/providers/index.js';
import { costUsd } from '../../src/providers/pricing.js';
import { ProviderError, type CompletionRequest } from '../../src/types.js';

const request: CompletionRequest = {
  system: 's',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  maxTokens: 100,
};

describe('ScriptedProvider', () => {
  it('replays a list in order, records requests and fails when it runs out', async () => {
    const provider = new ScriptedProvider([
      scriptedToolCalls([{ name: 'search_availability', args: { city: 'Rome' } }], 'One moment.'),
      scriptedText('Two rooms are free.'),
    ]);
    expect(provider.remaining).toBe(2);
    const first = await provider.complete(request);
    expect(first.toolCalls).toEqual([
      { id: 'call_1', name: 'search_availability', args: { city: 'Rome' } },
    ]);
    expect(first.stopReason).toBe('tool_use');
    expect((await provider.complete(request)).text).toBe('Two rooms are free.');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]).toEqual(request);
    expect(provider.remaining).toBe(0);
    await expect(provider.complete(request)).rejects.toBeInstanceOf(ProviderError);
  });

  it('records a copy, not the caller’s array', async () => {
    const provider = new ScriptedProvider([scriptedText('ok')]);
    const messages = [...request.messages];
    await provider.complete({ ...request, messages });
    messages.push({ role: 'user', content: 'later' });
    expect(provider.requests[0]?.messages).toHaveLength(1);
  });

  it('throws scripted errors and calls function steps', async () => {
    const provider = new ScriptedProvider([
      new ProviderError('overloaded', true, 529),
      (req, index) => scriptedText(`${index}:${req.messages.length}`),
    ]);
    await expect(provider.complete(request)).rejects.toMatchObject({ retryable: true });
    expect((await provider.complete(request)).text).toBe('1:1');
  });

  it('accepts a function script', async () => {
    const provider = new ScriptedProvider((_req, index) => scriptedText(`reply ${index}`), {
      model: 'demo',
    });
    expect(provider.model).toBe('demo');
    expect((await provider.complete(request)).text).toBe('reply 0');
    expect((await provider.complete(request)).text).toBe('reply 1');
    expect(provider.remaining).toBe(Infinity);
  });
});

describe('costUsd', () => {
  const noEnv = {};

  it('prices Opus 5.5 with cache reads and writes', () => {
    const cost = costUsd(
      'claude-opus-5-5',
      {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      },
      noEnv,
    );
    expect(cost).toBeCloseTo(4 + 20 + 0.2 + 5, 10);
  });

  it('prices Sonnet 5.5', () => {
    expect(
      costUsd('claude-sonnet-5-5', { inputTokens: 500_000, outputTokens: 100_000 }, noEnv),
    ).toBeCloseTo(1 + 1, 10);
  });

  it('uses the Haiku 5.5 long-prompt tier above 100K prompt tokens', () => {
    const at = costUsd('claude-haiku-5-5', { inputTokens: 100_000, outputTokens: 1000 }, noEnv);
    expect(at).toBeCloseTo(0.01 + 0.0005, 10);
    const above = costUsd(
      'claude-haiku-5-5',
      { inputTokens: 60_000, outputTokens: 1000, cacheReadTokens: 50_000 },
      noEnv,
    );
    expect(above).toBeCloseTo(0.06 * 0.5 + 0.001 * 2.5 + 0.05 * 0.05, 10);
  });

  it('returns null for an unknown model, never a guess', () => {
    expect(costUsd('gpt-test', { inputTokens: 10, outputTokens: 10 }, noEnv)).toBeNull();
  });

  it('uses operator prices from the environment for unknown models only', () => {
    const env = { LLM_PRICE_INPUT_PER_MTOK: '1', LLM_PRICE_OUTPUT_PER_MTOK: '3' };
    expect(
      costUsd(
        'gpt-test',
        { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 },
        env,
      ),
    ).toBeCloseTo(1 + 3 + 1, 10);
    expect(costUsd('claude-opus-5-5', { inputTokens: 1_000_000, outputTokens: 0 }, env)).toBe(4);
    expect(
      costUsd('gpt-test', { inputTokens: 1, outputTokens: 1 }, { LLM_PRICE_INPUT_PER_MTOK: '1' }),
    ).toBeNull();
    expect(
      costUsd(
        'gpt-test',
        { inputTokens: 1, outputTokens: 1 },
        { LLM_PRICE_INPUT_PER_MTOK: 'cheap', LLM_PRICE_OUTPUT_PER_MTOK: '1' },
      ),
    ).toBeNull();
  });
});

describe('createProvider', () => {
  const client: AnthropicMessagesClient = {
    messages: { create: () => Promise.reject(new Error('not called')) },
  };

  it('defaults to Anthropic, Opus 5.5, low effort', () => {
    const provider = createProvider({}, { anthropicClient: client });
    expect(provider).toBeInstanceOf(AnthropicProvider);
    expect(provider.model).toBe('claude-opus-5-5');
    expect((provider as AnthropicProvider).effort).toBe('low');
  });

  it('reads model and effort', () => {
    const provider = createProvider(
      { LLM_PROVIDER: 'anthropic', LLM_MODEL: 'claude-sonnet-5-5', LLM_EFFORT: 'medium' },
      { anthropicClient: client },
    );
    expect(provider.model).toBe('claude-sonnet-5-5');
    expect((provider as AnthropicProvider).effort).toBe('medium');
  });

  it('builds an OpenAI-compatible provider and requires a model', () => {
    const provider = createProvider({
      LLM_PROVIDER: 'openai',
      LLM_MODEL: 'llama3.1',
      OPENAI_BASE_URL: 'http://localhost:11434/v1',
    });
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(provider.model).toBe('llama3.1');
    expect(() => createProvider({ LLM_PROVIDER: 'openai' })).toThrow(/LLM_MODEL is required/);
  });

  it('builds a scripted provider for the offline demo', async () => {
    const provider = createProvider({ LLM_PROVIDER: 'scripted', LLM_MODEL: '' });
    expect(provider).toBeInstanceOf(ScriptedProvider);
    expect((await provider.complete(request)).text).toContain('scripted');
  });

  it('names the bad variables without echoing their values', () => {
    let error: unknown;
    try {
      createProvider({
        LLM_PROVIDER: 'sk-ant-secret',
        LLM_EFFORT: 'turbo',
        OPENAI_BASE_URL: 'ftp://x',
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ProviderConfigError);
    const message = (error as Error).message;
    expect(message).toContain('LLM_PROVIDER must be one of anthropic, openai, scripted');
    expect(message).toContain('LLM_EFFORT must be one of low, medium, high, xhigh, max');
    expect(message).toContain('OPENAI_BASE_URL must be an http(s) URL');
    expect(message).not.toContain('sk-ant-secret');
  });

  it('wires an injected Anthropic client', async () => {
    const provider = createProvider(
      {},
      {
        anthropicClient: {
          messages: {
            create: () =>
              Promise.reject(new Anthropic.RateLimitError(429, undefined, 'slow', new Headers())),
          },
        },
      },
    );
    await expect(provider.complete(request)).rejects.toMatchObject({ retryable: true });
  });
});
