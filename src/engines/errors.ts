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
    default:
      return `The ${engine} engine refused the request: ${problem.title} (${problem.code})${
        problem.detail ? `. ${problem.detail}` : ''
      }${fields ? `. ${fields}` : ''}.`;
  }
}
