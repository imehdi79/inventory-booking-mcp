/**
 * Terminal chat with the assistant: `pnpm --filter assistant chat`.
 *
 * `runCli` takes the assistant and its streams as parameters, so tests drive it with a fake
 * assistant and in-memory streams. `main` builds the real assistant from ./assistant-factory.js,
 * loaded with a dynamic import: that file is written by another task, and a dynamic import with a
 * non-literal specifier keeps this file compiling until it exists. Once it does, `main` can switch
 * to a static import and drop the runtime shape check.
 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import type { SessionStore } from './sessions/store.js';
import type { Telemetry } from './telemetry/telemetry.js';
import type { Assistant, TurnInput, TurnResult } from './types.js';

export interface CliIo {
  input: Readable;
  output: Writable;
  /** ANSI dim for the cost and latency line. Default: whether output is a TTY. */
  color?: boolean;
  /** When given, the session is created here, so the agent loop finds it. */
  sessions?: SessionStore;
  telemetry?: Telemetry;
}

const EXIT_WORDS = new Set(['exit', 'quit', '/exit', '/quit']);

export function formatTurnMeta(result: TurnResult): string {
  const seconds = (result.trace.latencyMs / 1000).toFixed(1);
  const cost = result.trace.totalCostUsd;
  const costText = cost === null ? 'cost n/a' : `$${cost.toFixed(4)}`;
  return `${seconds} s · ${costText} · ${result.trace.toolCalls.length} tool call(s)`;
}

function isTty(stream: Writable): boolean {
  return 'isTTY' in stream && stream.isTTY === true;
}

/** Runs the chat until the input ends or the person types exit. */
export async function runCli(assistant: Assistant, io: CliIo): Promise<void> {
  const color = io.color ?? isTty(io.output);
  const dim = (text: string) => (color ? `\u001b[2m${text}\u001b[22m` : text);
  const write = (text: string) => {
    io.output.write(text);
  };

  const sessionId = io.sessions ? (await io.sessions.create()).id : randomUUID();
  const rl = createInterface({ input: io.input, terminal: false, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const nextLine = async (prompt: string): Promise<string | null> => {
    write(prompt);
    const next = await lines.next();
    return next.done ? null : String(next.value);
  };

  const turn = async (input: Omit<TurnInput, 'sessionId'>): Promise<TurnResult | null> => {
    try {
      const result = await assistant.handleTurn({ sessionId, ...input });
      io.telemetry?.record(result.trace);
      await io.sessions?.update(sessionId, {
        pendingHold: result.pendingHold,
        lastReply: result.reply,
      });
      write(`\n${result.reply}\n`);
      if (result.confirmedBookingRef) write(`Booking confirmed: ${result.confirmedBookingRef}\n`);
      write(`${dim(formatTurnMeta(result))}\n\n`);
      return result;
    } catch {
      write('\nThe assistant could not answer right now. Please try again.\n\n');
      return null;
    }
  };

  write('Booking assistant. Type your request, or "exit" to leave.\n\n');
  try {
    for (;;) {
      const line = await nextLine('> ');
      if (line === null) break;
      const message = line.trim();
      if (message === '') continue;
      if (EXIT_WORDS.has(message.toLowerCase())) break;

      let result = await turn({ message });
      // A hold waits for an explicit yes; ask until it is confirmed, declined or gone.
      while (result?.pendingHold) {
        const hold = result.pendingHold;
        const total = hold.total ? ` (${hold.total})` : '';
        const answer = await nextLine(`Confirm booking ${hold.bookingRef}${total}? [y/N] `);
        if (answer === null) return;
        const yes = /^\s*y(es)?\s*$/i.test(answer);
        result = await turn({
          action: yes ? { kind: 'confirm', bookingRef: hold.bookingRef } : { kind: 'decline' },
        });
        if (!yes) break;
      }
    }
  } finally {
    rl.close();
  }
}

function isAssistant(value: unknown): value is Assistant {
  return (
    typeof value === 'object' &&
    value !== null &&
    'handleTurn' in value &&
    typeof value.handleTurn === 'function'
  );
}

/**
 * Expected contract of ./assistant-factory.js: a named export `createAssistant()` returning an
 * Assistant, or a promise of one. A `close()` method on it, if any, is called on exit.
 */
async function main(): Promise<void> {
  const factoryPath = './assistant-factory.js';
  const factory: unknown = await import(factoryPath);
  const create =
    typeof factory === 'object' && factory !== null && 'createAssistant' in factory
      ? factory.createAssistant
      : undefined;
  if (typeof create !== 'function') {
    throw new Error('assistant-factory.js must export createAssistant()');
  }
  const assistant: unknown = await (create as () => unknown)();
  if (!isAssistant(assistant)) throw new Error('createAssistant() did not return an Assistant');
  try {
    await runCli(assistant, { input: process.stdin, output: process.stdout });
  } finally {
    if ('close' in assistant && typeof assistant.close === 'function') {
      await (assistant.close as () => Promise<void> | void)();
    }
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Chat failed.');
    process.exitCode = 1;
  });
}
