import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';

import {
  AnthropicProvider,
  buildAnthropicRequest,
  toProviderError,
  type AnthropicMessagesClient,
} from '../../src/providers/anthropic.js';
import { assistantMessageFrom } from '../../src/providers/state.js';
import { ProviderError, type CompletionRequest, type Message } from '../../src/types.js';

function apiMessage(
  content: unknown[],
  stopReason: Anthropic.StopReason,
  extra: Record<string, unknown> = {},
): Anthropic.Message {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 120,
      output_tokens: 40,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 15,
    },
    ...extra,
  } as unknown as Anthropic.Message;
}

class FakeClient implements AnthropicMessagesClient {
  readonly bodies: Anthropic.MessageCreateParamsNonStreaming[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  constructor(private readonly reply: () => Anthropic.Message) {}
  messages = {
    create: (
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal },
    ): Promise<Anthropic.Message> => {
      this.bodies.push(structuredClone(body));
      this.signals.push(options?.signal);
      return Promise.resolve(this.reply());
    },
  };
}

const tools = [
  { name: 'search_availability', description: 'Find rooms', inputSchema: { type: 'object' } },
  { name: 'hold_room', description: 'Hold a room', inputSchema: { type: 'object' } },
];

const request = (messages: Message[]): CompletionRequest => ({
  system: 'You are a booking assistant.',
  messages,
  tools,
  maxTokens: 2048,
});

describe('AnthropicProvider request mapping', () => {
  it('sends model, effort, cached system and tools, and nothing forbidden', () => {
    const body = buildAnthropicRequest(request([{ role: 'user', content: 'hi' }]), 'm', 'low');
    expect(body.model).toBe('m');
    expect(body.max_tokens).toBe(2048);
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body.system).toEqual([
      { type: 'text', text: 'You are a booking assistant.', cache_control: { type: 'ephemeral' } },
    ]);
    expect(body.tools?.[0]).not.toHaveProperty('cache_control');
    expect(body.tools?.[1]).toMatchObject({
      name: 'hold_room',
      cache_control: { type: 'ephemeral' },
    });
    for (const key of ['tool_choice', 'thinking', 'temperature', 'top_p', 'top_k']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('omits system and tools when empty', () => {
    const body = buildAnthropicRequest(
      { system: '', messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 10 },
      'm',
      'high',
    );
    expect(body).not.toHaveProperty('system');
    expect(body).not.toHaveProperty('tools');
  });

  it('maps tool calls and results, merging same-role turns', () => {
    const body = buildAnthropicRequest(
      request([
        { role: 'user', content: 'Rooms in Berlin?' },
        {
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Checking.' },
            {
              type: 'tool_call',
              call: { id: 'tu_1', name: 'search_availability', args: { a: 1 } },
            },
          ],
        },
        {
          role: 'tool',
          results: [{ type: 'tool_result', callId: 'tu_1', content: 'boom', isError: true }],
        },
        { role: 'user', content: 'and?' },
      ]),
      'm',
      'low',
    );
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Rooms in Berlin?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'tu_1', name: 'search_availability', input: { a: 1 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'boom', is_error: true },
          { type: 'text', text: 'and?' },
        ],
      },
    ]);
  });
});

