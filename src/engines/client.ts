import { z } from 'zod';
import type { EngineAuth } from '../config.js';
import {
  EngineConfigError,
  EngineContractError,
  EngineError,
  EngineUnavailableError,
  type EngineName,
} from './errors.js';
import { DemoUser, LoginResponse, Problem, type Me } from './schemas.js';

export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

export interface EngineClientOptions {
  name: EngineName;
  baseUrl: string;
  auth: EngineAuth;
  timeoutMs?: number;
  fetch?: FetchLike;
  now?: () => number;
}

type Query = Record<string, string | number | boolean | undefined>;

/** What the engines accept as an Idempotency-Key. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;

export interface PostResult<T> {
  data: T;
  /** The engine answered from its idempotency store: this key was used before, nothing new ran. */
  replayed: boolean;
}

interface Session {
  token: string;
  expiresAtMs: number;
  user: Me;
}

/** Log in again this long before the token expires, so a request never races the expiry. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * HTTP client for one engine: logs in as the configured user, keeps the token in memory,
 * logs in again once when the engine answers 401, and turns problem+json errors into
 * EngineError. Responses are validated against the given zod schema.
 */
export class EngineClient {
  readonly name: EngineName;
  private readonly baseUrl: string;
  private readonly auth: EngineAuth;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private session: Session | undefined;
  private pendingLogin: Promise<Session> | undefined;

  constructor(opts: EngineClientOptions) {
    this.name = opts.name;
    this.baseUrl = opts.baseUrl;
    this.auth = opts.auth;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
  }

  /** The user this client acts as, e.g. for "prices shown are what Alex Agent may see". */
  async whoAmI(): Promise<Me> {
    return (await this.getSession()).user;
  }

  async get<S extends z.ZodType>(path: string, schema: S, query?: Query): Promise<z.infer<S>> {
    const first = await this.getSession();
    let res = await this.send('GET', path, { query, token: first.token });
    if (res.status === 401) {
      // Token revoked or expired early (for example after the nightly demo reset): one fresh login.
      this.session = undefined;
      const fresh = await this.getSession();
      res = await this.send('GET', path, { query, token: fresh.token });
    }
    return this.read(res, path, schema);
  }

  /**
   * A state-changing request. The engines require an Idempotency-Key on every such POST and answer
   * a repeat of the same key with the first result, so a retry after a timeout never acts twice.
   * A 401 is retried once after a fresh login, like get(): the engine rejected it before running it.
   */
  async post<S extends z.ZodType>(
    path: string,
    body: unknown,
    schema: S,
    opts: { idempotencyKey: string },
  ): Promise<PostResult<z.infer<S>>> {
    if (!IDEMPOTENCY_KEY.test(opts.idempotencyKey)) {
      throw new Error(`Invalid Idempotency-Key for ${path}: use 8 to 128 of [A-Za-z0-9_-].`);
    }
    const headers = { 'idempotency-key': opts.idempotencyKey };
    const first = await this.getSession();
    let res = await this.send('POST', path, { body, token: first.token, headers });
    if (res.status === 401) {
      this.session = undefined;
      const fresh = await this.getSession();
      res = await this.send('POST', path, { body, token: fresh.token, headers });
    }
    const replayed = res.headers.get('idempotent-replayed') === 'true';
    return { data: await this.read(res, path, schema), replayed };
  }

  private async getSession(): Promise<Session> {
    if (this.session && this.session.expiresAtMs - EXPIRY_MARGIN_MS > this.now()) {
      return this.session;
    }
    // Parallel tool calls share one login instead of each starting their own.
    this.pendingLogin ??= this.login().finally(() => {
      this.pendingLogin = undefined;
    });
    this.session = await this.pendingLogin;
    return this.session;
  }

  private async login(): Promise<Session> {
    let res: Response;
    let path: string;
    if (this.auth.kind === 'password') {
      path = '/auth/login';
      res = await this.send('POST', path, {
        body: { email: this.auth.email, password: this.auth.password },
      });
    } else {
      const users = await this.read(
        await this.send('GET', '/auth/demo-users', {}),
        '/auth/demo-users',
        z.array(DemoUser),
      );
      const email = this.auth.email.toLowerCase();
      const user = users.find((u) => u.email.toLowerCase() === email);
      if (!user) {
        throw new EngineConfigError(
          `No demo user ${this.auth.email} on the ${this.name} engine. ` +
            `Demo users: ${users.map((u) => u.email).join(', ')}.`,
        );
      }
      path = '/auth/demo-login';
      res = await this.send('POST', path, { body: { userId: user.id } });
    }
    const login = await this.read(res, path, LoginResponse);
    const expiresAtMs = Date.parse(login.expiresAt);
    return {
      token: login.token,
      expiresAtMs: Number.isNaN(expiresAtMs) ? this.now() + 15 * 60_000 : expiresAtMs,
      user: login.user,
    };
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    opts: {
      query?: Query | undefined;
      body?: unknown;
      token?: string;
      headers?: Record<string, string>;
    },
  ): Promise<Response> {
    const url = new URL(path, `${this.baseUrl}/`);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { accept: 'application/json', ...opts.headers };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body: opts.body === undefined ? null : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new EngineUnavailableError(this.name, this.baseUrl, cause);
    }
  }

  private async read<S extends z.ZodType>(
    res: Response,
    path: string,
    schema: S,
  ): Promise<z.infer<S>> {
    const text = await res.text();
    let json: unknown;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const problem = Problem.safeParse(json);
      throw new EngineError(
        this.name,
        res.status,
        problem.success ? problem.data : undefined,
        this.session ? describeUser(this.session.user) : undefined,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new EngineContractError(this.name, path, z.prettifyError(parsed.error));
    }
    return parsed.data;
  }
}

/** "Carl Clerk (clerk)" */
export function describeUser(user: Me): string {
  const roles = [...new Set(user.roles.map((r) => r.role))].join(', ');
  return roles ? `${user.name} (${roles})` : user.name;
}
