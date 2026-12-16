import { describe, expect, it } from 'vitest';

import {
  OpenAICompatibleProvider,
  parseArguments,
  type FetchLike,
} from '../../src/providers/openai-compatible.js';
import { ProviderError, type CompletionRequest } from '../../src/types.js';

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

function fakeFetch(respond: () => Response | Promise<Response>): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({
      url,
      init,
      body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>,
    });
    return Promise.resolve(respond());
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const completion = (
  message: Record<string, unknown>,
  finish = 'stop',
): Record<string, unknown> => ({
  model: 'gpt-test-2026',
  choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', ...message } }],
  usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 60 },
  },
});

const request: CompletionRequest = {
  system: 'Be brief.',
  maxTokens: 512,
  tools: [
    {
      name: 'search_availability',
      description: 'Find rooms',
      inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
    },
  ],
  messages: [
    { role: 'user', content: 'Rooms?' },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Looking.' },
        {
          type: 'tool_call',
          call: { id: 'c1', name: 'search_availability', args: { city: 'Rome' } },
        },
      ],
    },
    {
      role: 'tool',
      results: [
        { type: 'tool_result', callId: 'c1', content: 'none', isError: false },
        { type: 'tool_result', callId: 'c2', content: 'bad date', isError: true },
      ],
    },
  ],
};

describe('OpenAICompatibleProvider', () => {
  it('maps the request to Chat Completions', async () => {
    const { fetch, calls } = fakeFetch(() => json(completion({ content: 'Done.' })));
    const provider = new OpenAICompatibleProvider({
      model: 'gpt-test',
      apiKey: 'test-key',
      fetch,
    });
    await provider.complete(request);
    const call = calls[0]!;
    expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
    expect((call.init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
    expect(call.body.model).toBe('gpt-test');
    expect(call.body.max_completion_tokens).toBe(512);
    expect(call.body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'search_availability',
          description: 'Find rooms',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    ]);
    expect(call.body.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Rooms?' },
      {
        role: 'assistant',
        content: 'Looking.',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'search_availability', arguments: '{"city":"Rome"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'none' },
      { role: 'tool', tool_call_id: 'c2', content: 'Error: bad date' },
    ]);
  });

  it('uses max_tokens and no auth header for a local server', async () => {
    const { fetch, calls } = fakeFetch(() => json(completion({ content: 'hi' })));
    const provider = new OpenAICompatibleProvider({
      model: 'llama3.1',
      baseUrl: 'http://localhost:11434/v1/',
      fetch,
    });
    await provider.complete(request);
    expect(calls[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0]!.body.max_tokens).toBe(512);
    expect(calls[0]!.init.headers).not.toHaveProperty('authorization');
  });

  it('maps text, tool calls and usage back', async () => {
    const { fetch } = fakeFetch(() =>
      json(
        completion(
          {
            content: null,
            tool_calls: [
              {
                id: 'call_a',
                type: 'function',
                function: { name: 'search_availability', arguments: '{"city":"Berlin"}' },
              },
              { id: 'call_b', type: 'function', function: { name: 'x', arguments: '{oops' } },
            ],
          },
          'tool_calls',
        ),
      ),
    );
    const res = await new OpenAICompatibleProvider({ model: 'm', fetch }).complete(request);
    expect(res.text).toBe('');
    expect(res.toolCalls).toEqual([
      { id: 'call_a', name: 'search_availability', args: { city: 'Berlin' } },
      { id: 'call_b', name: 'x', args: {} },
    ]);
    expect(res.stopReason).toBe('tool_use');
    expect(res.usage).toEqual({
      inputTokens: 40,
      outputTokens: 20,
      cacheReadTokens: 60,
      cacheWriteTokens: 0,
    });
    expect(res.model).toBe('gpt-test-2026');
  });

  it.each([
    ['stop', 'end_turn'],
    ['length', 'max_tokens'],
    ['something_else', 'other'],
  ] as const)('maps finish_reason %s', async (finish, ours) => {
    const { fetch } = fakeFetch(() => json(completion({ content: 'x' }, finish)));
    const res = await new OpenAICompatibleProvider({ model: 'm', fetch }).complete(request);
    expect(res.stopReason).toBe(ours);
  });

  it.each([
    [429, true],
    [500, true],
    [503, true],
    [401, false],
    [400, false],
  ])('HTTP %i is retryable: %s', async (status, retryable) => {
    const { fetch } = fakeFetch(() => json({ error: { message: 'nope' } }, status));
    const error = await new OpenAICompatibleProvider({ model: 'm', apiKey: 'secret-key', fetch })
      .complete(request)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ retryable, status });
    expect((error as Error).message).not.toContain('secret-key');
  });

  it('a content filter stop is a non-retryable ProviderError', async () => {
    const { fetch } = fakeFetch(() => json(completion({ content: null }, 'content_filter')));
    await expect(
      new OpenAICompatibleProvider({ model: 'm', fetch }).complete(request),
    ).rejects.toMatchObject({ retryable: false });
  });

  it('a network failure is retryable', async () => {
    const fetch: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    await expect(
      new OpenAICompatibleProvider({ model: 'm', fetch }).complete(request),
    ).rejects.toMatchObject({ retryable: true });
  });

  it('times out with a retryable error', async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const error = await new OpenAICompatibleProvider({ model: 'm', fetch, timeoutMs: 20 })
      .complete(request)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ retryable: true });
    expect((error as Error).message).toContain('20 ms');
  });

  it('a caller abort is not retryable', async () => {
    const controller = new AbortController();
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        controller.abort();
      });
    await expect(
      new OpenAICompatibleProvider({ model: 'm', fetch }).complete({
        ...request,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ retryable: false });
  });

  it('rejects a body that is not Chat Completions', async () => {
    const { fetch } = fakeFetch(() => json({ hello: 'world' }));
    await expect(
      new OpenAICompatibleProvider({ model: 'm', fetch }).complete(request),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('parseArguments', () => {
  it.each([
    ['{"a":1}', { a: 1 }],
    ['', {}],
    ['not json', {}],
    ['[1,2]', {}],
    ['"text"', {}],
    ['null', {}],
  ])('%s', (raw, expected) => {
    expect(parseArguments(raw)).toEqual(expected);
  });
});
