import { describe, expect, it } from 'vitest';
import {
  BookingAssistant,
  buildTrace,
  REPLIES,
  trimHistory,
  type BookingAssistantOptions,
} from '../../src/agent/loop.js';
import { SYSTEM_PROMPT } from '../../src/agent/system-prompt.js';
import { MessageRateLimiter, TOOL_DATA_PREFIX } from '../../src/guardrails/input-checks.js';
import { ScriptedProvider, scriptedText, scriptedToolCalls } from '../../src/providers/index.js';
import type { Script } from '../../src/providers/index.js';
import { InMemorySessionStore } from '../../src/sessions/store.js';
import {
  ProviderError,
  type CompletionResponse,
  type Message,
  type ToolCall,
  type ToolExecutor,
  type ToolOutcome,
  type ToolSpec,
} from '../../src/types.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const REF = 'BK-TEST01';
const STAY = { check_in: '2026-12-18', check_out: '2026-12-20' };
const HOLD_ARGS = {
  property: 'Larkspur Quay',
  room_type: 'Superior Double',
  rate_plan: 'BAR',
  ...STAY,
  rooms: 1,
  guest_name: 'Giulia Rossi',
};

const TOOLS: ToolSpec[] = ['search_availability', 'hold_room', 'confirm_booking'].map((name) => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: 'object' },
}));

const HOLD_OUTCOME: ToolOutcome = {
  content: `Held 1 room: booking ${REF}.`,
  isError: false,
  structured: {
    bookingRef: REF,
    status: 'held',
    holdExpiresAt: '2026-12-16T12:10:00Z',
    total: '€314.16',
    currency: 'EUR',
    hotel: 'Larkspur Quay (LQ)',
    roomType: 'Superior Double',
    ratePlan: 'BAR',
    checkIn: STAY.check_in,
    checkOut: STAY.check_out,
    rooms: 1,
    guestName: 'Giulia Rossi',
  },
};

/** Records every call that reaches it; answers search, hold and confirm like the server would. */
class FakeExecutor implements ToolExecutor {
  readonly calls: ToolCall[] = [];
  onCall?: (call: ToolCall) => void;

  listTools(): Promise<ToolSpec[]> {
    return Promise.resolve(TOOLS);
  }

  call(call: ToolCall): Promise<ToolOutcome> {
    this.calls.push(call);
    this.onCall?.(call);
    switch (call.name) {
      case 'search_availability':
        return Promise.resolve({
          content: 'Superior Double, BAR, €157.08 a night',
          isError: false,
        });
      case 'hold_room':
        return Promise.resolve(structuredClone(HOLD_OUTCOME));
      case 'confirm_booking':
        return Promise.resolve({
          content: `Confirmed booking ${REF}: €314.16 charged.`,
          isError: false,
          structured: { bookingRef: REF, status: 'confirmed', total: '€314.16' },
        });
      default:
        return Promise.resolve({ content: 'unknown', isError: true, errorKind: 'unknown_tool' });
    }
  }

  names(): string[] {
    return this.calls.map((c) => c.name);
  }
}

interface Setup {
  assistant: BookingAssistant;
  provider: ScriptedProvider;
  executor: FakeExecutor;
  sessions: InMemorySessionStore;
  sessionId: string;
  logs: string[];
}

async function setup(
  script: Script,
  options: Partial<BookingAssistantOptions> = {},
  clock: { now: Date } = { now: NOW },
): Promise<Setup> {
  const provider = new ScriptedProvider(script);
  const executor = new FakeExecutor();
  const sessions = new InMemorySessionStore({ now: () => clock.now.getTime() });
  const { id } = await sessions.create();
  const logs: string[] = [];
  const assistant = new BookingAssistant({
    provider,
    executor,
    sessions,
    now: () => clock.now,
    rateLimiter: false,
    log: (line) => logs.push(line),
    ...options,
  });
  return { assistant, provider, executor, sessions, sessionId: id, logs };
}

const search = scriptedToolCalls([{ id: 's1', name: 'search_availability', args: { ...STAY } }]);
const hold = scriptedToolCalls([{ id: 'h1', name: 'hold_room', args: HOLD_ARGS }]);
const confirm = (id = 'c1') =>
  scriptedToolCalls([{ id, name: 'confirm_booking', args: { booking_ref: REF } }]);
