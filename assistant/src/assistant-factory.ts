/**
 * Builds the assistant from the environment: the provider (LLM_*), the MCP server it talks to
 * (MCP_SERVER_COMMAND, spawned over stdio with only the engine settings in its environment) and
 * the guardrails around it. The CLI, the HTTP entry and the evals all start here.
 */
import type { Transport } from '@modelcontextprotocol/client';
import { BookingAssistant, type BookingAssistantOptions } from './agent/loop.js';
import { loadAssistantConfig, type AssistantConfig, type AssistantEnv } from './config.js';
import { ResilientExecutor } from './guardrails/resilient-executor.js';
import { McpToolBridge, parseCommand } from './mcp/bridge.js';
import { createProvider } from './providers/index.js';
import { InMemorySessionStore, type SessionStore } from './sessions/store.js';
import type { LlmProvider, ToolExecutor } from './types.js';

/** Options passed to the loop as they are (clock, limits, rate limiter, logging). */
export type LoopOverrides = Partial<
  Omit<BookingAssistantOptions, 'provider' | 'executor' | 'sessions' | 'onClose'>
>;

export interface CreateAssistantOptions {
  /** Default process.env. Read for LLM_*, MCP_SERVER_COMMAND and the assistant settings. */
  env?: AssistantEnv;
  /** Default: createProvider(env). */
  provider?: LlmProvider;
  /** Default: the MCP server from MCP_SERVER_COMMAND behind a ResilientExecutor. */
  executor?: ToolExecutor;
  /** Default: a new in-memory store. Pass the one the HTTP app uses so both see one history. */
  sessions?: SessionStore;
  loop?: LoopOverrides;
}

export type CreatedAssistant = BookingAssistant & { close(): Promise<void> };

function assemble(
  config: AssistantConfig,
  provider: LlmProvider,
  executor: ToolExecutor,
  options: CreateAssistantOptions,
  onClose?: () => Promise<void>,
): CreatedAssistant {
  return new BookingAssistant({
    timezone: config.timezone,
    maxToolSteps: config.maxToolSteps,
    ...options.loop,
    provider,
    executor,
    sessions: options.sessions ?? new InMemorySessionStore(),
    ...(onClose ? { onClose } : {}),
    ...(options.env ? { priceEnv: options.env } : {}),
  });
}

/** Guards an MCP bridge with timeouts, a retry for the tools the server marks read-only and a breaker. */
async function guarded(bridge: McpToolBridge, timeoutMs: number): Promise<ResilientExecutor> {
  const readOnly = await bridge.readOnlyToolNames();
  return new ResilientExecutor(bridge, { timeoutMs, isReadOnly: (name) => readOnly.has(name) });
}

/** The assistant over the MCP server started from MCP_SERVER_COMMAND (or the given executor). */
export async function createAssistant(
  options: CreateAssistantOptions = {},
): Promise<CreatedAssistant> {
  const env = options.env ?? process.env;
  const config = loadAssistantConfig(env);
  const provider = options.provider ?? createProvider(env);
  if (options.executor) return assemble(config, provider, options.executor, options);

  const { command, args } = parseCommand(config.mcpServerCommand);
  const bridge = await McpToolBridge.connectStdio(
    { command, args, env: { ...env }, cwd: config.mcpServerCwd },
    { requestTimeoutMs: config.toolTimeoutMs },
  );
  try {
    const executor = await guarded(bridge, config.toolTimeoutMs);
    return assemble(config, provider, executor, options, () => bridge.close());
  } catch (error) {
    await bridge.close();
    throw error;
  }
}

/** The assistant over an already-made MCP transport, e.g. an in-memory one in tests. */
export async function createAssistantWithTransport(
  transport: Transport,
  options: Omit<CreateAssistantOptions, 'executor'> = {},
): Promise<CreatedAssistant> {
  const env = options.env ?? process.env;
  const config = loadAssistantConfig(env);
  const provider = options.provider ?? createProvider(env);
  const bridge = await McpToolBridge.connect(transport, {
    requestTimeoutMs: config.toolTimeoutMs,
  });
  try {
    const executor = await guarded(bridge, config.toolTimeoutMs);
    return assemble(config, provider, executor, options, () => bridge.close());
  } catch (error) {
    await bridge.close();
    throw error;
  }
}
