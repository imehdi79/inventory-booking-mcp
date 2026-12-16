import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import type { ChatResponse, CreateAppOptions, ErrorResponse } from '../../src/http/app.js';
import { InMemorySessionStore } from '../../src/sessions/store.js';
import { Telemetry } from '../../src/telemetry/telemetry.js';
import type { MetricsSnapshot } from '../../src/telemetry/telemetry.js';
import { FakeAssistant, HOLD } from './fake-assistant.js';

function setup(overrides: Partial<CreateAppOptions> = {}) {
  const lines: string[] = [];
  const assistant = overrides.assistant ?? new FakeAssistant();
  const telemetry = new Telemetry({ write: (l) => lines.push(l) });
  const sessions = new InMemorySessionStore();
  const app = createApp({ assistant, telemetry, sessions, rateLimit: false, ...overrides });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { app, assistant, telemetry, sessions, lines, post };
}

describe('POST /chat', () => {
  it('starts a session, runs a turn and returns the reply, hold, cost and latency', async () => {
    const { post, assistant, sessions, lines } = setup();
    const res = await post('/chat', { message: 'A room for two next Friday' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ChatResponse;

    expect(body.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body).toMatchObject({
      reply: 'I found a double room and held it for 15 minutes.',
      pendingHold: HOLD,
      confirmedBookingRef: null,
      latencyMs: 640,
      costUsd: 0.0042,
    });
    expect(res.headers.get('x-request-id')).toBe(body.requestId);
    expect((assistant as FakeAssistant).inputs[0]).toMatchObject({
      sessionId: body.sessionId,
      message: 'A room for two next Friday',
    });

    const stored = await sessions.get(body.sessionId);
    expect(stored).toMatchObject({ pendingHold: HOLD, lastReply: body.reply });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('next Friday');
  });

  it('keeps an existing session and replaces an unknown one with a fresh id', async () => {
    const { post } = setup();
    const first = (await (await post('/chat', { message: 'hi' })).json()) as ChatResponse;
    const second = (await (
      await post('/chat', { sessionId: first.sessionId, message: 'again' })
    ).json()) as ChatResponse;
    expect(second.sessionId).toBe(first.sessionId);

    const forged = (await (
      await post('/chat', { sessionId: 'chosen-by-client', message: 'hi' })
    ).json()) as ChatResponse;
    expect(forged.sessionId).not.toBe('chosen-by-client');
  });

  it.each([
    ['not JSON', '{nope', 'Request body must be JSON.'],
    ['missing message', {}, 'message'],
    ['empty message', { message: '   ' }, 'must not be empty'],
    ['too long message', { message: 'x'.repeat(4001) }, 'message'],
    ['wrong type', { message: 42 }, 'message'],
  ])('rejects %s with 400 and a plain JSON error', async (_name, body, fragment) => {
    const { post, assistant } = setup();
    const res = await post('/chat', body);
    expect(res.status).toBe(400);
    const err = (await res.json()) as ErrorResponse;
    expect(err.error).toContain(fragment);
    expect(err.requestId).toBeTruthy();
    expect((assistant as FakeAssistant).inputs).toHaveLength(0);
  });

  it('rejects an oversized body with 413', async () => {
    const { post } = setup({ maxBodyBytes: 1024 });
    const res = await post('/chat', { message: 'x'.repeat(3000) });
    expect(res.status).toBe(413);
    expect(((await res.json()) as ErrorResponse).error).toContain('too large');
  });

  it('returns 502 with a plain message and no stack when the assistant fails', async () => {
    const assistant = new FakeAssistant(() => {
      throw new Error('ProviderError: 529 overloaded at /srv/app/provider.ts:42 key=sk-ant-secret');
    });
    const { post, lines, telemetry } = setup({ assistant });
    const res = await post('/chat', { message: 'hello' });
    expect(res.status).toBe(502);
    const text = await res.text();
    const err = JSON.parse(text) as ErrorResponse;
    expect(err.error).toBe(
      'The assistant could not answer right now. Please try again in a moment.',
    );
    expect(err.requestId).toBe(res.headers.get('x-request-id'));
    for (const leak of ['overloaded', 'provider.ts', 'sk-ant', 'stack', 'at ']) {
      expect(text).not.toContain(leak);
    }
    expect(lines.join('')).not.toContain('sk-ant');
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      event: 'turn_failed',
      requestId: err.requestId,
    });
    expect(telemetry.metrics().failedTurns).toBe(1);
  });

  it('refuses a second turn for a session while one is running (409)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const assistant = new FakeAssistant(async () => {
      calls += 1;
      if (calls === 2) await gate;
      return { reply: 'ok', pendingHold: null, confirmedBookingRef: null };
    });
    const { post } = setup({ assistant });
    const { sessionId } = (await (await post('/chat', { message: 'a' })).json()) as ChatResponse;

    const slow = post('/chat', { sessionId, message: 'b' });
    await new Promise((r) => setTimeout(r, 10));
    const blocked = await post('/chat', { sessionId, message: 'c' });
    expect(blocked.status).toBe(409);
    release();
    expect((await slow).status).toBe(200);
  });
});

