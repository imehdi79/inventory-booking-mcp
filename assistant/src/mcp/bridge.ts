import {
  Client,
  INVALID_PARAMS,
  INVALID_REQUEST,
  ProtocolError,
  SdkError,
  SdkErrorCode,
} from '@modelcontextprotocol/client';
import type { CallToolResult, Tool, Transport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { ToolCall, ToolExecutor, ToolOutcome, ToolSpec } from '../types.js';

/**
 * The environment variables the MCP server reads (see the root package's src/config.ts and the
 * write tools). Nothing else is forwarded: the assistant's own secrets, such as
 * ANTHROPIC_API_KEY or OPENAI_API_KEY, never reach the server process.
 */
export const SERVER_ENV_ALLOWLIST: readonly string[] = [
  'BOOKING_API_URL',
  'INVENTORY_API_URL',
  'BOOKING_USER',
  'INVENTORY_USER',
  'BOOKING_PASSWORD',
  'INVENTORY_PASSWORD',
  'REQUEST_TIMEOUT_MS',
  'BOOKING_WRITES',
  'BOOKING_PAYMENT_TOKEN',
];

/** Process basics a Node child needs to start; no secrets. */
const BASE_ENV: readonly string[] = ['PATH', 'HOME', 'NODE_OPTIONS', 'SYSTEMROOT', 'TEMP', 'TMP'];

/**
 * The environment for the spawned server: the allowlisted engine settings plus process basics.
 * Empty values are dropped. Pure, so the filtering is testable without spawning anything.
 */
export function serverEnv(
  env: Record<string, string | undefined>,
  allowlist: readonly string[] = SERVER_ENV_ALLOWLIST,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [...BASE_ENV, ...allowlist]) {
    const value = env[key];
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

/**
 * Splits a command line such as `node ../dist/index.js` (MCP_SERVER_COMMAND) into command and
 * args. Whitespace only, with simple double or single quotes; no shell is involved.
 */
export function parseCommand(commandLine: string): { command: string; args: string[] } {
  const parts = [...commandLine.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
    (m) => m[1] ?? m[2] ?? m[3] ?? '',
  );
  const [command, ...args] = parts;
  if (command === undefined || command === '') {
    throw new Error(
      'MCP server command is empty; set MCP_SERVER_COMMAND, e.g. "node ../dist/index.js".',
    );
  }
  return { command, args };
}

export interface StdioServerOptions {
  command: string;
  args?: string[];
  /** Usually process.env; filtered through {@link serverEnv}. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** The server's stderr: inherited by default, so its diagnostics show next to the assistant's. */
  stderr?: 'inherit' | 'ignore' | 'pipe';
}

/** A stdio transport that spawns the server with only the allowlisted environment. */
export function createStdioTransport(options: StdioServerOptions): StdioClientTransport {
  return new StdioClientTransport({
    command: options.command,
    args: options.args ?? [],
    env: serverEnv(options.env ?? process.env),
    stderr: options.stderr ?? 'inherit',
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
}

export interface McpToolBridgeOptions {
  /** Per-request timeout for tools/list and tools/call, in ms. Default 30 s. */
  requestTimeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The server's prefix for arguments that fail the tool's input schema. */
const VALIDATION_PREFIX = 'Input validation error';

/**
 * The assistant's view of the MCP server: a {@link ToolExecutor} over a real MCP client.
 * Never throws from {@link call}; every failure becomes a {@link ToolOutcome} with an errorKind.
 */
export class McpToolBridge implements ToolExecutor {
  private readonly client: Client;
  private readonly requestTimeoutMs: number;
  private tools: Tool[] | undefined;

  private constructor(client: Client, options: McpToolBridgeOptions) {
    this.client = client;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** Connects over any transport: stdio in production, in-memory in tests. */
  static async connect(
    transport: Transport,
    options: McpToolBridgeOptions = {},
  ): Promise<McpToolBridge> {
    const client = new Client({
      name: options.clientName ?? 'inventory-booking-assistant',
      version: options.clientVersion ?? '0.1.0',
    });
    await client.connect(transport);
    return new McpToolBridge(client, options);
  }

  /** Spawns the server (e.g. `node ../dist/index.js`) and connects over stdio. */
  static async connectStdio(
    server: StdioServerOptions,
    options: McpToolBridgeOptions = {},
  ): Promise<McpToolBridge> {
    return McpToolBridge.connect(createStdioTransport(server), options);
  }

  async listTools(): Promise<ToolSpec[]> {
    const tools = await this.loadTools();
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema,
    }));
  }

  /**
   * Names of tools the server marks read-only (`readOnlyHint: true`). The resilient executor
   * may retry these; anything else is treated as a write.
   */
  async readOnlyToolNames(): Promise<Set<string>> {
    const tools = await this.loadTools();
    return new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name));
  }

  async call(call: ToolCall, signal?: AbortSignal): Promise<ToolOutcome> {
    let result: CallToolResult;
    try {
      // The client validates structuredContent against the tool's outputSchema from tools/list.
      if (this.tools === undefined) await this.loadTools();
      result = await this.client.callTool(
        { name: call.name, arguments: call.args },
        { timeout: this.requestTimeoutMs, ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      return outcomeFromError(error, call.name, signal);
    }
    return outcomeFromResult(result);
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async loadTools(): Promise<Tool[]> {
    if (this.tools === undefined) {
      const { tools } = await this.client.listTools(undefined, { timeout: this.requestTimeoutMs });
      this.tools = tools;
    }
    return this.tools;
  }
}

/** Maps a tools/call result to an outcome. Exported for tests. */
export function outcomeFromResult(result: CallToolResult): ToolOutcome {
  const content = result.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n');
  if (result.isError === true) {
    return {
      content: content || 'The tool failed without saying why.',
      isError: true,
      errorKind: content.startsWith(VALIDATION_PREFIX) ? 'invalid_input' : 'engine',
    };
  }
  const structured = result.structuredContent;
  return {
    content,
    isError: false,
    ...(isRecord(structured) ? { structured } : {}),
  };
}

/** Maps a thrown client error to an outcome the model can act on. Exported for tests. */
export function outcomeFromError(
  error: unknown,
  toolName: string,
  signal?: AbortSignal,
): ToolOutcome {
  if (signal?.aborted === true) {
    const timedOut = signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
    return timedOut
      ? timeoutOutcome(toolName)
      : { content: `The call to ${toolName} was cancelled.`, isError: true, errorKind: 'internal' };
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return timeoutOutcome(toolName);
  }
  if (error instanceof ProtocolError) {
    if (error.code === INVALID_PARAMS && /not found/i.test(error.message)) {
      return {
        content: `There is no tool called "${toolName}". Use only the tools you were given.`,
        isError: true,
        errorKind: 'unknown_tool',
      };
    }
    if (error.code === INVALID_PARAMS || error.code === INVALID_REQUEST) {
      return {
        content: `The arguments for ${toolName} were rejected: ${error.message}`,
        isError: true,
        errorKind: 'invalid_input',
      };
    }
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult) {
    return {
      content: `${toolName} answered in an unexpected format, so the result can't be trusted.`,
      isError: true,
      errorKind: 'internal',
    };
  }
  return {
    content: `The booking system could not run ${toolName} (${describe(error)}).`,
    isError: true,
    errorKind: 'internal',
  };
}

function timeoutOutcome(toolName: string): ToolOutcome {
  return {
    content: `${toolName} did not answer in time. It may or may not have completed.`,
    isError: true,
    errorKind: 'timeout',
  };
}

function describe(error: unknown): string {
  if (error instanceof SdkError) return error.code;
  if (error instanceof Error) return error.name;
  return 'unknown error';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
