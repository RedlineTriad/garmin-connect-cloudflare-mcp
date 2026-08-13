export class MemoryKv {
  readonly values = new Map<string, string>();
  puts = 0;

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.puts += 1;
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  namespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}
