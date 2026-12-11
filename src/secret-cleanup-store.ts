import { hostname } from 'node:os';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hasLocalStorage, syncDirectory, writePrivateFile } from './private-file.ts';

export type SecretCleanup = {
  id: string;
  key: string;
  generation?: string;
  kind: 'staged' | 'superseded' | 'retired';
  afterRevision?: number;
  state: 'inflight' | 'pending';
  owner?: { host: string; pid: number; token: string };
  /** Stable record identity. It is not a credential or a credential hash. */
  record: string;
};

type SecretState = { revision: number; keys: string[]; confirmed: boolean; retired?: boolean };
type SecretStorage = { delete(key: string): Thenable<void>; get(key: string): Thenable<string | undefined> };
export type Retirement = { id: string; revision: number; keys: Set<string> };

export const credentialKey = (id: string, generation: string) =>
  `dbClient.credential.${encodeURIComponent(id)}.${encodeURIComponent(generation)}`;
export const legacyPasswordKey = (id: string, generation?: string) =>
  `dbClient.password.${id}${generation ? '.' + generation : ''}`;
export const passwordKeys = (id: string, generation?: string) =>
  generation ? [credentialKey(id, generation), legacyPasswordKey(id, generation)] : [legacyPasswordKey(id)];

const host = hostname();
const activeOwners = new Set<string>();
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const recordNames = (path: string) => {
  try { return readdirSync(path).filter(name => name.endsWith('.json')); }
  catch (error) { if (missing(error)) return []; throw error; }
};

/** Recovery intent for credential cleanup. Secret values never enter this store. */
export class SecretCleanupStore {
  private readonly root: string;
  private readonly unverifiedNamespace: boolean;

  constructor(storage: string, unverifiedNamespace = false) {
    this.root = join(storage, 'credential-cleanup');
    this.unverifiedNamespace = unverifiedNamespace;
  }

  private path(record: string) { return join(this.root, `${record}.json`); }

