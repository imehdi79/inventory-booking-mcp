/**
 * HTTP API for the assistant, plus the static chat page.
 *
 *   POST /chat           { sessionId?, message }      -> ChatResponse
 *   POST /chat/confirm   { sessionId, bookingRef }    -> ChatResponse (UI confirm button)
 *   POST /chat/decline   { sessionId }                -> ChatResponse (UI "Not now" button)
 *   GET  /health, GET /metrics, GET / (chat page), GET /app.js, GET /style.css
 *
 * Errors are plain JSON `{ error, requestId }`: 400 bad body, 404 unknown session, 409 a turn
 * already running for the session, 413 body too large, 429 rate limited, 502 assistant failed.
 * Stack traces and internal error messages never reach the client.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import type { BlankEnv, BlankInput } from 'hono/types';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Telemetry } from '../telemetry/telemetry.js';
import { InMemorySessionStore } from '../sessions/store.js';
import type { SessionStore } from '../sessions/store.js';
import type { Assistant, PendingHold, TurnInput } from '../types.js';
import { RateLimiter } from './rate-limit.js';
import type { RateLimitOptions } from './rate-limit.js';

export interface ChatResponse {
  sessionId: string;
  reply: string;
  pendingHold: PendingHold | null;
  confirmedBookingRef: string | null;
  requestId: string;
  latencyMs: number;
  costUsd: number | null;
}

export interface ErrorResponse {
  error: string;
  requestId: string;
}

export interface CreateAppOptions {
  assistant: Assistant;
  telemetry: Telemetry;
  /** Defaults to a fresh in-memory store. Share it with the agent loop so both see one history. */
  sessions?: SessionStore;
  /** Per client IP and per session. `false` turns it off (tests, trusted callers). */
  rateLimit?: RateLimitOptions | false;
  /** Directory holding index.html, app.js and style.css. Defaults to ../web next to this file. */
  webDir?: string;
  /** Largest accepted request body in bytes. Default 16 KiB. */
  maxBodyBytes?: number;
  /**
   * Take the client IP from the first X-Forwarded-For entry. Only behind a proxy that sets it
   * (e.g. Traefik); otherwise anyone could pick their own rate-limit key. Default false.
   */
  trustProxy?: boolean;
}

/** Same limit as the agent loop's input check, so HTTP and the loop agree. */
export { MAX_MESSAGE_CHARS } from '../guardrails/input-checks.js';
import { MAX_MESSAGE_CHARS } from '../guardrails/input-checks.js';

const sessionIdSchema = z.string().trim().min(1).max(100);
const bookingRefSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,64}$/, 'must be a booking reference such as BK-1234');

const chatBody = z.object({
  sessionId: sessionIdSchema.optional(),
  message: z.string().trim().min(1, 'must not be empty').max(MAX_MESSAGE_CHARS),
});
const confirmBody = z.object({ sessionId: sessionIdSchema, bookingRef: bookingRefSchema });
const declineBody = z.object({ sessionId: sessionIdSchema });

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const defaultWebDir = fileURLToPath(new URL('../web/', import.meta.url));

type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<ParseResult<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, error: 'Request body must be JSON.' };
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return { ok: false, error: `Invalid request: ${where}${issue?.message ?? 'bad body'}.` };
}

function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    // No Node socket (e.g. app.request() in tests).
    return 'unknown';
  }
}