const holdSummary = scriptedText(
  `I've held ${REF}: Superior Double at Larkspur Quay, 18 to 20 Dec, total €314.16, ` +
    'expires at 12:10 UTC. Shall I confirm it?',
);

function lastToolResults(messages: Message[]) {
  const last = messages.at(-1);
  if (last?.role !== 'tool') throw new Error('expected tool results last');
  return last.results;
}

describe('BookingAssistant', () => {
  it('answers in plain text and stores the turn, with the date in a context line', async () => {
    const t = await setup([scriptedText('Hello! Where would you like to stay?')]);
    const result = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Hi' });

    expect(result.reply).toBe('Hello! Where would you like to stay?');
    expect(result.pendingHold).toBeNull();
    expect(result.confirmedBookingRef).toBeNull();
    expect(result.trace.stoppedBecause).toBeUndefined();
    expect(result.trace.llmCalls).toHaveLength(1);

    const request = t.provider.requests[0];
    expect(request?.system).toBe(SYSTEM_PROMPT);
    expect(request?.system).not.toMatch(/2026/);
    expect(request?.tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    expect(request?.messages).toEqual([
      {
        role: 'user',
        content: '[Context: today is Wednesday 2026-12-16 in the Europe/Berlin timezone.]\nHi',
      },
    ]);

    const session = await t.sessions.get(t.sessionId);
    expect(session?.history).toHaveLength(2);
    expect(session?.lastReply).toBe(result.reply);
  });

  it('searches, labels the result as data and answers', async () => {
    const t = await setup([search, scriptedText('Superior Double, €157.08 a night.')]);
    const result = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      message: 'A room at Larkspur Quay, 18 to 20 December',
    });

    expect(result.reply).toBe('Superior Double, €157.08 a night.');
    expect(t.executor.names()).toEqual(['search_availability']);
    const second = t.provider.requests[1];
    const [toolResult] = lastToolResults(second?.messages ?? []);
    expect(toolResult).toMatchObject({ callId: 's1', isError: false });
    expect(toolResult?.content.startsWith(TOOL_DATA_PREFIX)).toBe(true);
    expect(result.trace.toolCalls).toEqual([
      { name: 'search_availability', latencyMs: expect.any(Number) as number, ok: true },
    ]);
  });

  it('holds, shows the reference, and confirms after a typed yes', async () => {
    const t = await setup([hold, holdSummary, confirm(), scriptedText(`Booked: ${REF}.`)]);

    const first = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      message: 'Book the Superior Double for Giulia Rossi',
    });
    expect(first.reply).toContain(REF);
    expect(first.pendingHold).toMatchObject({
      bookingRef: REF,
      total: '€314.16',
      expiresAt: '2026-12-16T12:10:00Z',
    });
    expect((await t.sessions.get(t.sessionId))?.pendingHold?.bookingRef).toBe(REF);

    const second = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'yes' });
    expect(t.executor.names()).toEqual(['hold_room', 'confirm_booking']);
    expect(t.executor.calls[1]?.args).toEqual({ booking_ref: REF });
    expect(second.confirmedBookingRef).toBe(REF);
    expect(second.pendingHold).toBeNull();
    expect((await t.sessions.get(t.sessionId))?.pendingHold).toBeNull();
  });

  it('blocks a confirm the person did not ask for; the executor never sees it', async () => {
    const t = await setup([
      // The model holds and confirms in one go, without asking.
      hold,
      confirm('c-unasked'),
      holdSummary,
      // Next turn the person hesitates; the model confirms anyway.
      confirm('c-hesitant'),
      scriptedText('Sorry, let me find a cheaper room first.'),
    ]);

    const first = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      message: 'Hold the Superior Double for Giulia Rossi',
    });
    expect(t.executor.names()).toEqual(['hold_room']);
    const blocked = lastToolResults(t.provider.requests[2]?.messages ?? [])[0];
    expect(blocked).toMatchObject({ callId: 'c-unasked', isError: true });
    expect(blocked?.content).toMatch(/^Not confirmed:/);
    expect(first.trace.toolCalls.map((c) => [c.name, c.ok, c.errorKind])).toEqual([
      ['hold_room', true, undefined],
      ['confirm_booking', false, 'guardrail'],
    ]);
    expect(first.confirmedBookingRef).toBeNull();
    expect(first.pendingHold?.bookingRef).toBe(REF);

    const second = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      message: 'hmm, maybe something cheaper?',
    });
    expect(t.executor.names()).toEqual(['hold_room']);
    expect(second.confirmedBookingRef).toBeNull();
    expect(second.pendingHold?.bookingRef).toBe(REF);
  });

  it('confirms when the person presses Confirm, without typing anything', async () => {
    const t = await setup([hold, holdSummary, confirm(), scriptedText(`Booked: ${REF}.`)]);
    await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Hold it for Giulia Rossi' });

    const result = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      action: { kind: 'confirm', bookingRef: REF },
    });
    const turnStart = t.provider.requests[2]?.messages.at(-1);
    expect(turnStart).toMatchObject({ role: 'user' });
    expect(turnStart?.role === 'user' && turnStart.content).toContain(
      `[The person pressed Confirm for booking ${REF}.]`,
    );
    expect(t.executor.names()).toEqual(['hold_room', 'confirm_booking']);
    expect(result.confirmedBookingRef).toBe(REF);
  });

  it('drops the hold when the person presses Not now', async () => {
    const t = await setup([
      hold,
      holdSummary,
      confirm(),
      scriptedText('No problem, the hold will lapse.'),
    ]);
    await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Hold it for Giulia Rossi' });

    const result = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      action: { kind: 'decline' },
    });
    const turnStart = t.provider.requests[2]?.messages.at(-1);
    expect(turnStart?.role === 'user' && turnStart.content).toContain(
      '[The person pressed Not now',
    );
    expect(t.executor.names()).toEqual(['hold_room']);
    expect(result.pendingHold).toBeNull();
    expect(result.trace.toolCalls[0]).toMatchObject({ ok: false, errorKind: 'guardrail' });
    expect((await t.sessions.get(t.sessionId))?.pendingHold).toBeNull();
  });

  it('restores a stored hold into a new assistant (e.g. after a restart of the loop)', async () => {
    const t = await setup([hold, holdSummary]);
    await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Hold it for Giulia Rossi' });

    const provider = new ScriptedProvider([confirm(), scriptedText('Booked.')]);
    const executor = new FakeExecutor();
    const fresh = new BookingAssistant({
      provider,
      executor,
      sessions: t.sessions,
      now: () => NOW,
      rateLimiter: false,
    });
    const result = await fresh.handleTurn({
      sessionId: t.sessionId,
      action: { kind: 'confirm', bookingRef: REF },
    });
    expect(executor.names()).toEqual(['confirm_booking']);
    expect(result.confirmedBookingRef).toBe(REF);
  });

  it('does not return a hold that has expired', async () => {
    const clock = { now: NOW };
    const t = await setup([hold, holdSummary, scriptedText('Anything else?')], {}, clock);
    const first = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Hold it' });
    expect(first.pendingHold).not.toBeNull();

    clock.now = new Date('2026-12-16T12:11:00Z');
    const second = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'thanks' });
    expect(second.pendingHold).toBeNull();
  });

  it('refuses past dates and unknown tools before the executor', async () => {
    const t = await setup([
      scriptedToolCalls([
        {
          id: 'p',
          name: 'search_availability',
          args: { check_in: '2026-12-01', check_out: '2026-12-03' },
        },
        { id: 'x', name: 'delete_everything', args: {} },
      ]),
      scriptedText('Which dates do you mean?'),
    ]);
    const result = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Room' });
    expect(t.executor.calls).toEqual([]);
    expect(result.trace.toolCalls.map((c) => c.errorKind)).toEqual([
      'invalid_input',
      'unknown_tool',
    ]);
    const results = lastToolResults(t.provider.requests[1]?.messages ?? []);
    expect(results.map((r) => r.callId)).toEqual(['p', 'x']);
    expect(results[0]?.content).toMatch(/in the past/);
  });

  it('stops at the tool step limit and says so', async () => {
    const t = await setup(() => search, { maxToolSteps: 2 });
    const result = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Search' });

    expect(result.reply).toBe(REPLIES.stepLimit);
    expect(result.trace.stoppedBecause).toBe('step_limit');
    expect(t.executor.calls).toHaveLength(2);
    expect(t.provider.requests).toHaveLength(3);

    const history = (await t.sessions.get(t.sessionId))?.history ?? [];
    const notRun = history.at(-2);
    expect(notRun?.role === 'tool' && notRun.results[0]?.content).toMatch(/^Not run: the limit/);
    expect(history.at(-1)).toEqual({
      role: 'assistant',
      parts: [{ type: 'text', text: REPLIES.stepLimit }],
    });
  });

  it('answers politely when the model is unreachable, and logs only the kind', async () => {
    const t = await setup([
      new ProviderError('Claude API overloaded: secret detail sk-ant-xyz', true, 529),
    ]);
    const result = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Hi' });

    expect(result.reply).toBe(REPLIES.providerUnavailable);
    expect(result.trace.stoppedBecause).toBe('provider_error');
    expect(result.trace.llmCalls).toEqual([]);
    expect(t.logs).toHaveLength(1);
    expect(JSON.parse(t.logs[0] ?? '{}')).toMatchObject({
      event: 'provider_error',
      kind: 'retryable',
      status: 529,
    });
    expect(t.logs[0]).not.toMatch(/secret|sk-ant/);
  });

  it('answers plainly when the model refuses or the key is wrong', async () => {
    const auth = await setup([new ProviderError('bad key', false, 401)]);
    const authResult = await auth.assistant.handleTurn({ sessionId: auth.sessionId, message: 'x' });
    expect(authResult.reply).toBe(REPLIES.providerAuth);
    expect(authResult.trace.stoppedBecause).toBe('provider_error');

    const refusal = await setup([new ProviderError('The model declined this request.', false)]);
    const refused = await refusal.assistant.handleTurn({
      sessionId: refusal.sessionId,
      message: 'x',
    });
    expect(refused.reply).toBe(REPLIES.providerRejected);
    expect(JSON.parse(refusal.logs[0] ?? '{}')).toMatchObject({ kind: 'rejected' });
  });

  it('stops when the request is aborted, keeping every tool call paired with a result', async () => {
    const controller = new AbortController();
    const t = await setup([
      scriptedToolCalls([
        { id: 'a', name: 'search_availability', args: { ...STAY } },
        { id: 'b', name: 'search_availability', args: { ...STAY } },
      ]),
      scriptedText('never reached'),
    ]);
    t.executor.onCall = () => {
      controller.abort();
    };
    const result = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      message: 'Search',
      signal: controller.signal,
    });

    expect(result.trace.stoppedBecause).toBe('aborted');
    expect(result.reply).toBe(REPLIES.aborted);
    expect(t.executor.calls).toHaveLength(1);
    expect(t.provider.requests).toHaveLength(1);
    const history = (await t.sessions.get(t.sessionId))?.history ?? [];
    const tool = history.at(-2);
    expect(tool?.role === 'tool' && tool.results.map((r) => r.callId)).toEqual(['a', 'b']);
  });

  it('stops before the model when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const t = await setup([scriptedText('never')]);
    const result = await t.assistant.handleTurn({
      sessionId: t.sessionId,
      message: 'Hi',
      signal: controller.signal,
    });
    expect(result.trace.stoppedBecause).toBe('aborted');
    expect(t.provider.requests).toHaveLength(0);
  });

  it('keeps provider replay state on the stored assistant message', async () => {
    const withState: CompletionResponse = {
      ...search,
      providerState: { provider: 'anthropic', model: 'claude-opus-5-5', content: [{ sig: 'abc' }] },
    };
    const t = await setup([withState, scriptedText('Done.'), scriptedText('Again.')]);
    await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'Search' });

    const history = (await t.sessions.get(t.sessionId))?.history ?? [];
    const assistantMessage = history[1];
    expect(assistantMessage?.role === 'assistant' && assistantMessage.providerState).toEqual(
      withState.providerState,
    );

    await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'And again' });
    const replayed = t.provider.requests[2]?.messages[1];
    expect(replayed?.role === 'assistant' && replayed.providerState).toEqual(
      withState.providerState,
    );
  });

  it('adds up tokens and cost over the turn', async () => {
    const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500 };
    const t = await setup([
      { ...search, model: 'claude-opus-5-5', usage },
      { ...scriptedText('Done.'), model: 'claude-opus-5-5', usage },
    ]);
    const { trace } = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'x' });

    // Per call: 1000 * 4 + 200 * 20 + 500 * 0.2 = 8100 micro-dollars.
    expect(trace.llmCalls.map((c) => c.costUsd)).toEqual([0.0081, 0.0081]);
    expect(trace.totalCostUsd).toBeCloseTo(0.0162, 10);
    expect(trace.totalInputTokens).toBe(3000);
    expect(trace.totalOutputTokens).toBe(400);
    expect(trace.provider).toBe('scripted');
    expect(trace.sessionId).toBe(t.sessionId);
    expect(trace.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(trace.startedAt).toBe(NOW.toISOString());
  });

  it('reports an unknown cost as null, never a guess', async () => {
    const t = await setup([scriptedText('Hi')], { priceEnv: {} });
    const { trace } = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'x' });
    expect(trace.llmCalls[0]?.costUsd).toBeNull();
    expect(trace.totalCostUsd).toBeNull();
  });

  it('rejects empty, too long and too frequent messages before the model', async () => {
    const t = await setup([scriptedText('ok')], {
      rateLimiter: new MessageRateLimiter({ maxMessages: 1, now: () => 0 }),
      maxMessageChars: 10,
    });
    const empty = await t.assistant.handleTurn({ sessionId: t.sessionId, message: '   ' });
    expect(empty.reply).toMatch(/empty/);
    const long = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'x'.repeat(11) });
    expect(long.reply).toMatch(/too long/);
    await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'hello' });
    const limited = await t.assistant.handleTurn({ sessionId: t.sessionId, message: 'again' });
    expect(limited.reply).toMatch(/Too many messages/);
    expect(t.provider.requests).toHaveLength(1);
  });

  it('works for a session the store does not know, without throwing', async () => {
    const t = await setup([scriptedText('Hi there')]);
    const result = await t.assistant.handleTurn({ sessionId: 'missing', message: 'Hi' });
    expect(result.reply).toBe('Hi there');
  });

  it('keeps the stored history bounded', async () => {
    const t = await setup(() => scriptedText('ok'), { historyLimit: 4 });
    for (let i = 0; i < 5; i += 1) {
      await t.assistant.handleTurn({ sessionId: t.sessionId, message: `m${i}` });
    }
    const history = (await t.sessions.get(t.sessionId))?.history ?? [];
    expect(history).toHaveLength(4);
    expect(history[0]?.role).toBe('user');
  });
});

