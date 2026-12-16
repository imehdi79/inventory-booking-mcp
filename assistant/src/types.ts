/**
 * Shared contracts for the assistant. Providers, the MCP bridge, guardrails, telemetry and the
 * agent loop all code against these types, so each can be built and tested on its own.
 *
 * The conversation format is provider-neutral: each provider maps it to its own API.
 */

/** JSON Schema object as published by the MCP server in tools/list. */
export type JsonSchema = Record<string, unknown>;

/** A tool the model may call, as the provider sees it. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** One tool call the model asked for. `id` is the provider's id, echoed in the result. */
export interface ToolCall {
  id: string;
  name: string;
  /** Parsed JSON arguments. Unvalidated: the model wrote them. */
  args: Record<string, unknown>;
}

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ToolCallPart {
  type: 'tool_call';
  call: ToolCall;
}

export interface ToolResultPart {
  type: 'tool_result';
  callId: string;
  /** What the model reads: the tool's text, or an error message written for the model. */
  content: string;
  isError: boolean;
}

export type Message =
  | { role: 'user'; content: string }
  | { role: 'assistant'; parts: (TextPart | ToolCallPart)[]; providerState?: ProviderState }
  | { role: 'tool'; results: ToolResultPart[] };

/** Opaque per-provider replay state; only the provider that wrote it reads it. */
export interface ProviderState {
  provider: string;
  model: string;
  content: unknown;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Prompt-cache reads and writes, where the provider reports them. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface CompletionRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
  /** Aborts the HTTP request, e.g. when the person closes the chat. */
  signal?: AbortSignal;
}

export interface CompletionResponse {
  /** Text the model wrote this step (may be empty when it only calls tools). */
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  usage: Usage;
  /** The model id the provider actually used, for pricing and logs. */
  model: string;
  /** Provider-native content to replay unchanged next request (Claude thinking blocks). */
  providerState?: ProviderState;
}

/** One LLM backend. Swappable with LLM_PROVIDER; see src/providers/. */
export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  complete(request: CompletionRequest): Promise<CompletionResponse>;
}

/** Thrown by providers. `retryable` covers rate limits, overload and network failures. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProviderError';
  }
}

/** What came back from one tool call, after the MCP bridge and guardrails. */
export interface ToolOutcome {
  /** Text the model reads. */
  content: string;
  isError: boolean;
  /** Validated structuredContent from the MCP server, when the call succeeded. */
  structured?: Record<string, unknown>;
  /** Why it failed, for telemetry and evals. Never shown verbatim to people. */
  errorKind?: 'invalid_input' | 'guardrail' | 'engine' | 'timeout' | 'unknown_tool' | 'internal';
}

/** Calls tools by name. Implemented by the MCP bridge; guardrails wrap it. */
export interface ToolExecutor {
  listTools(): Promise<ToolSpec[]>;
  call(call: ToolCall, signal?: AbortSignal): Promise<ToolOutcome>;
}

/** A room held for this session, waiting for the person's yes. Tracked by the confirmation gate. */
export interface PendingHold {
  bookingRef: string;
  summary: string;
  /** ISO timestamp from the engine. */
  expiresAt: string;
  /** Total as shown to the person, e.g. "€188.50". */
  total: string | null;
}

/** How the person answered, beyond free text: the web UI sends an explicit confirm action. */
export type UserAction = { kind: 'confirm'; bookingRef: string } | { kind: 'decline' };

export interface LlmCallTrace {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
  /** USD, or null when the model is not in the price table. */
  costUsd: number | null;
  stopReason: StopReason;
}

export interface ToolCallTrace {
  name: string;
  latencyMs: number;
  ok: boolean;
  errorKind?: ToolOutcome['errorKind'];
}

/** Everything measured for one person message: the basis for logs, the API and the evals. */
export interface TurnTrace {
  requestId: string;
  sessionId: string;
  provider: string;
  startedAt: string;
  latencyMs: number;
  llmCalls: LlmCallTrace[];
  toolCalls: ToolCallTrace[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number | null;
  /** Set when the turn ended early: step limit, provider failure, aborted. */
  stoppedBecause?: 'step_limit' | 'provider_error' | 'aborted';
}

/** The assistant's answer to one person message. */
export interface TurnResult {
  reply: string;
  /** A hold waiting for confirmation, so a UI can show a confirm button. */
  pendingHold: PendingHold | null;
  /** Set when a booking was confirmed in this turn. */
  confirmedBookingRef: string | null;
  trace: TurnTrace;
}

/** One person turn: a typed message, a press of a UI button, or both. */
export interface TurnInput {
  sessionId: string;
  message?: string;
  action?: UserAction;
  signal?: AbortSignal;
}

/** What the HTTP API and the CLI call. The agent loop implements it. */
export interface Assistant {
  handleTurn(input: TurnInput): Promise<TurnResult>;
}
