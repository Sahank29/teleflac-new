/**
 * Small LRU cache with a time-to-live and a hard entry limit. Used for Telegram message objects and
 * Telegram search fallbacks, so neither can grow without bound on a long-running server.
 */
export class BoundedCache {
  constructor({ maxEntries = 500, ttlMs = 600_000, now = () => Date.now() } = {}) {
    this.maxEntries = Math.max(1, Math.trunc(Number(maxEntries) || 1));
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.now = now;
    this.map = new Map(); // key -> {value, at}; Map order = least recently used first
  }

  get size() {
    return this.map.size;
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.ttlMs && this.now() - hit.at >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key); // refresh recency, keep original timestamp
    this.map.set(key, hit);
    return hit.value;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, at: this.now() });
    while (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value);
    return this;
  }

  delete(key) {
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  keys() {
    return this.map.keys();
  }

  /** Delete expired entries. Returns how many were removed. */
  prune() {
    if (!this.ttlMs) return 0;
    const cutoff = this.now() - this.ttlMs;
    let removed = 0;
    for (const [key, hit] of this.map) {
      if (hit.at <= cutoff) { this.map.delete(key); removed++; }
    }
    return removed;
  }
}