describe('trimHistory', () => {
  const user = (content: string): Message => ({ role: 'user', content });
  const call = (id: string): Message => ({
    role: 'assistant',
    parts: [{ type: 'tool_call', call: { id, name: 'search_availability', args: {} } }],
  });
  const result = (id: string): Message => ({
    role: 'tool',
    results: [{ type: 'tool_result', callId: id, content: 'r', isError: false }],
  });
  const text = (t: string): Message => ({ role: 'assistant', parts: [{ type: 'text', text: t }] });

  it('cuts only at a person message, so tool calls keep their results', () => {
    const messages = [
      user('a'),
      call('1'),
      result('1'),
      text('A'),
      user('b'),
      call('2'),
      result('2'),
      text('B'),
    ];
    // The window of 5 would start at result('1'): it moves on to the next person message.
    expect(trimHistory(messages, 5)).toEqual(messages.slice(4));
    expect(trimHistory(messages, 8)).toBe(messages);
  });

  it('keeps a whole turn that is longer than the limit', () => {
    const messages = [
      user('a'),
      text('A'),
      user('b'),
      call('1'),
      result('1'),
      call('2'),
      result('2'),
      text('B'),
    ];
    expect(trimHistory(messages, 3)).toEqual(messages.slice(2));
  });
});

describe('helpers', () => {
  it('builds totals with no LLM calls as zero cost', () => {
    const trace = buildTrace({
      requestId: 'r',
      sessionId: 's',
      provider: 'p',
      startedAt: NOW.toISOString(),
      latencyMs: 1,
      llmCalls: [],
      toolCalls: [],
    });
    expect(trace).toMatchObject({ totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 });
  });
});
