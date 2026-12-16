/**
 * The assistant's own settings, read from the environment. LLM_* settings belong to the
 * provider and are read by createProvider (src/providers/index.ts); engine settings are passed
 * through to the MCP server (see serverEnv in src/mcp/bridge.ts). Errors name the variable and
 * what it must be, never its value, so a key pasted into the wrong variable is not echoed.
 */
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** The assistant package directory (assistant/), from src/ in development or dist/ when built. */
export const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

/** Relative to {@link PACKAGE_DIR}: the root package's built server. */
export const DEFAULT_MCP_SERVER_COMMAND = 'node ../dist/index.js';
export const DEFAULT_TIMEZONE = 'Europe/Berlin';
export const DEFAULT_MAX_TOOL_STEPS = 8;
export const DEFAULT_PORT = 3000;
export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;

export type AssistantEnv = Readonly<Record<string, string | undefined>>;

export interface AssistantConfig {
  /** How to start the MCP server, e.g. `node ../dist/index.js`. */
  mcpServerCommand: string;
  /** Working directory for that command, so relative paths in it resolve from assistant/. */
  mcpServerCwd: string;
  /** IANA timezone used for "today" and relative dates. */
  timezone: string;
  /** Tool calls per turn before the assistant stops and says so. */
  maxToolSteps: number;
  port: number;
  /** Per tool call, in ms. */
  toolTimeoutMs: number;
  /** Take the client IP from X-Forwarded-For (only behind a proxy that sets it). */
  trustProxy: boolean;
}

export class AssistantConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantConfigError';
  }
}

const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const intIn = (min: number, max: number, fallback: number) =>
  z.preprocess(blankToUndefined, z.coerce.number().int().min(min).max(max).default(fallback));

const envSchema = z.object({
  MCP_SERVER_COMMAND: z.preprocess(
    blankToUndefined,
    z.string().trim().min(1).default(DEFAULT_MCP_SERVER_COMMAND),
  ),
  ASSISTANT_TIMEZONE: z.preprocess(
    blankToUndefined,
    z.string().trim().refine(isTimeZone).default(DEFAULT_TIMEZONE),
  ),
  MAX_TOOL_STEPS: intIn(1, 50, DEFAULT_MAX_TOOL_STEPS),
  PORT: intIn(1, 65_535, DEFAULT_PORT),
  TOOL_TIMEOUT_MS: intIn(1_000, 300_000, DEFAULT_TOOL_TIMEOUT_MS),
  TRUST_PROXY: z.preprocess(
    blankToUndefined,
    z
      .enum(['true', 'false', '1', '0', 'yes', 'no'])
      .default('false')
      .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  ),
});

const HINTS: Record<string, string> = {
  MCP_SERVER_COMMAND: 'must be a command line such as "node ../dist/index.js"',
  ASSISTANT_TIMEZONE: 'must be an IANA timezone such as Europe/Berlin',
  MAX_TOOL_STEPS: 'must be a whole number from 1 to 50',
  PORT: 'must be a whole number from 1 to 65535',
  TOOL_TIMEOUT_MS: 'must be a whole number of milliseconds from 1000 to 300000',
  TRUST_PROXY: 'must be true or false',
};

/** Reads and validates the assistant's settings. Throws {@link AssistantConfigError}. */
export function loadAssistantConfig(env: AssistantEnv = process.env): AssistantConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = [
      ...new Set(
        parsed.error.issues.map((issue) => {
          const key = String(issue.path[0] ?? 'environment');
          return `${key} ${HINTS[key] ?? 'is invalid'}`;
        }),
      ),
    ];
    throw new AssistantConfigError(`Invalid assistant configuration: ${problems.join('; ')}.`);
  }
  const c = parsed.data;
  return {
    mcpServerCommand: c.MCP_SERVER_COMMAND,
    mcpServerCwd: PACKAGE_DIR,
    timezone: c.ASSISTANT_TIMEZONE,
    maxToolSteps: c.MAX_TOOL_STEPS,
    port: c.PORT,
    toolTimeoutMs: c.TOOL_TIMEOUT_MS,
    trustProxy: c.TRUST_PROXY,
  };
}
