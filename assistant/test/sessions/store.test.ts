import { describe, expect, it } from 'vitest';
import { InMemorySessionStore } from '../../src/sessions/store.js';

function clock(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('InMemorySessionStore', () => {
  it('creates sessions with random uuid ids and empty state', async () => {
    const store = new InMemorySessionStore();
    const a = await store.create();
    const b = await store.create();
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.id).not.toBe(b.id);
    expect(a).toMatchObject({ history: [], pendingHold: null, lastReply: null });
  });

  it('applies patches and returns copies that callers cannot mutate', async () => {
    const store = new InMemorySessionStore();
    const { id } = await store.create();
    const hold = { bookingRef: 'BK-1', summary: 'Double room', expiresAt: 'x', total: '€90' };
    await store.update(id, { history: [{ role: 'user', content: 'hi' }], pendingHold: hold });
    await store.update(id, { lastReply: 'hello' });

    const got = await store.get(id);
    expect(got).toMatchObject({ pendingHold: hold, lastReply: 'hello' });
    expect(got?.history).toEqual([{ role: 'user', content: 'hi' }]);

    got?.history.push({ role: 'user', content: 'mutated' });
    expect((await store.get(id))?.history).toHaveLength(1);

    await store.update(id, { pendingHold: null });
    expect((await store.get(id))?.pendingHold).toBeNull();
  });

  it('expires a session after the idle TTL, and activity extends it', async () => {
    const c = clock();
    const store = new InMemorySessionStore({ ttlMs: 1000, now: c.now });
    const { id } = await store.create();

    c.advance(900);
    expect(await store.get(id)).toBeDefined();
    c.advance(900);
    expect(await store.update(id, { lastReply: 'still here' })).toBeDefined();
    c.advance(1000);
    expect(await store.get(id)).toBeUndefined();
    expect(await store.update(id, { lastReply: 'gone' })).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('uses a 30 minute idle TTL by default', async () => {
    const c = clock();
    const store = new InMemorySessionStore({ now: c.now });
    const { id } = await store.create();
    c.advance(29 * 60 * 1000);
    expect(await store.get(id)).toBeDefined();
    c.advance(30 * 60 * 1000);
    expect(await store.get(id)).toBeUndefined();
  });

  it('evicts the least recently used session beyond maxSessions', async () => {
    const c = clock();
    const store = new InMemorySessionStore({ maxSessions: 2, now: c.now });
    const a = await store.create();
    c.advance(1);
    const b = await store.create();
    c.advance(1);
    await store.get(a.id); // a is now more recent than b
    c.advance(1);
    const d = await store.create();

    expect(store.size).toBe(2);
    expect(await store.get(b.id)).toBeUndefined();
    expect(await store.get(a.id)).toBeDefined();
    expect(await store.get(d.id)).toBeDefined();
  });

  it('sweeps expired sessions when creating new ones', async () => {
    const c = clock();
    const store = new InMemorySessionStore({ ttlMs: 100, now: c.now });
    await store.create();
    await store.create();
    c.advance(100);
    await store.create();
    expect(store.size).toBe(1);
  });

  it('deletes sessions', async () => {
    const store = new InMemorySessionStore();
    const { id } = await store.create();
    await store.delete(id);
    expect(await store.get(id)).toBeUndefined();
  });
});