describe('AnthropicProvider responses', () => {
  it('collects text, tool calls, usage and stop reason', async () => {
    const client = new FakeClient(() =>
      apiMessage(
        [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'text', text: 'Let me ', citations: null },
          { type: 'text', text: 'look.', citations: null },
          { type: 'tool_use', id: 'tu_9', name: 'search_availability', input: { city: 'Berlin' } },
        ],
        'tool_use',
      ),
    );
    const provider = new AnthropicProvider({ client });
    expect(provider.model).toBe('claude-opus-5-5');
    expect(provider.effort).toBe('low');
    const controller = new AbortController();
    const res = await provider.complete({ ...request([]), signal: controller.signal });
    expect(client.signals[0]).toBe(controller.signal);
    expect(res.text).toBe('Let me look.');
    expect(res.toolCalls).toEqual([
      { id: 'tu_9', name: 'search_availability', args: { city: 'Berlin' } },
    ]);
    expect(res.stopReason).toBe('tool_use');
    expect(res.usage).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      cacheReadTokens: 900,
      cacheWriteTokens: 15,
    });
    expect(res.model).toBe('claude-opus-5-5');
  });

  it('replays thinking blocks unchanged on the next request', async () => {
    const content = [
      { type: 'thinking', thinking: '', signature: 'opaque-sig' },
      { type: 'tool_use', id: 'tu_1', name: 'hold_room', input: { ref: 'x' } },
    ];
    const client = new FakeClient(() => apiMessage(structuredClone(content), 'tool_use'));
    const provider = new AnthropicProvider({ client });
    const first = await provider.complete(request([{ role: 'user', content: 'Book it' }]));
    const assistant = assistantMessageFrom(first);
    expect(assistant.parts).toEqual([
      { type: 'tool_call', call: { id: 'tu_1', name: 'hold_room', args: { ref: 'x' } } },
    ]);

    await provider.complete(
      request([
        { role: 'user', content: 'Book it' },
        assistant,
        {
          role: 'tool',
          results: [{ type: 'tool_result', callId: 'tu_1', content: 'held', isError: false }],
        },
      ]),
    );
    const replayed = client.bodies[1]?.messages[1];
    expect(replayed).toEqual({ role: 'assistant', content });
    // The stored state is not mutated by mapping.
    expect(assistant.providerState?.content).toEqual(content);
  });

  it('ignores replay state written by another provider', () => {
    const body = buildAnthropicRequest(
      request([
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'hello' }],
          providerState: { provider: 'openai', model: 'x', content: [{ type: 'bogus' }] },
        } as Message,
      ]),
      'm',
      'low',
    );
    expect(body.messages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ]);
  });

  it.each([
    ['end_turn', 'end_turn'],
    ['stop_sequence', 'end_turn'],
    ['max_tokens', 'max_tokens'],
    ['model_context_window_exceeded', 'max_tokens'],
    ['pause_turn', 'other'],
  ] as const)('maps stop_reason %s to %s', async (apiReason, ours) => {
    const provider = new AnthropicProvider({
      client: new FakeClient(() => apiMessage([{ type: 'text', text: 'ok' }], apiReason)),
    });
    expect((await provider.complete(request([]))).stopReason).toBe(ours);
  });

  it('turns a refusal into a non-retryable ProviderError', async () => {
    const provider = new AnthropicProvider({
      client: new FakeClient(() =>
        apiMessage([], 'refusal', {
          stop_details: { type: 'refusal', category: 'cyber', explanation: null },
        }),
      ),
    });
    const error = await provider.complete(request([])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ retryable: false });
    expect((error as Error).message).toContain('declined');
    expect((error as Error).message).toContain('cyber');
  });
});

describe('Anthropic error mapping', () => {
  const headers = new Headers();
  const body = { type: 'error', error: { type: 'x', message: 'detail' } };
  const cases: [string, unknown, boolean, number | undefined][] = [
    ['rate limit', new Anthropic.RateLimitError(429, body, 'slow down', headers), true, 429],
    ['connection', new Anthropic.APIConnectionError({ message: 'reset' }), true, undefined],
    ['timeout', new Anthropic.APIConnectionTimeoutError(), true, undefined],
    ['overloaded', new Anthropic.InternalServerError(529, body, 'overloaded', headers), true, 529],
    ['server', new Anthropic.InternalServerError(500, body, 'oops', headers), true, 500],
    ['auth', new Anthropic.AuthenticationError(401, body, 'bad key', headers), false, 401],
    ['bad request', new Anthropic.BadRequestError(400, body, 'invalid', headers), false, 400],
    ['not found', new Anthropic.NotFoundError(404, body, 'no model', headers), false, 404],
    ['abort', new Anthropic.APIUserAbortError(), false, undefined],
    ['unknown', new Error('weird'), false, undefined],
  ];

  it.each(cases)('%s', (_label, input, retryable, status) => {
    const error = toProviderError(input);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.retryable).toBe(retryable);
    expect(error.status).toBe(status);
    expect(error.cause).toBe(input);
  });

  it('tells the operator to set ANTHROPIC_API_KEY on 401 without echoing a key', async () => {
    const provider = new AnthropicProvider({
      client: {
        messages: {
          create: () =>
            Promise.reject(
              new Anthropic.AuthenticationError(401, body, 'invalid x-api-key', headers),
            ),
        },
      },
    });
    const error = await provider.complete(request([])).catch((e: unknown) => e);
    expect((error as Error).message).toContain('ANTHROPIC_API_KEY');
    expect((error as Error).message).not.toMatch(/sk-ant/);
  });
});
