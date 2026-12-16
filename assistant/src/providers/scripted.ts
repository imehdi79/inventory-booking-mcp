import {
  ProviderError,
  type CompletionRequest,
  type CompletionResponse,
  type LlmProvider,
  type ToolCall,
} from '../types.js';

/** One scripted step: a response, an error to throw, or a function of the request. */
export type ScriptStep =
  | CompletionResponse
  | Error
  | ((
      request: CompletionRequest,
      index: number,
    ) => CompletionResponse | Promise<CompletionResponse>);

export type Script =
  | ScriptStep[]
  | ((
      request: CompletionRequest,
      index: number,
    ) => CompletionResponse | Promise<CompletionResponse>);

export interface ScriptedProviderOptions {
  model?: string;
}

/** What the provider recorded per call. The signal is dropped; messages and tools are copies. */
export type RecordedRequest = Omit<CompletionRequest, 'signal'>;

/**
 * Deterministic, free provider for tests and the offline demo. Given a list, it returns the
 * entries in order and fails once they run out; given a function, it calls it for every request.
 */
export class ScriptedProvider implements LlmProvider {
  readonly name = 'scripted';
  readonly model: string;
  readonly requests: RecordedRequest[] = [];
  readonly #script: Script;

  constructor(script: Script, options: ScriptedProviderOptions = {}) {
    this.#script = script;
    this.model = options.model ?? 'scripted';
  }

  /** Steps left in a list script; Infinity for a function script. */
  get remaining(): number {
    return Array.isArray(this.#script)
      ? Math.max(0, this.#script.length - this.requests.length)
      : Infinity;
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    if (request.signal?.aborted) {
      throw new ProviderError('The request to the model was aborted.', false);
    }
    const index = this.requests.length;
    this.requests.push({
      system: request.system,
      messages: structuredClone(request.messages),
      tools: structuredClone(request.tools),
      maxTokens: request.maxTokens,
    });

    if (typeof this.#script === 'function') return this.#script(request, index);

    const step = this.#script[index];
    if (step === undefined) {
      throw new ProviderError(
        `ScriptedProvider has no response for call ${index + 1} (script has ${this.#script.length}).`,
        false,
      );
    }
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(request, index);
    return structuredClone(step);
  }
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0 };

/** A final text answer. */
export function scriptedText(text: string, model = 'scripted'): CompletionResponse {
  return { text, toolCalls: [], stopReason: 'end_turn', usage: { ...ZERO_USAGE }, model };
}

/** One step that calls tools, with optional text before the calls. */
export function scriptedToolCalls(
  calls: (Omit<ToolCall, 'id'> & { id?: string })[],
  text = '',
  model = 'scripted',
): CompletionResponse {
  return {
    text,
    toolCalls: calls.map((call, index) => ({
      id: call.id ?? `call_${index + 1}`,
      name: call.name,
      args: call.args,
    })),
    stopReason: 'tool_use',
    usage: { ...ZERO_USAGE },
    model,
  };
}
