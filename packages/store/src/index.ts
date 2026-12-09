// Records by collection and id. Services only use this interface, so the JSON file can be replaced by Postgres later.
import fs from 'node:fs';
import path from 'node:path';

export interface Store {
  get<T>(collection: string, id: string): Promise<T | null>;
  put<T>(collection: string, id: string, value: T): Promise<void>;
  delete(collection: string, id: string): Promise<void>;
  list<T>(collection: string, where?: (value: T) => boolean): Promise<T[]>;
}

type Data = Record<string, Record<string, unknown>>;
const copy = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** Keeps everything in memory. For tests and local development. */
export class MemoryStore implements Store {
  protected data: Data = {};
  async get<T>(c: string, id: string): Promise<T | null> { const v = this.data[c]?.[id]; return v === undefined ? null : copy(v as T); }
  async put<T>(c: string, id: string, value: T): Promise<void> { (this.data[c] ??= {})[id] = copy(value); await this.changed(); }
  async delete(c: string, id: string): Promise<void> { if (this.data[c]?.[id] !== undefined) { delete this.data[c][id]; await this.changed(); } }
  async list<T>(c: string, where?: (v: T) => boolean): Promise<T[]> {
    const all = Object.values(this.data[c] || {}).map((v) => copy(v as T));
    return where ? all.filter(where) : all;
  }
  protected async changed(): Promise<void> { /* nothing to save */ }
}

/** Memory plus a JSON file, written after each change (temp file + rename, so a crash never leaves half a file). */
export class JsonFileStore extends MemoryStore {
  private file: string;
  private writing: Promise<void> = Promise.resolve();
  constructor(file: string) {
    super();
    this.file = path.resolve(file);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Data;
  }
  protected override async changed(): Promise<void> {
    const json = JSON.stringify(this.data);
    this.writing = this.writing.then(async () => {
      const tmp = this.file + '.' + process.pid + '.tmp';
      await fs.promises.writeFile(tmp, json, { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
    });
    return this.writing;
  }
}
