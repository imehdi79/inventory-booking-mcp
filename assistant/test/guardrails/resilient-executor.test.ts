import { describe, expect, it } from 'vitest';
import {
  CIRCUIT_OPEN_MESSAGE,
  isTransientFailure,
  ResilientExecutor,
} from '../../src/guardrails/resilient-executor.js';
import type { ToolCall, ToolExecutor, ToolOutcome, ToolSpec } from '../../src/types.js';

const OK: ToolOutcome = { content: 'ok', isError: false };
const TIMEOUT: ToolOutcome = { content: 'slow', isError: true, errorKind: 'timeout' };
const UNREACHABLE: ToolOutcome = {
  content:
    "Can't reach the booking engine at https://x (the request failed). Try again in a minute.",
  isError: true,
  errorKind: 'engine',
};
const REFUSED: ToolOutcome = {
  content: 'No availability for these dates.',
  isError: true,
  errorKind: 'engine',
};

type Step = ToolOutcome | 'hang' | 'throw';

/** Plays back a script of outcomes and counts calls per tool. */
class ScriptedExecutor implements ToolExecutor {
  readonly calls: string[] = [];
  constructor(private readonly steps: Step[]) {}
  listTools(): Promise<ToolSpec[]> {
    return Promise.resolve([]);
  }
  call(call: ToolCall, signal?: AbortSignal): Promise<ToolOutcome> {
    this.calls.push(call.name);
    const step = this.steps.shift() ?? OK;
    if (step === 'throw') return Promise.reject(new Error('boom'));
    if (step === 'hang') {
      // Ignores the signal on purpose: the wrapper must still come back.
      void signal;
      return new Promise<ToolOutcome>(() => undefined);
    }
    return Promise.resolve(step);
  }
}

const read: ToolCall = { id: '1', name: 'search_availability', args: {} };
const hold: ToolCall = { id: '2', name: 'hold_room', args: {} };
const confirm: ToolCall = { id: '3', name: 'confirm_booking', args: { bookingRef: 'BK-1' } };

describe('ResilientExecutor', () => {
  it('times out a call that never answers, even if the inner executor ignores the signal', async () => {
    const inner = new ScriptedExecutor(['hang', 'hang']);
    const exec = new ResilientExecutor(inner, { timeoutMs: 20 });
    const outcome = await exec.call(read);
    expect(outcome).toMatchObject({ isError: true, errorKind: 'timeout' });
    expect(inner.calls).toHaveLength(2); // the one retry for a read
  });

  it('retries a read tool once on a transient failure', async () => {
    const inner = new ScriptedExecutor([TIMEOUT, OK]);
    const outcome = await new ResilientExecutor(inner).call(read);
    expect(outcome).toEqual(OK);
    expect(inner.calls).toEqual(['search_availability', 'search_availability']);
  });

  it('retries only once', async () => {
    const inner = new ScriptedExecutor([UNREACHABLE, UNREACHABLE, OK]);
    const outcome = await new ResilientExecutor(inner).call(read);
    expect(outcome).toEqual(UNREACHABLE);
    expect(inner.calls).toHaveLength(2);
  });

  it('does not retry an engine refusal', async () => {
    const inner = new ScriptedExecutor([REFUSED, OK]);
    expect(await new ResilientExecutor(inner).call(read)).toEqual(REFUSED);
    expect(inner.calls).toHaveLength(1);
  });

  it.each([hold, confirm])('never retries $name, even when told it is read-only', async (call) => {
    const inner = new ScriptedExecutor([TIMEOUT, OK]);
    const exec = new ResilientExecutor(inner, { isReadOnly: () => true });
    const outcome = await exec.call(call);
    expect(outcome).toMatchObject({ isError: true, errorKind: 'timeout' });
    expect(inner.calls).toEqual([call.name]);
  });

  it('tells the model a timed-out write may have gone through', async () => {
    const exec = new ResilientExecutor(new ScriptedExecutor(['hang']), { timeoutMs: 20 });
    const outcome = await exec.call(confirm);
    expect(outcome.content).toContain('may or may not have gone through');
  });

  it('does not retry tools it does not know to be read-only', async () => {
    const inner = new ScriptedExecutor([TIMEOUT, OK]);
    await new ResilientExecutor(inner).call({ id: '9', name: 'new_tool', args: {} });
    expect(inner.calls).toHaveLength(1);
  });

  it('turns a thrown error into an internal outcome', async () => {
    const outcome = await new ResilientExecutor(new ScriptedExecutor(['throw', 'throw'])).call(
      read,
    );
    expect(outcome).toMatchObject({ isError: true, errorKind: 'internal' });
    expect(outcome.content).not.toContain('boom');
  });

  it('opens the circuit after N consecutive transient failures, then lets one trial through', async () => {
    let now = 0;
    const inner = new ScriptedExecutor([TIMEOUT, TIMEOUT, TIMEOUT, OK]);
    const exec = new ResilientExecutor(inner, {
      failureThreshold: 3,
      cooldownMs: 1_000,
      now: () => now,
    });
    for (let i = 0; i < 3; i += 1) await exec.call(hold);
    expect(exec.circuitState).toBe('open');

    const blocked = await exec.call(read);
    expect(blocked).toEqual({ content: CIRCUIT_OPEN_MESSAGE, isError: true, errorKind: 'engine' });
    expect(inner.calls).toHaveLength(3);

    now = 1_000;
    expect(exec.circuitState).toBe('half_open');
    expect(await exec.call(read)).toEqual(OK);
    expect(exec.circuitState).toBe('closed');
  });

  it('re-opens at once when the half-open trial fails', async () => {
    let now = 0;
    const inner = new ScriptedExecutor([TIMEOUT, TIMEOUT]);
    const exec = new ResilientExecutor(inner, {
      failureThreshold: 1,
      cooldownMs: 10,
      now: () => now,
    });
    await exec.call(hold);
    now = 10;
    await exec.call(hold);
    expect(exec.circuitState).toBe('open');
  });

  it('resets the failure count on any answer from the engine', async () => {
    const inner = new ScriptedExecutor([TIMEOUT, REFUSED, TIMEOUT, TIMEOUT]);
    const exec = new ResilientExecutor(inner, { failureThreshold: 3 });
    for (let i = 0; i < 4; i += 1) await exec.call(hold);
    expect(exec.circuitState).toBe('closed');
  });

  it('neither retries nor counts a call the person cancelled', async () => {
    const controller = new AbortController();
    const inner: ToolExecutor = {
      listTools: () => Promise.resolve([]),
      call: () => {
        controller.abort();
        return Promise.resolve({ content: 'cancelled', isError: true, errorKind: 'internal' });
      },
    };
    const exec = new ResilientExecutor(inner, { failureThreshold: 1 });
    await exec.call(read, controller.signal);
    expect(exec.circuitState).toBe('closed');
  });
});

describe('isTransientFailure', () => {
  it('counts timeouts, broken connections and an unreachable engine', () => {
    expect(isTransientFailure(TIMEOUT)).toBe(true);
    expect(isTransientFailure(UNREACHABLE)).toBe(true);
    expect(isTransientFailure({ content: 'x', isError: true, errorKind: 'internal' })).toBe(true);
  });
  it('does not count answers', () => {
    expect(isTransientFailure(OK)).toBe(false);
    expect(isTransientFailure(REFUSED)).toBe(false);
    expect(isTransientFailure({ content: 'x', isError: true, errorKind: 'guardrail' })).toBe(false);
    expect(isTransientFailure({ content: 'x', isError: true, errorKind: 'invalid_input' })).toBe(
      false,
    );
  });
});
