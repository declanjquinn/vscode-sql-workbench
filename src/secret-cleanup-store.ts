import { hostname } from 'node:os';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hasLocalStorage, syncDirectory, writePrivateFile } from './private-file.ts';

export type SecretCleanup = {
  id: string;
  key: string;
  generation?: string;
  kind: 'staged' | 'superseded';
  afterRevision?: number;
  state: 'inflight' | 'pending';
  owner?: { host: string; pid: number; token: string };
  /** Stable record identity. It is not a credential or a credential hash. */
  record: string;
};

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
          !['staged', 'superseded'].includes(value.kind as string) ||
          !['inflight', 'pending'].includes(value.state as string) ||
          value.record !== fileRecord || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value.record)) return;
      if (value.afterRevision !== undefined && (!Number.isSafeInteger(value.afterRevision) || value.afterRevision < 1)) return;
      return { id: value.id, key: value.key, generation: typeof value.generation === 'string' ? value.generation : undefined, afterRevision: value.afterRevision,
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
    const generation = entry.generation === undefined ? '' : `.${encodeURIComponent(entry.generation)}`;
    const legacy = `dbClient.password.${entry.id}${generation}`;
    return entry.generation === undefined
      ? legacy === entry.key
      : entry.key === `dbClient.credential.${encodeURIComponent(entry.id)}.${encodeURIComponent(entry.generation)}` || entry.key === legacy;
  }

  /** Retry intent without reading credential material; SecretStorage.delete is idempotent. */
  async retry(
    current: (id: string) => { revision: number; keys: string[]; confirmed: boolean },
    secrets: { delete(key: string): Thenable<void> },
  ) {
    if (this.unverifiedNamespace) return 0;
    let failed = 0;
    let names: string[];
    try {
      names = recordNames(this.root);
      if (!names.length || ![this.root, dirname(this.root), dirname(dirname(this.root))].every(path =>
        hasLocalStorage(path) && syncDirectory(path))) return 0;
    }
    catch { return 0; }
    for (const name of names) {
      const record = name.slice(0, -'.json'.length);
      let entry: SecretCleanup | undefined;
      try { entry = this.find(record); }
      catch { continue; }
      if (!entry) continue;
      if (entry.state === 'inflight') {
        if (this.ownerAlive(entry.owner)) continue;
        try { this.write({ ...entry, state: 'pending', owner: undefined }); }
        catch { failed++; continue; }
        entry = this.find(record);
        if (!entry) continue;
      }
      if (!this.derived(entry)) continue;
      if (this.inFlight(entry.key)) continue;
      let live: ReturnType<typeof current>;
      try { live = current(entry.id); }
      catch { continue; }
      if (!live.confirmed) continue;
      if (live.keys.includes(entry.key)) {
        if (entry.kind === 'staged') this.complete(entry.record);
        continue;
      }
      // Legacy mementos can differ across hosts. Retire a previous credential
      // only with a durable successor revision, even if this host sees no profile.
      if (entry.kind === 'superseded' && live.revision < (entry.afterRevision ?? 1)) continue;
      if (this.inFlight(entry.key)) continue;
      try {
        await secrets.delete(entry.key);
        this.complete(entry.record);
      } catch { failed++; }
    }
    return failed;
  }
}
