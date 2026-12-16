/**
 * The agent loop: one person turn in, one reply out.
 *
 *   person input -> input checks -> confirmation gate records the input
 *   -> [ model -> for each tool call: input checks, gate, executor, gate records the outcome ]*
 *   -> reply, the hold waiting for a yes, and the turn's trace
 *
 * The runtime, not the model, decides what runs: unknown tools and past dates are refused
 * before the server sees them, and `confirm_booking` runs only when the confirmation gate allows
 * it. The loop never throws for model failures; it answers politely and says why in the trace.
 * It builds the TurnTrace but does not record it: the edges (HTTP, CLI, evals) do.
 */
import { randomUUID } from 'node:crypto';
import {
  CONFIRM_TOOL,
  ConfirmationGate,
  HOLD_TOOL,
  type PersonInput,
} from '../guardrails/confirmation-gate.js';
import {
  checkPersonMessage,
  checkToolCall,
  MAX_MESSAGE_CHARS,
  MessageRateLimiter,
  prepareToolOutcomeForModel,
  todayIn,
} from '../guardrails/input-checks.js';
import { costUsd, type PriceEnv } from '../providers/pricing.js';
import { assistantMessageFrom } from '../providers/state.js';
import type { Session, SessionStore } from '../sessions/store.js';
import {
  ProviderError,
  type Assistant,
  type CompletionResponse,
  type LlmCallTrace,
  type LlmProvider,
  type Message,
  type PendingHold,
  type ToolCall,
  type ToolCallTrace,
  type ToolExecutor,
  type ToolOutcome,
  type ToolResultPart,
  type ToolSpec,
  type TurnInput,
  type TurnResult,
  type TurnTrace,
} from '../types.js';
import { SYSTEM_PROMPT, turnContextLine, weekdayIn } from './system-prompt.js';

export const DEFAULT_MAX_TOOL_STEPS = 8;
export const DEFAULT_MAX_TOKENS = 4096;
export const DEFAULT_HISTORY_LIMIT = 40;
/** Confirmation gates kept in memory, one per session; the least recently used is dropped. */
export const MAX_GATES = 10_000;

export const REPLIES = {
  stepLimit:
    'I stopped here because this request needed more steps than I am allowed in one go. ' +
    'Please tell me what to do next, or narrow the request down.',
  providerUnavailable:
    "I couldn't reach the language model just now. Please try again in a moment.",
  providerAuth: 'The assistant is not set up correctly right now. Please try again later.',
  providerRejected:
    "I couldn't answer that. Please rephrase your request or start a new conversation.",
  aborted: 'Stopped: the request was cancelled.',
  empty: "Sorry, I don't have an answer to that. Could you rephrase it?",
} as const;

export interface BookingAssistantOptions {
  provider: LlmProvider;
  /** Usually a ResilientExecutor around the MCP bridge. */
  executor: ToolExecutor;
  /** The store the edges create sessions in; history and the pending hold are kept there. */
  sessions: SessionStore;
  /** IANA timezone for "today". Default Europe/Berlin. */
  timezone?: string;
  /** Tool calls per turn before the assistant stops and says so. Default 8. */
  maxToolSteps?: number;
  /** max_tokens per model call. Default 4096. */
  maxTokens?: number;
  /** Messages kept in a session's history (cut only at a person turn). Default 40. */
  historyLimit?: number;
  /** Longest accepted person message. Default MAX_MESSAGE_CHARS from the input checks. */
  maxMessageChars?: number;
  /** Per-session message rate. Default 20 a minute; `false` turns it off. */
  rateLimiter?: MessageRateLimiter | false;
  /** Clock for "today" and hold expiry; injectable for tests. */
  now?: () => Date;
  /** For the price of models not in the table (LLM_PRICE_*). Default process.env. */
  priceEnv?: PriceEnv;
  /** Diagnostic lines (JSON, no message text). Default stderr. */
  log?: (line: string) => void;
  /** Runs on close(), e.g. to stop the MCP server. */
  onClose?: () => Promise<void> | void;
}

type StopReason = NonNullable<TurnTrace['stoppedBecause']>;

type PreparedInput =
  { ok: true; text: string; gateInput: PersonInput } | { ok: false; message: string };

export class BookingAssistant implements Assistant {
  readonly provider: LlmProvider;
  readonly sessions: SessionStore;
  readonly timezone: string;
  readonly maxToolSteps: number;
  private readonly executor: ToolExecutor;
  private readonly maxTokens: number;
  private readonly historyLimit: number;
  private readonly maxMessageChars: number;
  private readonly rateLimiter: MessageRateLimiter | null;
  private readonly now: () => Date;
  private readonly priceEnv: PriceEnv;
  private readonly log: (line: string) => void;
  private readonly onClose: (() => Promise<void> | void) | undefined;
  private readonly gates = new Map<string, ConfirmationGate>();
  private tools: Promise<ToolSpec[]> | undefined;
  private closed = false;

