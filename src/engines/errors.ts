import { restrictionReason } from '../format.js';
import type { Problem } from './schemas.js';

export type EngineName = 'inventory' | 'booking';

/**
 * Every message here is read by a model deciding what to do next, so it says what happened,
 * whose permissions applied and what (if anything) to try instead. It never contains a token.
 */
export class EngineError extends Error {
  constructor(
    readonly engine: EngineName,
    readonly status: number,
    readonly problem: Problem | undefined,
    readonly actor: string | undefined,
  ) {
    super(describe(engine, status, problem, actor));
    this.name = 'EngineError';
  }

  get code(): string | undefined {
    return this.problem?.code;
  }
}

/** Network failure or timeout before the engine answered. */
export class EngineUnavailableError extends Error {
  constructor(engine: EngineName, baseUrl: string, cause: unknown) {
    const why =
      cause instanceof Error && cause.name === 'TimeoutError'
        ? 'it timed out'
        : 'the request failed';
    super(`Can't reach the ${engine} engine at ${baseUrl} (${why}). Try again in a minute.`, {
      cause,
    });
    this.name = 'EngineUnavailableError';
  }
}

/** The engine answered 2xx, but not in the shape this server expects: a bug, not a user error. */
export class EngineContractError extends Error {
  constructor(engine: EngineName, path: string, details: string) {
    super(
      `The ${engine} engine answered ${path} in an unexpected format, so the result can't be trusted. ` +
        `This is a bug in inventory-booking-mcp.\n${details}`,
    );
    this.name = 'EngineContractError';
  }
}

/** Server configuration problem (for example a demo user that does not exist). */
export class EngineConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineConfigError';
  }
}

function describe(
  engine: EngineName,
  status: number,
  problem: Problem | undefined,
  actor: string | undefined,
): string {
  if (problem === undefined) {
    return status >= 500
      ? `The ${engine} engine had an internal error (HTTP ${status}). Try again later.`
      : `The ${engine} engine answered HTTP ${status}.`;
  }
  const who = actor ?? 'The configured user';
  const fields = problem.errors?.map((e) => `${e.path}: ${e.message}`).join('; ');
  switch (problem.code) {
    case 'VALIDATION_FAILED':
      return `The ${engine} engine rejected the request: ${fields ?? problem.detail ?? problem.title}.`;
    case 'UNAUTHENTICATED':
    case 'INVALID_CREDENTIALS':
      return `The ${engine} engine did not accept the server's login (${problem.code}). Check the server configuration.`;
    case 'FORBIDDEN':
      return (
        `${who} is not allowed to do this in the ${engine} engine (FORBIDDEN). ` +
        `The user is chosen by the server operator and can't be changed from a tool call.`
      );
    case 'NOT_FOUND':
      return `Not found in the ${engine} engine, or hidden from ${who}.`;
    case 'REQUEST_IN_PROGRESS':
      return (
        `The ${engine} engine is still working on this same request (REQUEST_IN_PROGRESS). ` +
        `Wait a few seconds and repeat the call unchanged; it will not run twice.`
      );
    case 'IDEMPOTENCY_KEY_REUSED':
      return (
        `The ${engine} engine already received this operation with different details ` +
        `(IDEMPOTENCY_KEY_REUSED), so it did nothing. Check the details and ask the server operator.`
      );
    case 'NO_AVAILABILITY':
      return (
        `Not enough rooms are left on every night of this stay (NO_AVAILABILITY). Nothing was held. ` +
        `Search availability again and pick other dates, another room type or fewer rooms.`
      );
    case 'RESTRICTION_VIOLATED':
      return `The hotel does not sell this stay (RESTRICTION_VIOLATED): ${
        problem.reasons?.map(restrictionReason).join('; ') ?? problem.detail ?? problem.title
      }. Nothing was held. Search availability for dates or rooms that are bookable.`;
    case 'HOLD_EXPIRED':
      return (
        `The hold ran out before it was confirmed (HOLD_EXPIRED). Nothing was charged and the ` +
        `rooms are released. Make a new hold, then confirm that one.`
      );
    case 'INVALID_TRANSITION':
      return `The booking is not in a state that allows this (INVALID_TRANSITION)${
        problem.detail ? `: ${problem.detail}` : ''
      }. Nothing was changed or charged.`;
    case 'PAYMENT_DECLINED':
      return (
        `The payment was declined (PAYMENT_DECLINED). Nothing was charged; the hold stays until it ` +
        `expires. The payment method is set by the server operator and can't be changed from a ` +
        `tool call, so tell the user.`
      );
    case 'PAYMENT_TIMEOUT':
      return (
        `The payment provider did not answer in time (PAYMENT_TIMEOUT); the charge may have gone ` +
        `through. Repeat the same call: it is safe and charges at most once.`
      );
    default:
      return `The ${engine} engine refused the request: ${problem.title} (${problem.code})${
        problem.detail ? `. ${problem.detail}` : ''
      }${fields ? `. ${fields}` : ''}.`;
  }
}
