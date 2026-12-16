import Anthropic from '@anthropic-ai/sdk';

import {
  ProviderError,
  type CompletionRequest,
  type LlmProvider,
  type Message,
  type StopReason,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from '../types.js';
import { providerStateOf, type CompletionResponseWithState } from './state.js';

export type AnthropicEffort = NonNullable<Anthropic.OutputConfig['effort']>;

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
export const ANTHROPIC_DEFAULT_EFFORT: AnthropicEffort = 'low';
const PROVIDER_NAME = 'anthropic';

/** The one SDK method this provider uses. A real `Anthropic` client satisfies it; tests fake it. */
export interface AnthropicMessagesClient {
  messages: {
    create(
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal },
    ): Promise<Anthropic.Message>;
  };
}

export interface AnthropicProviderOptions {
  model?: string;
  effort?: AnthropicEffort;
  /** Defaults to `new Anthropic()`, which reads ANTHROPIC_API_KEY (or an `ant auth` profile). */
  client?: AnthropicMessagesClient;
}

const CACHE: Anthropic.CacheControlEphemeral = { type: 'ephemeral' };

/**
 * Claude through the official SDK. The SDK retries 429, 5xx and connection failures itself
 * (maxRetries, default 2), so a ProviderError marked retryable means those retries ran out.
 *
 * Request rules for current models: no `tool_choice` any/tool, no sampling parameters, no
 * `thinking` (adaptive is the default; disabled and budget_tokens are rejected). Depth is set
 * with `output_config.effort`.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = PROVIDER_NAME;
  readonly model: string;
  readonly effort: AnthropicEffort;
  readonly #client: AnthropicMessagesClient;

  constructor(options: AnthropicProviderOptions = {}) {
    this.model = options.model ?? ANTHROPIC_DEFAULT_MODEL;
    this.effort = options.effort ?? ANTHROPIC_DEFAULT_EFFORT;
    this.#client = options.client ?? new Anthropic();
  }

  async complete(request: CompletionRequest): Promise<CompletionResponseWithState> {
    const body = buildAnthropicRequest(request, this.model, this.effort);
    let message: Anthropic.Message;
    try {
      message = await this.#client.messages.create(body, { signal: request.signal });
    } catch (error) {
      throw toProviderError(error);
    }
    return parseAnthropicResponse(message);
  }
}

/** Neutral request to SDK params. Exported for tests. */
export function buildAnthropicRequest(
  request: CompletionRequest,
  model: string,
  effort: AnthropicEffort,
): Anthropic.MessageCreateParamsNonStreaming {
  const body: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: request.maxTokens,
    messages: toAnthropicMessages(request.messages),
    output_config: { effort },
  };
  if (request.system !== '') {
    // One block, cached: the system prompt is the stable part of every request.
    body.system = [{ type: 'text', text: request.system, cache_control: CACHE }];
  }
  if (request.tools.length > 0) body.tools = toAnthropicTools(request.tools);
  return body;
}

/** Tools in order, with a cache breakpoint on the last one so the tool list is cached too. */
export function toAnthropicTools(tools: ToolSpec[]): Anthropic.Tool[] {
  return tools.map((tool, index) => {
    const mapped: Anthropic.Tool = {
      name: tool.name,
      description: tool.description,
      input_schema: { ...tool.inputSchema, type: 'object' },
    };
    if (index === tools.length - 1) mapped.cache_control = CACHE;
    return mapped;
  });
}

/**
 * Neutral messages to SDK messages. Tool results become `tool_result` blocks in a user message;
 * consecutive messages of the same role are merged (results first, then the person's text), as
 * the API expects alternating turns. An assistant message carrying Anthropic `providerState` is
 * replayed from it unchanged, thinking blocks included.
 */
