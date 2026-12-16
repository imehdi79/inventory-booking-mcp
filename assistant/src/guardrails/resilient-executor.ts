import type { ToolCall, ToolExecutor, ToolOutcome, ToolSpec } from '../types.js';

/**
 * Tools that change data. They are never retried here, even though the server makes them
 * idempotent (a derived Idempotency-Key returns the first result for the same request):
 *
 * - a timed-out `confirm_booking` may already have charged the guest. The person has to hear
 *   "this may or may not have gone through" instead of the assistant silently trying again;
 *   the model can then check, or retry the same call deliberately, with the person in the loop;
 * - a retried `hold_room` after a timeout can land after the first hold expired and create a
 *   new hold with a different reference than the one the person was shown.
 *
 * Retrying writes automatically would hide exactly the failures the person must see.
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(['hold_room', 'confirm_booking']);

/** Tools known to be read-only, used when the caller gives no `isReadOnly`. */
export const DEFAULT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'search_availability',
  'check_stock',
]);

export const CIRCUIT_OPEN_MESSAGE =
  'The booking system is not answering. Tell the person and suggest trying again in a few ' +
  'minutes; do not call more tools for now.';

export interface ResilientExecutorOptions {
  /** Per-call timeout in ms. Default 15 000. */
  timeoutMs?: number;
  /** Consecutive transient failures that open the circuit. Default 3. */
  failureThreshold?: number;
  /** How long the circuit stays open before one trial call, in ms. Default 30 000. */
  cooldownMs?: number;
  /**
   * Which tools may be retried once. Default: {@link DEFAULT_READ_ONLY_TOOLS}. Pass the MCP
   * bridge's `readOnlyToolNames()` to follow the server's annotations. {@link WRITE_TOOLS} are
   * never retried, whatever this says.
   */
  isReadOnly?: (toolName: string) => boolean;
  /** Clock for the circuit breaker; injectable for tests. */
  now?: () => number;
}

/**
 * A failure worth one more try and worth counting towards the breaker: the call timed out, the
 * connection broke, or the server said it could not reach the engine. A refusal from the engine
 * (no availability, forbidden, bad input) is an answer, not a transient failure.
 */
export function isTransientFailure(outcome: ToolOutcome): boolean {
  if (!outcome.isError) return false;
  if (outcome.errorKind === 'timeout' || outcome.errorKind === 'internal') return true;
  // The MCP server's EngineUnavailableError: "Can't reach the booking engine at ... Try again".
  return outcome.errorKind === 'engine' && /^Can't reach the \w+ engine\b/.test(outcome.content);
}

/**
 * Wraps a {@link ToolExecutor} with a per-call timeout, one retry for read-only tools, and a
 * circuit breaker. Its `call` never throws and never hangs past the timeout: every path ends in
 * a {@link ToolOutcome}.
 */
export class ResilientExecutor implements ToolExecutor {
  private readonly timeoutMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly isReadOnly: (toolName: string) => boolean;
  private readonly now: () => number;
  private consecutiveFailures = 0;
  private openedAt: number | null = null;

  constructor(
    private readonly inner: ToolExecutor,
    options: ResilientExecutorOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.isReadOnly = options.isReadOnly ?? ((name) => DEFAULT_READ_ONLY_TOOLS.has(name));
    this.now = options.now ?? Date.now;
  }

  listTools(): Promise<ToolSpec[]> {
    return this.inner.listTools();
  }

  /** `open` while calls are refused; `half_open` once the cooldown passed (one trial call). */
  get circuitState(): 'closed' | 'open' | 'half_open' {
    if (this.openedAt === null) return 'closed';
    return this.now() - this.openedAt >= this.cooldownMs ? 'half_open' : 'open';
  }

  async call(call: ToolCall, signal?: AbortSignal): Promise<ToolOutcome> {
    if (this.circuitState === 'open') {
      return { content: CIRCUIT_OPEN_MESSAGE, isError: true, errorKind: 'engine' };
    }
    const retryable = !WRITE_TOOLS.has(call.name) && this.isReadOnly(call.name);

    let outcome = await this.attempt(call, signal);
    // The person cancelled (e.g. closed the chat): no retry, and nothing for the breaker.
    if (isAborted(signal)) return outcome;
    if (retryable && isTransientFailure(outcome)) {
      outcome = await this.attempt(call, signal);
      if (isAborted(signal)) return outcome;
    }
    this.record(outcome);
    return outcome;
  }

  private record(outcome: ToolOutcome): void {
    if (isTransientFailure(outcome)) {
      this.consecutiveFailures += 1;
      // A failed trial call in half-open re-opens at once.
      if (this.consecutiveFailures >= this.failureThreshold || this.openedAt !== null) {
        this.openedAt = this.now();
      }
    } else {
      this.consecutiveFailures = 0;
      this.openedAt = null;
    }
  }

  /** One call with its own timeout, linked to the caller's signal. Never throws. */
  private async attempt(call: ToolCall, outer?: AbortSignal): Promise<ToolOutcome> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Races the inner call, so an executor that ignores its signal still can't hang the turn.
    const deadline = new Promise<ToolOutcome>((resolve) => {
      timer = setTimeout(() => resolve(timeoutOutcome(call.name)), this.timeoutMs);
    });
    try {
      return await Promise.race([this.inner.call(call, signal), deadline]);
    } catch (error) {
      if (timeout.aborted) return timeoutOutcome(call.name);
      if (outer?.aborted === true) {
        return {
          content: `The call to ${call.name} was cancelled.`,
          isError: true,
          errorKind: 'internal',
        };
      }
      return {
        content: `The booking system could not run ${call.name} (${error instanceof Error ? error.name : 'unknown error'}).`,
        isError: true,
        errorKind: 'internal',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function timeoutOutcome(toolName: string): ToolOutcome {
  const write = WRITE_TOOLS.has(toolName);
  return {
    content: write
      ? `${toolName} did not answer in time, so it may or may not have gone through. Tell the ` +
        'person exactly that, and do not repeat the call without asking them.'
      : `${toolName} did not answer in time.`,
    isError: true,
    errorKind: 'timeout',
  };
}

/** A function, not an inline check, so TypeScript does not narrow `aborted` across awaits. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