export function createApp(options: CreateAppOptions): Hono {
  const { assistant, telemetry } = options;
  const sessions = options.sessions ?? new InMemorySessionStore();
  const limiter = options.rateLimit === false ? null : new RateLimiter(options.rateLimit);
  const webDir = options.webDir ?? defaultWebDir;
  const trustProxy = options.trustProxy ?? false;
  const busy = new Set<string>();
  const staticCache = new Map<string, string>();

  const app = new Hono();

  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    await next();
  });

  const fail = (
    c: Context,
    status: 400 | 404 | 409 | 413 | 429 | 502,
    error: string,
    requestId = randomUUID(),
  ) => c.json<ErrorResponse>({ error, requestId }, status);

  const limited = (c: Context, key: string): Response | null => {
    if (!limiter) return null;
    const decision = limiter.hit(key);
    if (decision.allowed) return null;
    c.header('Retry-After', String(decision.retryAfterSec));
    return fail(c, 429, 'Too many requests. Please wait a moment and try again.');
  };

  const chatRoutes = new Hono();
  chatRoutes.use(
    '*',
    bodyLimit({
      maxSize: options.maxBodyBytes ?? 16 * 1024,
      onError: (c) => fail(c, 413, 'Request body is too large.'),
    }),
  );
  const ipLimit: MiddlewareHandler<BlankEnv, string, BlankInput> = async (c, next) => {
    const blocked = limited(c, `ip:${clientIp(c, trustProxy)}`);
    if (blocked) return blocked;
    await next();
  };
  chatRoutes.use('*', ipLimit);

  /** Runs one turn for an existing session and stores what the UI needs next time. */
  const runTurn = async (c: Context, input: TurnInput): Promise<Response> => {
    const { sessionId } = input;
    const blocked = limited(c, `session:${sessionId}`);
    if (blocked) return blocked;
    if (busy.has(sessionId)) {
      return fail(c, 409, 'The previous message is still being answered. Please wait for it.');
    }
    busy.add(sessionId);
    const requestId = randomUUID();
    const started = performance.now();
    try {
      const result = await assistant.handleTurn({ ...input, signal: c.req.raw.signal });
      telemetry.record(result.trace);
      await sessions.update(sessionId, {
        pendingHold: result.pendingHold,
        lastReply: result.reply,
      });
      c.header('X-Request-Id', result.trace.requestId);
      return c.json<ChatResponse>({
        sessionId,
        reply: result.reply,
        pendingHold: result.pendingHold,
        confirmedBookingRef: result.confirmedBookingRef,
        requestId: result.trace.requestId,
        latencyMs: result.trace.latencyMs,
        costUsd: result.trace.totalCostUsd,
      });
    } catch {
      // The error itself may hold engine or provider details: log nothing of it, tell nothing.
      telemetry.recordFailure({
        requestId,
        sessionId,
        latencyMs: Math.round(performance.now() - started),
      });
      c.header('X-Request-Id', requestId);
      return fail(
        c,
        502,
        'The assistant could not answer right now. Please try again in a moment.',
        requestId,
      );
    } finally {
      busy.delete(sessionId);
    }
  };

  chatRoutes.post('/', async (c) => {
    const body = await parseBody(c, chatBody);
    if (!body.ok) return fail(c, 400, body.error);
    // An unknown or expired id starts a new session: clients never choose their own session id.
    const existing = body.data.sessionId ? await sessions.get(body.data.sessionId) : undefined;
    const session = existing ?? (await sessions.create());
    return runTurn(c, { sessionId: session.id, message: body.data.message });
  });

  chatRoutes.post('/confirm', async (c) => {
    const body = await parseBody(c, confirmBody);
    if (!body.ok) return fail(c, 400, body.error);
    const session = await sessions.get(body.data.sessionId);
    if (!session) return fail(c, 404, 'This chat has expired. Please start again.');
    return runTurn(c, {
      sessionId: session.id,
      action: { kind: 'confirm', bookingRef: body.data.bookingRef },
    });
  });

  chatRoutes.post('/decline', async (c) => {
    const body = await parseBody(c, declineBody);
    if (!body.ok) return fail(c, 400, body.error);
    const session = await sessions.get(body.data.sessionId);
    if (!session) return fail(c, 404, 'This chat has expired. Please start again.');
    return runTurn(c, { sessionId: session.id, action: { kind: 'decline' } });
  });

  app.route('/chat', chatRoutes);

  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.get('/metrics', (c) => c.json(telemetry.metrics()));

  for (const [path, { file, type }] of Object.entries(STATIC_FILES)) {
    app.get(path, async (c) => {
      let body = staticCache.get(file);
      if (body === undefined) {
        try {
          body = await readFile(join(webDir, file), 'utf8');
        } catch {
          return c.text('Not found', 404);
        }
        staticCache.set(file, body);
      }
      c.header('Content-Type', type);
      c.header('Cache-Control', 'no-cache');
      if (file === 'index.html') {
        c.header('Content-Security-Policy', PAGE_CSP);
        c.header('X-Frame-Options', 'DENY');
      }
      return c.body(body);
    });
  }

  app.notFound((c) => c.json({ error: 'Not found.' }, 404));
  app.onError((_err, c) => c.json({ error: 'Internal error.' }, 500));

  return app;
}
