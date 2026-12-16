import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { InMemorySessionStore } from '../../src/sessions/store.js';
import { Telemetry } from '../../src/telemetry/telemetry.js';
import { FakeAssistant } from './fake-assistant.js';

async function run(lines: string[], assistant = new FakeAssistant(), color = false) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
  });
  input.end(lines.map((l) => `${l}\n`).join(''));
  const sessions = new InMemorySessionStore();
  const logLines: string[] = [];
  const telemetry = new Telemetry({ write: (l) => logLines.push(l) });
  await runCli(assistant, { input, output, color, sessions, telemetry });
  return { text, assistant, sessions, logLines, telemetry };
}

describe('runCli', () => {
  it('asks to confirm a hold and sends the confirm action on yes', async () => {
    const { text, assistant, telemetry } = await run(['A room for two', 'y']);
    expect(text).toContain('I found a double room');
    expect(text).toContain('Confirm booking BK-1001 (€188.50)? [y/N]');
    expect(text).toContain('Booking confirmed: BK-1001');
    expect(text).toContain('0.6 s · $0.0042');
    expect(assistant.inputs.map((i) => i.action ?? i.message)).toEqual([
      'A room for two',
      { kind: 'confirm', bookingRef: 'BK-1001' },
    ]);
    expect(assistant.inputs[0]?.sessionId).toBe(assistant.inputs[1]?.sessionId);
    expect(telemetry.metrics().turns).toBe(2);
  });

  it('declines on anything but yes, and the default is no', async () => {
    const { assistant } = await run(['A room', '', 'thanks', 'exit']);
    expect(assistant.inputs.map((i) => i.action ?? i.message)).toEqual([
      'A room',
      { kind: 'decline' },
      'thanks',
      { kind: 'decline' },
    ]);
  });

  it('stops at exit and skips blank lines', async () => {
    const { assistant } = await run(['', '   ', 'quit', 'hello']);
    expect(assistant.inputs).toHaveLength(0);
  });

  it('creates its session in the store so the agent loop can find it', async () => {
    const { assistant, sessions } = await run(['hi', 'n']);
    const sessionId = assistant.inputs[0]?.sessionId ?? '';
    expect(await sessions.get(sessionId)).toMatchObject({ pendingHold: null });
  });

  it('dims the meta line only with color on', async () => {
    const dimmed = await run(['hi', 'n'], new FakeAssistant(), true);
    expect(dimmed.text).toContain('\u001b[2m0.6 s');
    const plain = await run(['hi', 'n']);
    expect(plain.text).not.toContain('\u001b[');
  });

  it('reports an assistant failure without details and keeps going', async () => {
    let calls = 0;
    const assistant = new FakeAssistant(() => {
      calls += 1;
      if (calls === 1) throw new Error('secret internal detail');
      return { reply: 'second answer', pendingHold: null, confirmedBookingRef: null };
    });
    const { text } = await run(['first', 'second'], assistant);
    expect(text).toContain('could not answer right now');
    expect(text).not.toContain('secret internal detail');
    expect(text).toContain('second answer');
  });

  it('shows cost n/a when the cost is unknown', async () => {
    const assistant = new FakeAssistant();
    const original = assistant.handleTurn.bind(assistant);
    assistant.handleTurn = async (input) => {
      const result = await original(input);
      return { ...result, pendingHold: null, trace: { ...result.trace, totalCostUsd: null } };
    };
    const { text } = await run(['hi'], assistant);
    expect(text).toContain('cost n/a');
  });
});
