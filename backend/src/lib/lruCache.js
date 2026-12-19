/**
 * Bounded Map-backed LRU + TTL cache (prevents unbounded RAM growth on long-lived Node servers).
 */
export class BoundedTtlCache {
  constructor({ maxSize = 2000, ttlMs = 60_000 } = {}) {
    this.maxSize = Math.max(16, maxSize);
    this.ttlMs = Math.max(1000, ttlMs);
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh LRU position
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  set(key, value, customTtlMs) {
    const ttl = customTtlMs !== undefined ? customTtlMs : this.ttlMs;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttl });
  }

  delete(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}
