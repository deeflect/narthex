const encoder = new TextEncoder();
export class Lru<T> {
  private entries = new Map<string, { value: T; bytes: number; expires: number }>();
  private bytes = 0;
  private maxEntries: number;
  private maxBytes: number;
  constructor(maxEntries = 128, maxBytes = 4 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }
  private remove(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.bytes -= entry.bytes;
      this.entries.delete(key);
    }
  }
  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.expires <= Date.now()) {
      this.remove(key);
      return;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }
  set(key: string, value: T, payload: string | number, ttl: number) {
    this.remove(key);
    const bytes = encoder.encode(key).length + (typeof payload === 'number' ? payload : encoder.encode(payload).length) + 128;
    if (bytes > this.maxBytes) return;
    while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    this.entries.set(key, { value, bytes, expires: Date.now() + ttl });
    this.bytes += bytes;
  }
}
