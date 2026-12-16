/**
 * Conversation sessions: history, the hold waiting for a yes, and the last reply.
 *
 * The interface is async and small (create, get, update, delete) on purpose, so a Redis
 * implementation can replace the in-memory one later (one JSON value per key, EXPIRE for the
 * idle TTL) without touching its callers. Only the in-memory store exists for now.
 */
import { randomUUID } from 'node:crypto';
import type { Message, PendingHold } from '../types.js';

export interface Session {
  /** Random, unguessable id (crypto.randomUUID). It is the only key to the conversation. */
  id: string;
  history: Message[];
  pendingHold: PendingHold | null;
  lastReply: string | null;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
}

/** The fields a caller may change. Each one given replaces the stored value. */
export type SessionPatch = Partial<Pick<Session, 'history' | 'pendingHold' | 'lastReply'>>;

export interface SessionStore {
  /** Starts an empty session with a fresh random id. */
  create(): Promise<Session>;
  /** The session, or undefined when it never existed or has expired. Counts as activity. */
  get(id: string): Promise<Session | undefined>;
  /**
   * Applies a patch and returns the updated session, or undefined when it is gone. A patch (not
   * a whole session) keeps concurrent writers from overwriting each other's fields.
   */
  update(id: string, patch: SessionPatch): Promise<Session | undefined>;
  delete(id: string): Promise<void>;
}

export interface InMemorySessionStoreOptions {
  /** Idle time after which a session expires. Default 30 minutes. */
  ttlMs?: number;
  /** Most sessions kept; the least recently used one is dropped beyond this. Default 10,000. */
  maxSessions?: number;
  /** Clock in epoch milliseconds, injectable for tests. */
  now?: () => number;
  /** Id generator, injectable for tests. */
  newId?: () => string;
}

export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 10_000;

/**
 * Sessions in a Map whose insertion order is the recency order: every access moves the entry to
 * the end, so the first entry is always the least recently used. Values are cloned on the way in
 * and out, like a remote store would, so callers can't change stored state by accident.
 */
export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: InMemorySessionStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  /** Live sessions (expired ones are swept first). */
  get size(): number {
    this.sweep();
    return this.sessions.size;
  }

  create(): Promise<Session> {
    this.sweep();
    const at = this.now();
    let id = this.newId();
    while (this.sessions.has(id)) id = this.newId();
    const session: Session = {
      id,
      history: [],
      pendingHold: null,
      lastReply: null,
      createdAt: at,
      updatedAt: at,
    };
    this.sessions.set(id, session);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next();
      if (oldest.done) break;
      this.sessions.delete(oldest.value);
    }
    return Promise.resolve(structuredClone(session));
  }

  get(id: string): Promise<Session | undefined> {
    const session = this.touch(id);
    return Promise.resolve(session ? structuredClone(session) : undefined);
  }

  update(id: string, patch: SessionPatch): Promise<Session | undefined> {
    const session = this.touch(id);
    if (!session) return Promise.resolve(undefined);
    if (patch.history !== undefined) session.history = structuredClone(patch.history);
    if (patch.pendingHold !== undefined) session.pendingHold = structuredClone(patch.pendingHold);
    if (patch.lastReply !== undefined) session.lastReply = patch.lastReply;
    return Promise.resolve(structuredClone(session));
  }

  delete(id: string): Promise<void> {
    this.sessions.delete(id);
    return Promise.resolve();
  }

  /** Returns the live session and marks it as just used, or drops it if it has expired. */
  private touch(id: string): Session | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const at = this.now();
    this.sessions.delete(id);
    if (this.isExpired(session, at)) return undefined;
    session.updatedAt = at;
    this.sessions.set(id, session);
    return session;
  }

  private isExpired(session: Session, at: number): boolean {
    return at - session.updatedAt >= this.ttlMs;
  }

  /** Drops expired sessions from the front; recency order means they are all there. */
  private sweep(): void {
    const at = this.now();
    for (const [id, session] of this.sessions) {
      if (!this.isExpired(session, at)) break;
      this.sessions.delete(id);
    }
  }
}