  private read(path: string): SecretCleanup | undefined {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<SecretCleanup>;
      const fileRecord = path.split(/[\\/]/).pop()!.slice(0, -'.json'.length);
      if (typeof value.id !== 'string' || typeof value.key !== 'string' ||
          (value.generation !== undefined && (typeof value.generation !== 'string' || !value.generation)) ||
          !['staged', 'superseded', 'retired'].includes(value.kind as string) ||
          !['inflight', 'pending'].includes(value.state as string) ||
          value.record !== fileRecord || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value.record)) return;
      if (value.afterRevision !== undefined && (!Number.isSafeInteger(value.afterRevision) || value.afterRevision < 1)) return;
      return { id: value.id, key: value.key, generation: value.generation, afterRevision: value.afterRevision,
        kind: value.kind as SecretCleanup['kind'], state: value.state as SecretCleanup['state'], owner: value.owner,
        record: value.record };
    } catch (error) { if (missing(error)) return; throw error; }
  }

  private write(entry: SecretCleanup) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const path = this.path(entry.record);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writePrivateFile(temporary, JSON.stringify(entry));
      // Records have unique identities, so competing hosts do not overwrite one another.
      renameSync(temporary, path);
      syncDirectory(this.root);
      syncDirectory(dirname(this.root));
    } finally { rmSync(temporary, { force: true }); }
  }

  begin(id: string, key: string, generation?: string): string {
    const record = randomUUID();
    const token = randomUUID();
    activeOwners.add(token);
    try {
      this.write({ id, key, generation, kind: 'staged', state: 'inflight', owner: { host, pid: process.pid, token }, record });
    } catch (error) {
      activeOwners.delete(token);
      throw error;
    }
    return record;
  }

  enqueue(id: string, key: string, afterRevision: number, generation?: string) {
    const record = randomUUID();
    this.write({ id, key, generation, afterRevision, kind: 'superseded', state: 'pending', record });
    return record;
  }

  /** The deletion must win the profile revision before these records can take
   * effect. A concurrent edit at the same revision does not authorize them. */
  prepareRetirement(id: string, revision: number, generations: Set<string>): Retirement {
    const keys = new Set<string>();
    // A cleanup record can be the last reference to a compacted generation.
    // Include both its legacy and bound forms even if just one was queued.
    for (const name of recordNames(this.root)) {
      const entry = this.find(name.slice(0, -'.json'.length));
      if (entry?.id === id && entry.generation && this.derived(entry) &&
          (entry.afterRevision ?? 1) <= revision) generations.add(entry.generation);
    }
    for (const generation of [undefined, ...generations]) {
      for (const key of passwordKeys(id, generation)) {
        this.write({ id, key, generation, afterRevision: revision, kind: 'retired', state: 'pending', record: randomUUID() });
        keys.add(key);
      }
    }
    return { id, revision, keys };
  }

  private find(record: string) {
    return this.read(this.path(record));
  }

  markPending(record: string) {
    const entry = this.find(record);
    if (!entry) return;
    if (entry.owner) activeOwners.delete(entry.owner.token);
    this.write({ ...entry, state: 'pending', owner: undefined });
  }

  release(record: string) {
    try {
      const entry = this.find(record);
      if (entry?.owner) activeOwners.delete(entry.owner.token);
    } catch { /* The failed ledger is retried after restart. */ }
  }

  complete(record: string) {
    const entry = this.find(record);
    if (entry?.owner) activeOwners.delete(entry.owner.token);
    rmSync(this.path(record), { force: true });
  }

  private ownerAlive(owner: SecretCleanup['owner']) {
    if (!owner) return false;
    if (activeOwners.has(owner.token)) return true;
    // A different host cannot safely prove that its PID is gone.
    if (owner.host !== host) return true;
    if (owner.pid === process.pid) return false;
    try { process.kill(owner.pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  }

  private inFlight(key: string) {
    try {
      return recordNames(this.root).some(name => {
        const entry = this.find(name.slice(0, -'.json'.length));
        return entry?.key === key && entry.state === 'inflight' && this.ownerAlive(entry.owner);
      });
    } catch { return true; }
  }

  private derived(entry: SecretCleanup) {
    // Generated ids and generations never contain the key separator. A record
    // with extra components could address another profile's credential.
    return !!entry.id && !entry.id.includes('.') && !entry.generation?.includes('.') &&
      passwordKeys(entry.id, entry.generation).includes(entry.key);
  }

  /** Ordinary edits require durable publication evidence. An explicit Delete
   * trades away recovery of the password even if its profile later rolls back. */
  async retry(
    current: (id: string) => SecretState,
    secrets: SecretStorage,
    retirement?: Retirement,
  ) {
    let failed = 0;
    let names: string[];
    try { names = recordNames(this.root); }
    catch { return 1; }
    if (!names.length && !retirement) return 0;
    let durable = false;
    try {
      durable = !this.unverifiedNamespace && [this.root, dirname(this.root), dirname(dirname(this.root))].every(path =>
        hasLocalStorage(path) && syncDirectory(path));
    } catch { /* Do not infer a durable update from an unreadable directory. */ }
    const verified = new Set<string>();
    for (const name of names) {
      const record = name.slice(0, -'.json'.length);
      let entry: SecretCleanup | undefined;
      try { entry = this.find(record); }
      catch { failed++; continue; }
      if (!entry || (retirement && retirement.id !== entry.id)) continue;
      if (!this.derived(entry)) { failed++; continue; }
      let live: SecretState;
      try { live = current(entry.id); }
      catch { failed++; continue; }
      const retired = live.retired === true && live.revision > 0 && !live.keys.length;
      if (retirement && (!retired || retirement.revision !== live.revision)) return failed + 1;
      if (!retired) {
        if (!durable || !live.confirmed) continue;
        if (entry.kind === 'retired') {
          // A different edit won the revision. Discard only the unused intent.
          if (live.revision >= (entry.afterRevision ?? 1)) this.complete(entry.record);
          continue;
        }
      }
      if (entry.state === 'inflight') {
        if (this.ownerAlive(entry.owner)) { if (retired) failed++; continue; }
        try { this.write({ ...entry, state: 'pending', owner: undefined }); }
        catch { failed++; continue; }
        entry = this.find(record);
        if (!entry) continue;
      }
      if (live.keys.includes(entry.key)) {
        if (entry.kind === 'staged') this.complete(entry.record);
        continue;
      }
      // A missing profile in one host's legacy memento is not a successor.
      if (entry.kind !== 'staged' && live.revision < (entry.afterRevision ?? 1)) continue;
      if (this.inFlight(entry.key)) { if (retired) failed++; continue; }
      try {
        if (!verified.has(entry.key)) {
          await secrets.delete(entry.key);
          if (retired) {
            if (await secrets.get(entry.key) !== undefined) { failed++; continue; }
            verified.add(entry.key);
          }
        }
        this.complete(entry.record);
      } catch { failed++; }
    }
    if (retirement && !failed) {
      // A concurrent host may already have processed some of our records.
      const live = current(retirement.id);
      if (!live.retired || live.revision !== retirement.revision || live.keys.length) return 1;
      for (const key of retirement.keys) {
        if (!verified.has(key) && await secrets.get(key) !== undefined) failed++;
      }
    }
    return failed;
  }
}
