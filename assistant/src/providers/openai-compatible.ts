import { z } from 'zod';

import {
  ProviderError,
  type CompletionRequest,
  type CompletionResponse,
  type LlmProvider,
  type Message,
  type StopReason,
  type ToolCall,
  type ToolSpec,
} from '../types.js';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_TIMEOUT_MS = 60_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenAICompatibleProviderOptions {
  model: string;
  /** Without trailing `/chat/completions`. Defaults to OpenAI. Ollama: http://localhost:11434/v1 */
  baseUrl?: string;
  /** Sent as a Bearer token when set. Local servers (Ollama, vLLM) usually need none. */
  apiKey?: string;
  /** Per request, in ms. Default 60 s. */
  timeoutMs?: number;
  /**
   * Field for the output limit. OpenAI's own API wants `max_completion_tokens` (reasoning models
   * reject `max_tokens`); most local servers read `max_tokens`. Default: picked from the base URL.
   */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  fetch?: FetchLike;
}

// Chat Completions wire types: only what this provider sends and reads.
interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ChatTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

const responseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                function: z.object({ name: z.string(), arguments: z.string().nullish() }),
              }),
            )
            .nullish(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().default(0),
      completion_tokens: z.number().default(0),
      prompt_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
    })
    .nullish(),
});

/**
 * Any server that speaks `POST {baseUrl}/chat/completions` (OpenAI, Ollama, vLLM, LM Studio...),
 * with plain fetch. No retry loop here: a retryable ProviderError is the caller's to retry.
 *
 * Tool arguments that are not a JSON object become `args: {}`: the tool's input schema then
 * rejects the call with a message the model can read and correct, instead of ending the turn.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly name = 'openai';
  readonly model: string;
  readonly #url: string;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;
  readonly #maxTokensField: 'max_tokens' | 'max_completion_tokens';
  readonly #fetch: FetchLike;

  constructor(options: OpenAICompatibleProviderOptions) {
    const baseUrl = (options.baseUrl ?? OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.model = options.model;
    this.#url = `${baseUrl}/chat/completions`;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxTokensField =
      options.maxTokensField ??
      (new URL(baseUrl).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens');
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: toChatMessages(request.system, request.messages),
      [this.#maxTokensField]: request.maxTokens,
    };
    if (request.tools.length > 0) body.tools = toChatTools(request.tools);

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;

    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

    let response: Response;
    let payload: unknown;
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
      payload = response.ok ? await response.json() : await response.text();
    } catch (error) {
      if (request.signal?.aborted) {
        throw new ProviderError('The request to the model was aborted.', false, undefined, {
          cause: error,
        });
      }
      if (timeout.aborted) {
        throw new ProviderError(
          `The model server did not answer within ${this.#timeoutMs} ms.`,
          true,
          undefined,
          { cause: error },
        );
      }
      throw new ProviderError(
        `Could not reach the model server at ${this.#url}.`,
        true,
        undefined,
        { cause: error },
      );
    }

    if (!response.ok) throw httpError(response.status, typeof payload === 'string' ? payload : '');
    return parseChatResponse(payload, this.model);
  }
}

function httpError(status: number, body: string): ProviderError {
  const detail = errorDetail(body);
  if (status === 401 || status === 403) {
    return new ProviderError(
      `The model server rejected the credentials (HTTP ${status}). Check OPENAI_API_KEY.`,
      false,
      status,
    );
  }
  if (status === 429) {
    return new ProviderError(
      `The model server rate limit was reached. Try again shortly.${detail}`,
      true,
      429,
    );
  }
  if (status >= 500 || status === 408) {
    return new ProviderError(
      `The model server failed (HTTP ${status}). Try again shortly.${detail}`,
      true,
      status,
    );
  }
  return new ProviderError(
    `The model server rejected the request (HTTP ${status}).${detail}`,
    false,
    status,
  );
}

/** The server's own error message, if the body has one; short, never the request. */
function errorDetail(body: string): string {
  try {
    const parsed = z
      .object({ error: z.object({ message: z.string() }) })
      .safeParse(JSON.parse(body));
    return parsed.success ? ` ${parsed.data.error.message.slice(0, 300)}` : '';
  } catch {
    return '';
  }
}

export function toChatTools(tools: ToolSpec[]): ChatTool[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
}

export function toChatMessages(system: string, messages: Message[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  if (system !== '') out.push({ role: 'system', content: system });
  for (const message of messages) {
    switch (message.role) {
      case 'user':
        out.push({ role: 'user', content: message.content });
        break;
      case 'assistant': {
        const text = message.parts
          .flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('');
        const calls = message.parts.flatMap((part) =>
          part.type === 'tool_call'
            ? [
                {
                  id: part.call.id,
                  type: 'function' as const,
                  function: { name: part.call.name, arguments: JSON.stringify(part.call.args) },
                },
              ]
            : [],
        );
        const mapped: ChatMessage = { role: 'assistant', content: text === '' ? null : text };
        if (calls.length > 0) mapped.tool_calls = calls;
        out.push(mapped);
        break;
      }
      case 'tool':
        for (const result of message.results) {
          // Chat Completions has no error flag on tool messages: say it in the text.
          out.push({
            role: 'tool',
            tool_call_id: result.callId,
            content: result.isError ? `Error: ${result.content}` : result.content,
          });
        }
        break;
    }
  }
  return out;
}

export function parseChatResponse(payload: unknown, requestedModel: string): CompletionResponse {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ProviderError(
      'The model server returned a response this assistant cannot read (not Chat Completions).',
      false,
    );
  }
  const data = parsed.data;
  // min(1) above guarantees a first choice.
  const choice = data.choices[0]!;
  const finish = choice.finish_reason ?? null;

  if (finish === 'content_filter' || (choice.message.refusal ?? '') !== '') {
    throw new ProviderError(
      'The model declined this request. Rephrase the request or start a new conversation.',
      false,
    );
  }

  const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).map((call) => ({
    id: call.id,
    name: call.function.name,
    args: parseArguments(call.function.arguments ?? ''),
  }));

  const promptTokens = data.usage?.prompt_tokens ?? 0;
  const cached = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    text: choice.message.content ?? '',
    toolCalls,
    stopReason: mapFinishReason(finish, toolCalls.length > 0),
    usage: {
      // Chat Completions counts cached tokens inside prompt_tokens; ours counts them apart.
      inputTokens: Math.max(0, promptTokens - cached),
      outputTokens: data.usage?.completion_tokens ?? 0,
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    },
    model: data.model ?? requestedModel,
  };
}

/** JSON object arguments, or `{}` when they are empty, invalid or not an object. */
export function parseArguments(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {};
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapFinishReason(reason: string | null, hasToolCalls: boolean): StopReason {
  switch (reason) {
    case 'stop':
      // Some local servers report `stop` even when they return tool calls.
      return hasToolCalls ? 'tool_use' : 'end_turn';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    default:
      return hasToolCalls ? 'tool_use' : 'other';
  }
}
