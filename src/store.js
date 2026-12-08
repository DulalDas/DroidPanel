// Small promise-based JSON file store with atomic writes.
// No database server needed for the panel's own state; each file is a
// JSON document guarded by an in-process write queue.
import fs from 'node:fs';
import path from 'node:path';

export class JsonStore {
  #file;
  #queue = Promise.resolve();

  constructor(file, fallback = {}) {
    this.#file = file;
    this.fallback = fallback;
  }

  read() {
    try {
      return JSON.parse(fs.readFileSync(this.#file, 'utf8'));
    } catch {
      return structuredClone(this.fallback);
    }
  }

  // Serialized async write: tmp file + rename so a crash never leaves a
  // half-written document.
  async write(data) {
    return this.update(() => data);
  }

  // The whole read-modify-write runs inside the queue so concurrent
  // updaters never lose each other's changes.
  async update(fn) {
    const run = this.#queue.then(async () => {
      const next = fn(this.read());
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      const tmp = this.#file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.#file);
      try { fs.chmodSync(this.#file, 0o600); } catch { /* best effort */ }
      return next;
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}
