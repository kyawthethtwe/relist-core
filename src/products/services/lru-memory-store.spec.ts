import { createCache } from 'cache-manager';
import { Keyv } from 'keyv';
import { LruMemoryStore } from './lru-memory-store';

describe('LruMemoryStore', () => {
  it('evicts the least recently used key once full', () => {
    const store = new LruMemoryStore<number>(2);
    store.set('a', 1);
    store.set('b', 2);
    // Reading "a" makes "b" the least recently used
    expect(store.get('a')).toBe(1);
    store.set('c', 3);

    expect([...store.keys()]).toEqual(['a', 'c']);
    expect(store.get('b')).toBeUndefined();
  });

  it('overwriting a key does not grow the store', () => {
    const store = new LruMemoryStore<number>(2);
    store.set('a', 1);
    store.set('a', 2);

    expect(store.size).toBe(1);
    expect(store.get('a')).toBe(2);
  });

  it('rejects a size that would not bound anything', () => {
    expect(() => new LruMemoryStore(0)).toThrow();
    expect(() => new LruMemoryStore(Number.POSITIVE_INFINITY)).toThrow();
  });

  // The way products.module wires it: cache-manager 6 ignores `max`, so the
  // store is the only bound
  it('bounds a cache-manager cache', async () => {
    const store = new LruMemoryStore(3);
    const cache = createCache({ stores: [new Keyv({ store })], ttl: 60_000 });

    for (let i = 0; i < 10; i++) {
      await cache.set(`key-${i}`, { i });
    }

    expect(store.size).toBe(3);
    await expect(cache.get('key-9')).resolves.toEqual({ i: 9 });
    await expect(cache.get('key-0')).resolves.toBeNull();
  });
});