export function toAnthropicMessages(messages: Message[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  const push = (role: 'user' | 'assistant', blocks: Anthropic.ContentBlockParam[]): void => {
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role && Array.isArray(last.content)) {
      last.content.push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };

  for (const message of messages) {
    switch (message.role) {
      case 'user':
        push('user', [{ type: 'text', text: message.content }]);
        break;
      case 'tool':
        push(
          'user',
          message.results.map((result): Anthropic.ToolResultBlockParam => ({
            type: 'tool_result',
            tool_use_id: result.callId,
            content: result.content,
            is_error: result.isError,
          })),
        );
        break;
      case 'assistant': {
        const state = providerStateOf(message, PROVIDER_NAME);
        if (state !== null && Array.isArray(state.content)) {
          push('assistant', state.content as Anthropic.ContentBlockParam[]);
          break;
        }
        const blocks: Anthropic.ContentBlockParam[] = [];
        for (const part of message.parts) {
          if (part.type === 'text') {
            if (part.text !== '') blocks.push({ type: 'text', text: part.text });
          } else {
            blocks.push({
              type: 'tool_use',
              id: part.call.id,
              name: part.call.name,
              input: part.call.args,
            });
          }
        }
        if (blocks.length > 0) push('assistant', blocks);
        break;
      }
    }
  }
  return out;
}

/** SDK response to the neutral shape. Throws a non-retryable ProviderError on a refusal. */
export function parseAnthropicResponse(message: Anthropic.Message): CompletionResponseWithState {
  if (message.stop_reason === 'refusal') {
    // stop_details is only populated for refusals.
    const category = message.stop_details?.category;
    throw new ProviderError(
      `The model declined this request${category ? ` (${category})` : ''}. ` +
        'Rephrase the request or start a new conversation.',
      false,
    );
  }

  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of message.content) {
    if (block.type === 'text') texts.push(block.text);
    else if (block.type === 'tool_use') {
      toolCalls.push({ id: block.id, name: block.name, args: asRecord(block.input) });
    }
    // thinking / redacted_thinking: not shown, but kept in providerState for replay.
  }

  // Response blocks are valid request params (checked here by the compiler); they go back
  // exactly as received, thinking blocks included.
  const replay: Anthropic.ContentBlockParam[] = message.content;
  return {
    text: texts.join(''),
    toolCalls,
    stopReason: mapStopReason(message.stop_reason),
    usage: mapUsage(message.usage),
    model: message.model,
    providerState: {
      provider: PROVIDER_NAME,
      model: message.model,
      content: replay,
    },
  };
}

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

/**
 * `pause_turn` (a server tool paused a long turn) maps to `other`: this assistant uses no server
 * tools, so it should not occur; a caller that sees `other` ends the turn.
 */
export function mapStopReason(reason: Anthropic.StopReason | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function mapUsage(usage: Anthropic.Usage): Usage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** SDK errors to ProviderError, most specific first. Messages never contain the API key. */
export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const options = { cause: error };
  if (error instanceof Anthropic.APIUserAbortError) {
    return new ProviderError('The request to Claude was aborted.', false, undefined, options);
  }
  // APIConnectionError (and its timeout subclass) extends APIError: check it first.
  if (error instanceof Anthropic.APIConnectionError) {
    return new ProviderError(
      'Could not reach the Claude API (network error or timeout). Try again shortly.',
      true,
      undefined,
      options,
    );
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError(
      'The Claude API rate limit was reached. Try again shortly.',
      true,
      429,
      options,
    );
  }
  if (error instanceof Anthropic.InternalServerError) {
    // Includes 529 overloaded, 503 and 504.
    return new ProviderError(
      `The Claude API is unavailable or overloaded (HTTP ${error.status}). Try again shortly.`,
      true,
      error.status,
      options,
    );
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError(
      'The Claude API rejected the credentials. Set ANTHROPIC_API_KEY to a valid key.',
      false,
      401,
      options,
    );
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(
      `This API key may not use the requested model or feature: ${error.message}`,
      false,
      403,
      options,
    );
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new ProviderError(
      `The Claude API rejected the request: ${error.message}`,
      false,
      400,
      options,
    );
  }
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === 'number' ? error.status : undefined;
    const retryable = status !== undefined && (status >= 500 || status === 408);
    return new ProviderError(`Claude API error: ${error.message}`, retryable, status, options);
  }
  const text = error instanceof Error ? error.message : String(error);
  return new ProviderError(`Unexpected error calling Claude: ${text}`, false, undefined, options);
}