describe('confirm and decline', () => {
  it('passes a confirm action with the booking ref', async () => {
    const { post, assistant, sessions } = setup();
    const { sessionId } = (await (await post('/chat', { message: 'room' })).json()) as ChatResponse;

    const res = await post('/chat/confirm', { sessionId, bookingRef: 'BK-1001' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ChatResponse;
    expect(body).toMatchObject({ sessionId, confirmedBookingRef: 'BK-1001', pendingHold: null });

    const input = (assistant as FakeAssistant).inputs[1];
    expect(input?.action).toEqual({ kind: 'confirm', bookingRef: 'BK-1001' });
    expect(input?.message).toBeUndefined();
    expect((await sessions.get(sessionId))?.pendingHold).toBeNull();
  });

  it('passes a decline action', async () => {
    const { post, assistant } = setup();
    const { sessionId } = (await (await post('/chat', { message: 'room' })).json()) as ChatResponse;
    const res = await post('/chat/decline', { sessionId });
    expect(res.status).toBe(200);
    expect((assistant as FakeAssistant).inputs[1]?.action).toEqual({ kind: 'decline' });
  });

  it('validates the confirm body and rejects unknown sessions', async () => {
    const { post, assistant } = setup();
    expect((await post('/chat/confirm', { sessionId: 'x' })).status).toBe(400);
    expect((await post('/chat/confirm', { sessionId: 'x', bookingRef: 'BK 1; drop' })).status).toBe(
      400,
    );
    expect((await post('/chat/decline', {})).status).toBe(400);

    const gone = await post('/chat/confirm', { sessionId: 'unknown', bookingRef: 'BK-1' });
    expect(gone.status).toBe(404);
    expect((await post('/chat/decline', { sessionId: 'unknown' })).status).toBe(404);
    expect((assistant as FakeAssistant).inputs).toHaveLength(0);
  });
});

describe('rate limit', () => {
  it('answers 429 with Retry-After past the limit per client', async () => {
    const { post } = setup({ rateLimit: { limit: 3, windowMs: 60_000 } });
    for (let i = 0; i < 3; i += 1) {
      expect((await post('/chat', { message: `m${i}` })).status).toBe(200);
    }
    const res = await post('/chat', { message: 'one too many' });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await res.json()) as ErrorResponse).error).toContain('Too many requests');
  });

  it('limits each session even across client addresses', async () => {
    const { post } = setup({ rateLimit: { limit: 2, windowMs: 60_000 }, trustProxy: true });
    const ip = (n: number) => ({ 'X-Forwarded-For': `10.0.0.${n}` });
    const { sessionId } = (await (
      await post('/chat', { message: 'a' }, ip(1))
    ).json()) as ChatResponse;
    expect((await post('/chat', { sessionId, message: 'b' }, ip(2))).status).toBe(200);
    expect((await post('/chat', { sessionId, message: 'c' }, ip(3))).status).toBe(429);
    expect((await post('/chat', { message: 'other chat' }, ip(4))).status).toBe(200);
  });

  it('allows requests again after the window', async () => {
    let now = 0;
    const { post } = setup({ rateLimit: { limit: 1, windowMs: 1000, now: () => now } });
    expect((await post('/chat', { message: 'a' })).status).toBe(200);
    expect((await post('/chat', { message: 'b' })).status).toBe(429);
    now = 1000;
    expect((await post('/chat', { message: 'c' })).status).toBe(200);
  });
});

describe('GET routes', () => {
  it('reports health', async () => {
    const { app } = setup();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('exposes the aggregated metrics', async () => {
    const { app, post } = setup();
    await post('/chat', { message: 'one' });
    await post('/chat', { message: 'two' });
    const m = (await (await app.request('/metrics')).json()) as MetricsSnapshot;
    expect(m.turns).toBe(2);
    expect(m.latencyMs.p50).toBe(640);
    expect(m.cost.totalUsd).toBeCloseTo(0.0084);
  });

  it('serves the chat page with a strict CSP, plus its script and styles', async () => {
    const { app } = setup();
    const page = await app.request('/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await page.text();
    expect(html).toContain('<title>Booking assistant</title>');
    expect(html).toContain('src="/app.js"');

    const js = await app.request('/app.js');
    expect(js.headers.get('content-type')).toContain('javascript');
    const source = await js.text();
    expect(source).not.toContain('innerHTML');
    expect((await app.request('/style.css')).headers.get('content-type')).toContain('text/css');
  });

  it('serves from a custom web directory and 404s on other paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'web-'));
    await writeFile(join(dir, 'index.html'), '<p>custom</p>');
    const { app } = setup({ webDir: dir });
    expect(await (await app.request('/')).text()).toBe('<p>custom</p>');
    expect((await app.request('/app.js')).status).toBe(404);
    expect((await app.request('/../package.json')).status).toBe(404);
    expect((await app.request('/nope')).status).toBe(404);
  });
});
