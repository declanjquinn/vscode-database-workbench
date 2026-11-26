import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConnConfig } from './drivers.ts';

type ProfileRecord = { id: string; revision: number; cfg?: ConnConfig };
const keyFor = (id: string) => createHash('sha256').update(id).digest('hex');
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const entries = (dir: string) => {
  try { return readdirSync(dir); }
  catch (e) { if (!missing(e)) throw e; return []; }
};

export const profileConflict = () =>
  new Error('The saved connection changed. Reopen Edit Connection to review the current settings, including Production.');

/** Each profile has its own revision history. Publishing revision N+1 is an atomic compare-and-swap. */
export class ProfileStore {
  private root: string;
  private storage: string;
  constructor(storage: string) {
    this.storage = storage;
    this.root = join(storage, 'connection-profiles');
  }

  private latest(key: string): ProfileRecord | undefined {
    const dir = join(this.root, key);
    let retired = 0;
    try {
      while (true) {
        const revision = entries(dir).reduce((largest, file) => {
          const match = /^([1-9]\d*)\.json$/.exec(file);
          return match ? Math.max(largest, Number(match[1])) : largest;
        }, 0);
        if (!revision && !retired) return;
        if (revision <= retired) throw new Error('Missing current profile record.');
        const data = readFileSync(join(dir, `${revision}.json`), 'utf8');
        // A publisher can retire this file just after the directory was listed. Read its successor.
        if (!data) { retired = revision; continue; }
        const record: Omit<ProfileRecord, 'revision'> = JSON.parse(data);
        if (keyFor(record.id) !== key || (record.cfg && (record.cfg.id !== record.id || record.cfg.profileRevision !== revision))) {
          throw new Error('Invalid profile record.');
        }
        return { ...record, revision };
      }
    } catch (e) {
      throw new Error('The saved connection record could not be verified.', { cause: e });
    }
  }

  private legacy(cfg?: ConnConfig) {
    if (!cfg || cfg.production === true) return cfg;
    // An unbound legacy flag can strengthen protection. Only the saved profile can classify a target as non-production.
    try {
      if (readFileSync(join(this.storage, 'production', keyFor(cfg.id)), 'utf8') === '0') return cfg;
    } catch (e) {
      if (missing(e)) return cfg;
    }
    return { ...cfg, production: true };
  }

  read(id: string, legacy?: ConnConfig): ProfileRecord {
    return this.latest(keyFor(id)) ?? { id, revision: 0, cfg: this.legacy(legacy) };
  }

  list(legacy: ConnConfig[]): ConnConfig[] {
    const profiles = new Map(legacy.map(cfg => [cfg.id, cfg]));
    const published = new Set<string>();
    for (const key of entries(this.root)) {
      if (!/^[a-f0-9]{64}$/.test(key)) continue;
      let record: ProfileRecord | undefined;
      try { record = this.latest(key); }
      catch {
        // An unreadable record hides only its own profile, never falling back to a legacy copy; read() still refuses it.
        for (const id of profiles.keys()) if (keyFor(id) === key) profiles.delete(id);
        continue;
      }
      if (!record) continue;
      published.add(record.id);
      if (record.cfg) profiles.set(record.id, record.cfg);
      else profiles.delete(record.id);
    }
    return [...profiles.values()].map(cfg => published.has(cfg.id) ? cfg : this.legacy(cfg)!);
  }

  /** A tombstone occupies a revision just like a saved profile. Staged files are never read as records. */
  publish(id: string, revision: number, cfg?: ConnConfig): void {
    const dir = join(this.root, keyFor(id));
    mkdirSync(dir, { recursive: true });
    const temporary = join(dir, `staged-${randomUUID()}`);
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ id, cfg }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      try { linkSync(temporary, join(dir, `${revision}.json`)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw profileConflict(); throw e; }
    } finally {
      try { rmSync(temporary, { force: true }); } catch { /* A staged file cannot replace a record. */ }
    }
    // Directory fsync is unavailable on some platforms, including Windows.
    try {
      for (const path of [dir, this.root, this.storage]) {
        const fd = openSync(path, 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
    } catch { return; } // Publication is already atomic and visible.
    // Preserve the old revision slot for compare-and-swap without keeping superseded connection settings.
    if (revision > 1) {
      try {
        writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 });
        renameSync(temporary, join(dir, `${revision - 1}.json`));
      } catch { /* Compaction is optional. */ }
      finally { try { rmSync(temporary, { force: true }); } catch { /* Staged files are ignored. */ } }
    }
  }
}