  constructor(options: BookingAssistantOptions) {
    this.provider = options.provider;
    this.executor = options.executor;
    this.sessions = options.sessions;
    this.timezone = options.timezone ?? 'Europe/Berlin';
    this.maxToolSteps = options.maxToolSteps ?? DEFAULT_MAX_TOOL_STEPS;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.maxMessageChars = options.maxMessageChars ?? MAX_MESSAGE_CHARS;
    this.rateLimiter =
      options.rateLimiter === false ? null : (options.rateLimiter ?? new MessageRateLimiter());
    this.now = options.now ?? (() => new Date());
    this.priceEnv = options.priceEnv ?? process.env;
    this.log =
      options.log ??
      ((line) => {
        console.error(line);
      });
    this.onClose = options.onClose;
  }

  async handleTurn(input: TurnInput): Promise<TurnResult> {
    const started = performance.now();
    const requestId = randomUUID();
    const startedAt = this.now().toISOString();
    const llmCalls: LlmCallTrace[] = [];
    const toolCalls: ToolCallTrace[] = [];
    const { sessionId, signal } = input;

    const session = await this.sessions.get(sessionId);
    const gate = this.gateFor(sessionId, session);

    const finish = (
      reply: string,
      pendingHold: PendingHold | null,
      confirmedBookingRef: string | null,
      stoppedBecause?: StopReason,
    ): TurnResult => ({
      reply,
      pendingHold,
      confirmedBookingRef,
      trace: buildTrace({
        requestId,
        sessionId,
        provider: this.provider.name,
        startedAt,
        latencyMs: Math.round(performance.now() - started),
        llmCalls,
        toolCalls,
        ...(stoppedBecause ? { stoppedBecause } : {}),
      }),
    });

    const prepared = this.prepareInput(input, gate);
    if (!prepared.ok) {
      // Nothing reaches the model or the history; the hold, if any, stays as it was.
      return finish(prepared.message, this.visibleHold(gate, session?.pendingHold ?? null), null);
    }
    gate.recordPersonInput(prepared.gateInput);

    const history: Message[] = [...(session?.history ?? [])];
    const today = todayIn(this.timezone, this.now());
    const context = turnContextLine(today, weekdayIn(this.timezone, this.now()), this.timezone);
    history.push({ role: 'user', content: `${context}\n${prepared.text}` });

    const tools = await this.listTools();
    const allowedTools = new Set(tools.map((t) => t.name));

    let reply: string | undefined;
    let lastText = '';
    let stoppedBecause: StopReason | undefined;
    let confirmedBookingRef: string | null = null;
    let toolCallsRun = 0;

    for (;;) {
      if (isAborted(signal)) {
        stoppedBecause = 'aborted';
        break;
      }
      const callStarted = performance.now();
      let response: CompletionResponse;
      try {
        response = await this.provider.complete({
          system: SYSTEM_PROMPT,
          messages: history,
          tools,
          maxTokens: this.maxTokens,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (isAborted(signal)) {
          stoppedBecause = 'aborted';
        } else {
          stoppedBecause = 'provider_error';
          reply = this.providerFailureReply(error, requestId);
        }
        break;
      }
      llmCalls.push(this.llmCallTrace(response, Math.round(performance.now() - callStarted)));
      history.push(assistantMessageFrom(response));
      if (response.text.trim() !== '') lastText = response.text;

      if (response.toolCalls.length === 0) {
        reply = response.text.trim() !== '' ? response.text : lastText || REPLIES.empty;
        break;
      }

      const results: ToolResultPart[] = [];
      let halt: 'step_limit' | 'aborted' | undefined;
      for (const call of response.toolCalls) {
        if (halt === undefined && isAborted(signal)) halt = 'aborted';
        if (halt === undefined && toolCallsRun >= this.maxToolSteps) halt = 'step_limit';
        if (halt !== undefined) {
          // Every tool call in the history needs its result, or the next request is invalid.
          results.push(notRunResult(call, halt));
          continue;
        }
        toolCallsRun += 1;
        const outcome = await this.runTool(call, gate, allowedTools, today, toolCalls, signal);
        const ref = confirmedRefOf(call, outcome);
        if (ref !== null) confirmedBookingRef = ref;
        const forModel = prepareToolOutcomeForModel(outcome);
        results.push({
          type: 'tool_result',
          callId: call.id,
          content: forModel.content,
          isError: forModel.isError,
        });
      }
      history.push({ role: 'tool', results });
      if (halt !== undefined) {
        stoppedBecause = halt;
        break;
      }
    }

    if (stoppedBecause === 'step_limit') reply = REPLIES.stepLimit;
    else if (stoppedBecause === 'aborted') reply = REPLIES.aborted;
    reply ??= REPLIES.empty;
    if (stoppedBecause !== undefined) {
      // Keep the history readable for the next turn: the model sees what the person saw.
      history.push({ role: 'assistant', parts: [{ type: 'text', text: reply }] });
    }

    gate.recordAssistantReply(reply);
    const pendingHold = this.visibleHold(gate, session?.pendingHold ?? null);
    // The UI shows the hold summary with its confirm button next to the reply.
    if (pendingHold !== null) gate.markHoldShown();

    await this.sessions.update(sessionId, {
      history: trimHistory(history, this.historyLimit),
      pendingHold,
      lastReply: reply,
    });
    return finish(reply, pendingHold, confirmedBookingRef, stoppedBecause);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.gates.clear();
    await this.onClose?.();
  }

  /** The person's text for the model, and what the gate should see. */
  private prepareInput(input: TurnInput, gate: ConfirmationGate): PreparedInput {
    let typed: string | undefined;
    if (input.message !== undefined && (input.message.trim() !== '' || !input.action)) {
      const checked = checkPersonMessage(input.message, this.maxMessageChars);
      if (!checked.ok) return { ok: false, message: checked.message };
      typed = checked.text;
    }
    if (typed === undefined && input.action === undefined) {
      return { ok: false, message: 'The message is empty. Write what you need.' };
    }
    if (this.rateLimiter !== null && !this.rateLimiter.tryAccept(input.sessionId)) {
      return {
        ok: false,
        message: 'Too many messages in a short time. Please wait a minute and try again.',
      };
    }

    const lines: string[] = [];
    if (input.action?.kind === 'confirm') {
      lines.push(`[The person pressed Confirm for booking ${input.action.bookingRef}.]`);
    } else if (input.action?.kind === 'decline') {
      const ref = gate.pendingHold?.bookingRef;
      lines.push(
        ref
          ? `[The person pressed Not now: do not confirm booking ${ref}; the hold will expire by itself.]`
          : '[The person pressed Not now.]',
      );
    }
    if (typed !== undefined) lines.push(typed);
    const gateInput: PersonInput = {};
    if (typed !== undefined) gateInput.message = typed;
    if (input.action !== undefined) gateInput.action = input.action;
    return { ok: true, text: lines.join('\n'), gateInput };
  }

  /** Input checks, the gate, then the executor. Records the call in the trace. */
  private async runTool(
    call: ToolCall,
    gate: ConfirmationGate,
    allowedTools: ReadonlySet<string>,
    today: string,
    trace: ToolCallTrace[],
    signal: AbortSignal | undefined,
  ): Promise<ToolOutcome> {
    const started = performance.now();
    let outcome: ToolOutcome | null =
      checkToolCall(call, { allowedTools, today }) ?? gate.check(call);
    if (outcome === null) {
      try {
        outcome = await this.executor.call(call, signal);
      } catch (error) {
        outcome = {
          content: `The booking system could not run ${call.name} (${error instanceof Error ? error.name : 'unknown error'}).`,
          isError: true,
          errorKind: 'internal',
        };
      }
      gate.recordOutcome(call, outcome);
    }
    const entry: ToolCallTrace = {
      name: call.name,
      latencyMs: Math.round(performance.now() - started),
      ok: !outcome.isError,
    };
    if (outcome.isError && outcome.errorKind !== undefined) entry.errorKind = outcome.errorKind;
    trace.push(entry);
    return outcome;
  }

  private llmCallTrace(response: CompletionResponse, latencyMs: number): LlmCallTrace {
    const { usage } = response;
    return {
      model: response.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      latencyMs,
      costUsd: costUsd(response.model, usage, this.priceEnv),
      stopReason: response.stopReason,
    };
  }

  /** The reply for a failed model call; logs only the failure's category, never its message. */
  private providerFailureReply(error: unknown, requestId: string): string {
    let kind: 'retryable' | 'auth' | 'rejected' | 'unexpected';
    let status: number | null = null;
    if (error instanceof ProviderError) {
      status = error.status ?? null;
      kind =
        error.retryable === true
          ? 'retryable'
          : status === 401 || status === 403
            ? 'auth'
            : 'rejected';
    } else {
      kind = 'unexpected';
    }
    try {
      this.log(
        JSON.stringify({
          event: 'provider_error',
          requestId,
          provider: this.provider.name,
          kind,
          status,
        }),
      );
    } catch {
      // Logging must never break a turn.
    }
    if (kind === 'retryable') return REPLIES.providerUnavailable;
    if (kind === 'auth') return REPLIES.providerAuth;
    if (kind === 'unexpected') return REPLIES.providerUnavailable;
    return REPLIES.providerRejected;
  }

  private async listTools(): Promise<ToolSpec[]> {
    this.tools ??= this.executor.listTools();
    try {
      return await this.tools;
    } catch (error) {
      // Try again on the next turn rather than caching a failure.
      this.tools = undefined;
      throw error;
    }
  }

  /** The session's gate, created on first use and restored from the stored hold. */
  private gateFor(sessionId: string, session: Session | undefined): ConfirmationGate {
    let gate = this.gates.get(sessionId);
    if (gate !== undefined) {
      this.gates.delete(sessionId);
    } else {
      gate = new ConfirmationGate(this.now);
      if (session?.pendingHold) restoreHold(gate, session.pendingHold);
    }
    this.gates.set(sessionId, gate);
    while (this.gates.size > MAX_GATES) {
      const oldest = this.gates.keys().next();
      if (oldest.done === true) break;
      this.gates.delete(oldest.value);
    }
    return gate;
  }

  /** The gate's hold, unless it has expired. Keeps the stored copy (its summary) when it matches. */
  private visibleHold(gate: ConfirmationGate, stored: PendingHold | null): PendingHold | null {
    const hold = gate.pendingHold;
    if (hold === null) return null;
    const expires = Date.parse(hold.expiresAt);
    if (Number.isNaN(expires) || expires <= this.now().getTime()) return null;
    if (stored?.bookingRef === hold.bookingRef && stored.expiresAt === hold.expiresAt) {
      return stored;
    }
    return hold;
  }
}

/**
 * Puts a stored hold back into a fresh gate (e.g. after the gate was evicted). It was returned
 * to the UI, so it counts as shown.
 */
function restoreHold(gate: ConfirmationGate, hold: PendingHold): void {
  gate.recordOutcome(
    { id: 'restored', name: HOLD_TOOL, args: {} },
    {
      content: '',
      isError: false,
      structured: {
        bookingRef: hold.bookingRef,
        status: 'held',
        holdExpiresAt: hold.expiresAt,
        total: hold.total,
      },
    },
  );
  gate.markHoldShown();
}

/** A function, not an inline check, so TypeScript does not narrow `aborted` across awaits. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function confirmedRefOf(call: ToolCall, outcome: ToolOutcome): string | null {
  if (call.name !== CONFIRM_TOOL || outcome.isError || outcome.structured === undefined) {
    return null;
  }
  const { bookingRef, status } = outcome.structured;
  if (typeof bookingRef !== 'string' || bookingRef === '') return null;
  return status === undefined || status === 'confirmed' ? bookingRef : null;
}

function notRunResult(call: ToolCall, why: 'step_limit' | 'aborted'): ToolResultPart {
  return {
    type: 'tool_result',
    callId: call.id,
    content:
      why === 'step_limit'
        ? `Not run: the limit of tool calls for one message was reached before ${call.name}.`
        : `Not run: the request was cancelled before ${call.name}.`,
    isError: true,
  };
}

/**
 * The most recent messages, at most `limit`, starting at a person message so a tool call is
 * never separated from its result. When one turn alone is longer, that whole turn is kept.
 */
export function trimHistory(messages: Message[], limit = DEFAULT_HISTORY_LIMIT): Message[] {
  if (messages.length <= limit) return messages;
  for (let i = messages.length - limit; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') return messages.slice(i);
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return messages.slice(i);
  }
  return messages;
}

/**
 * Totals over the calls. Input tokens include cache reads and writes; the cost is null as soon
 * as one call's cost is unknown.
 */
export function buildTrace(
  base: Omit<TurnTrace, 'totalInputTokens' | 'totalOutputTokens' | 'totalCostUsd'>,
): TurnTrace {
  let input = 0;
  let output = 0;
  let cost: number | null = 0;
  for (const call of base.llmCalls) {
    input += call.inputTokens + call.cacheReadTokens + call.cacheWriteTokens;
    output += call.outputTokens;
    cost = cost === null || call.costUsd === null ? null : cost + call.costUsd;
  }
  return { ...base, totalInputTokens: input, totalOutputTokens: output, totalCostUsd: cost };
}
