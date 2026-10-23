// A Map that holds at most `maxEntries` keys and evicts the least recently
// used one when it overflows.
//
// cache-manager 6 keeps entries in a plain Map unless it is given a store,
// and the `max` option that cache-manager 5 honoured is silently ignored.
// Expired entries are only dropped when they are read again, so every
// search, seller page and featured limit ever requested stayed in memory.
// Keyv accepts any Map as its store, so this bounds the cache without
// another dependency.
export class LruMemoryStore<V = unknown> extends Map<string, V> {
  constructor(private readonly maxEntries: number) {
    super();
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error('LruMemoryStore needs a positive integer size');
    }
  }

  get(key: string): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    // A Map iterates in insertion order, so re-inserting a key marks it as
    // the most recently used one
    super.delete(key);
    super.set(key, value);
    return value;
  }

  set(key: string, value: V): this {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}
