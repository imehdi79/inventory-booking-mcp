/**
 * Opaque per-provider state carried on an assistant message so the next request can replay that
 * turn exactly as the provider returned it.
 *
 * Why: Claude returns `thinking` blocks that must be sent back unchanged on the next request (the
 * API checks them), and our neutral `Message` keeps only text and tool calls. A provider returns
 * its raw assistant content as `providerState` on the response; the agent loop copies it onto the
 * assistant message it stores; the same provider reads it back when it maps that message.
 *
 * `types.ts` does not have the field yet. Proposed change there (both optional, so nothing breaks):
 *
 *   assistant message:   { role: 'assistant'; parts: ...; providerState?: ProviderState }
 *   CompletionResponse:  providerState?: ProviderState
 *
 * Until then the providers read the field structurally with `providerStateOf`, and return it on
 * `CompletionResponseWithState`, which is assignable to `CompletionResponse`.
 */
import type { CompletionResponse, Message, ProviderState } from '../types.js';

export type { ProviderState } from '../types.js';

export type AssistantMessage = Extract<Message, { role: 'assistant' }>;

/** An assistant message that may carry replay state (see the proposed types.ts change). */
export type AssistantMessageWithState = AssistantMessage & { providerState?: ProviderState };

export interface CompletionResponseWithState extends CompletionResponse {
  providerState?: ProviderState;
}

function isProviderState(value: unknown): value is ProviderState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.provider === 'string' && typeof record.model === 'string';
}

/** Reads `providerState` off an assistant message if it was written by `provider`. */
export function providerStateOf(message: AssistantMessage, provider: string): ProviderState | null {
  const state = (message as { providerState?: unknown }).providerState;
  return isProviderState(state) && state.provider === provider ? state : null;
}

/** Builds the assistant message to store from a response, keeping the replay state. */
export function assistantMessageFrom(
  response: CompletionResponseWithState,
): AssistantMessageWithState {
  const parts: AssistantMessage['parts'] = [];
  if (response.text !== '') parts.push({ type: 'text', text: response.text });
  for (const call of response.toolCalls) parts.push({ type: 'tool_call', call });
  const message: AssistantMessageWithState = { role: 'assistant', parts };
  if (response.providerState !== undefined) message.providerState = response.providerState;
  return message;
}
