import type { McpServer, ToolAnnotations } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { BookingApi } from '../engines/booking.js';
import type { InventoryApi } from '../engines/inventory.js';

/** What a tool may use. Tools get the engine APIs, never raw credentials or config. */
export interface ToolDeps {
  inventory: InventoryApi;
  booking: BookingApi;
}

export interface ToolResult<Output> {
  /** Validated against outputSchema and returned as structuredContent. */
  structured: Output;
  /** What most clients put in front of the model: a short summary plus a table. */
  text: string;
}

/**
 * One MCP tool. Every tool in src/tools/ is a ToolDefinition so tests, the tool-design lint
 * (test/tool-design.test.ts) and the evals (evals/run.ts) can all inspect the same object.
 */
export interface ToolDefinition<
  Input extends z.ZodObject = z.ZodObject,
  Output extends z.ZodObject = z.ZodObject,
> {
  name: string;
  title: string;
  description: string;
  inputSchema: Input;
  outputSchema: Output;
  annotations: ToolAnnotations;
  run(input: z.output<Input>, deps: ToolDeps): Promise<ToolResult<z.output<Output>>>;
}

export function defineTool<Input extends z.ZodObject, Output extends z.ZodObject>(
  definition: ToolDefinition<Input, Output>,
): ToolDefinition<Input, Output> {
  return definition;
}

/** Thrown for input the engine can't act on; the message lists what would work instead. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function registerTool(server: McpServer, tool: ToolDefinition, deps: ToolDeps): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
    },
    // Errors thrown here (EngineError, ToolInputError, ...) reach the model as an isError result
    // with the error message, which is why every message is written for the model.
    async (input) => {
      const result = await tool.run(input, deps);
      return {
        content: [{ type: 'text' as const, text: result.text }],
        structuredContent: result.structured,
      };
    },
  );
}
