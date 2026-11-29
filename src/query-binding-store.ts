import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  renameSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { writePrivateFile } from './private-file.ts';

export type QueryBinding = {
  profileId: string;
  target: string;
  token: string;
  schema?: string;
  sessionLost?: true | 'saveAs';
};

type StoredRecord = {
  parent: string;
  revision: string;
} & ({ uri: string; binding: QueryBinding } | { uri?: string; binding?: undefined });
type Current = { record?: StoredRecord; parent: string };
type Cached = { revision?: string; parent?: string; binding?: QueryBinding };

const rootRevision = 'root';
const revisionPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

function syncDirectory(path: string) {
  // Directory fsync is unavailable on some platforms, but publication remains atomic there.
  try {
    const fd = openSync(path, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* The fully written link is still visible to other extension hosts. */ }
}

function binding(value: unknown): value is QueryBinding {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.profileId === 'string' && typeof candidate.target === 'string' &&
    typeof candidate.token === 'string' &&
    (candidate.schema === undefined || typeof candidate.schema === 'string') &&
    (candidate.sessionLost === undefined || candidate.sessionLost === true || candidate.sessionLost === 'saveAs');
}

function copyBinding(value: QueryBinding): QueryBinding {
  return Object.freeze({
    profileId: value.profileId,
    target: value.target,
    token: value.token,
    ...(value.schema === undefined ? {} : { schema: value.schema }),
    ...(value.sessionLost === undefined ? {} : { sessionLost: value.sessionLost }),
  });
}

/**
 * A per-document revision chain. Each `next-*` hard link is an exclusive
 * compare-and-set claim; records are written completely before the link is
 * published. Superseded payloads may be compacted, but claim paths stay in
 * place as fences for writers that observed an old revision.
 */
export class QueryBindingStore {
  private readonly root: string;
  private readonly cache = new Map<string, Cached>();
  private readonly observed = new WeakMap<QueryBinding, string>();

  constructor(storage: string, legacy: Record<string, QueryBinding>) {
    this.root = join(storage, 'query-bindings');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    syncDirectory(dirname(this.root));
    syncDirectory(this.root);
    for (const [uri, next] of Object.entries(legacy)) this.migrate(uri, next);
  }

  get(uri: string): QueryBinding | undefined {
    const directory = this.directory(uri);
    return this.readCached(uri, this.readCurrent(directory, uri, this.cache.get(uri)));
  }

  *entries(): IterableIterator<[string, QueryBinding]> {
    for (const name of this.names()) {
      if (!/^[\da-f]{64}$/.test(name)) continue;
      const directory = join(this.root, name);
      const current = this.readCurrent(directory);
      const record = current.record;
      if (!record?.binding) continue;
      const value = this.get(record.uri);
      if (value) yield [record.uri, value];
    }
  }

  compareAndSet(uri: string, expected: QueryBinding | undefined, next: QueryBinding | undefined): QueryBinding | undefined {
    if (next !== undefined && !binding(next)) throw new TypeError('Invalid query binding.');

    return this.commit(uri, expected, next, false);
  }

  private commit(uri: string, expected: QueryBinding | undefined, next: QueryBinding | undefined, initialOnly: boolean): QueryBinding | undefined {
    const directory = this.directory(uri);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    syncDirectory(this.root);
    const current = this.readCurrent(directory, uri, this.cache.get(uri));
    if (initialOnly && current.record) throw this.stale();
    const cached = this.cache.get(uri);
    if (expected === undefined && cached && cached.revision !== current.record?.revision) throw this.stale();
    const expectedRevision = expected === undefined ? undefined : this.observed.get(expected);
    if (expected !== undefined && !expectedRevision) throw this.stale();
    if (expectedRevision !== current.record?.revision) {
      // `undefined` is a valid expected value only for the current tombstone (or an empty history).
      if (expected !== undefined || current.record?.binding !== undefined) throw this.stale();
    }
    const parent = current.parent;
    const committed = randomUUID();
    const committedBinding = next === undefined ? undefined : copyBinding(next);
    const version = { parent, revision: committed };
    const record: StoredRecord = committedBinding ? { ...version, uri, binding: committedBinding } : version;
    const candidate = join(directory, `record-${committed}`);
    const claim = join(directory, `next-${parent}`);
    try {
      writePrivateFile(candidate, JSON.stringify(record));
      try {
        // linkSync is atomic and exclusive at the fixed parent-specific claim path.
        linkSync(candidate, claim);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw this.stale();
        throw error;
      }
      syncDirectory(directory);
    } finally {
      rmSync(candidate, { force: true });
    }

    this.cache.set(uri, { revision: committed, parent, binding: committedBinding });
    if (committedBinding) this.observed.set(committedBinding, committed);
    this.redactSuperseded(directory, current.record);
    return committedBinding;
  }

  private migrate(uri: string, next: QueryBinding) {
    // Only the empty history can be migrated. A prior record, including a
    // tombstone, wins permanently, so old workspace data cannot be resurrected.
    if (this.read(join(this.directory(uri), 'next-' + rootRevision)) !== undefined) return;
    if (!binding(next)) throw new Error('A saved query binding could not be verified.');
    try { this.commit(uri, undefined, next, true); }
    catch (error) { if (!(error instanceof Error) || error.message !== this.stale().message) throw error; }
  }

  private readCached(uri: string, current: Current): QueryBinding | undefined {
    if (current.record?.uri !== undefined && current.record.uri !== uri) throw new Error('A query binding URI hash collision was detected.');
    const cached = this.cache.get(uri);
    if (cached && cached.revision === current.record?.revision) return cached.binding;
    const next = current.record?.binding ? copyBinding(current.record.binding) : undefined;
    this.cache.set(uri, { revision: current.record?.revision, parent: current.record?.parent, binding: next });
    if (next) this.observed.set(next, current.record!.revision);
    return next;
  }

  /** Redact one superseded record; its claim path remains as the CAS fence. */
  private redactSuperseded(directory: string, record?: StoredRecord) {
    if (!record?.uri) return;
    this.redact(directory, `next-${record.parent}`, record);
  }

  /** Compact payloads from an old chain only when a cold reader traverses it. */
  private compactLegacy(directory: string, chain: { path: string; record: StoredRecord }[]) {
    const last = chain.at(-1)?.record;
    const retired = last?.binding ? chain.slice(0, -1) : chain;
    if (!retired.some(item => item.record.uri !== undefined)) return;
    for (const item of retired) this.redact(directory, item.path, item.record);
    syncDirectory(directory);
  }

  private redact(directory: string, name: string, record: StoredRecord) {
    if (record.uri === undefined) return;
    const path = join(directory, name);
    const existing = this.read(path);
    if (existing === undefined) return;
    try {
      const parsed = JSON.parse(existing);
      if (!this.record(parsed) || parsed.uri !== record.uri || parsed.revision !== record.revision) return;
    } catch { return; }
    const temporary = join(directory, `compact-${randomUUID()}`);
    try {
      const { parent, revision } = record;
      writePrivateFile(temporary, JSON.stringify({ parent, revision }));
      try { renameSync(temporary, path); }
      catch { /* Never unlink a claim path merely to force compaction through. */ }
    } catch { /* Compaction is best-effort after the new revision is durable. */ }
    finally { rmSync(temporary, { force: true }); }
  }

  /** Read and validate a complete cold chain, then retire legacy payloads. */
  private chain(directory: string): Current {
    let parent = rootRevision;
    const chain: { path: string; record: StoredRecord }[] = [];
    const visited = new Set<string>();
    for (;;) {
      const path = join(directory, `next-${parent}`);
      const text = this.read(path);
      if (text === undefined) {
        this.compactLegacy(directory, chain);
        const record = chain.at(-1)?.record;
        return { record, parent: record?.revision ?? rootRevision };
      }
      let parsed: unknown;
      try { parsed = JSON.parse(text); }
      catch { throw new Error('A query binding record is corrupt.'); }
      if (!this.record(parsed) || parsed.parent !== parent || visited.has(parsed.revision)) {
        throw new Error('A query binding record chain is corrupt.');
      }
      visited.add(parsed.revision);
      chain.push({ path, record: parsed });
      parent = parsed.revision;
    }
  }

  private readCurrent(directory: string, uri?: string, cached?: Cached): Current {
    if (!cached?.revision) return this.chain(directory);
    let parent = rootRevision;
    let record: StoredRecord | undefined;
    const visited = new Set<string>();
    if (cached?.revision) {
      const version = { parent: cached.parent ?? rootRevision, revision: cached.revision };
      record = cached.binding ? { ...version, uri: uri ?? '', binding: cached.binding } : version;
      parent = cached.revision;
      visited.add(parent);
    }
    for (;;) {
      const file = join(directory, `next-${parent}`);
      const text = this.read(file);
      if (text === undefined) return { record, parent: record?.revision ?? rootRevision };
      let parsed: unknown;
      try { parsed = JSON.parse(text); }
      catch { throw new Error('A query binding record is corrupt.'); }
      if (!this.record(parsed) || parsed.parent !== parent || visited.has(parsed.revision)) {
        throw new Error('A query binding record chain is corrupt.');
      }
      visited.add(parsed.revision);
      record = parsed;
      parent = record.revision;
    }
  }

  private record(value: unknown): value is StoredRecord {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return (candidate.uri === undefined || typeof candidate.uri === 'string') &&
      (candidate.parent === rootRevision || typeof candidate.parent === 'string' && revisionPattern.test(candidate.parent)) &&
      typeof candidate.revision === 'string' && revisionPattern.test(candidate.revision) &&
      (candidate.binding === undefined || typeof candidate.uri === 'string' && binding(candidate.binding));
  }

  private directory(uri: string) {
    if (typeof uri !== 'string') throw new TypeError('A query binding URI must be a string.');
    return join(this.root, createHash('sha256').update(uri).digest('hex'));
  }

  private names() {
    try { return readdirSync(this.root); }
    catch (error) { if (missing(error)) return []; throw error; }
  }

  private read(path: string) {
    try { return readFileSync(path, 'utf8'); }
    catch (error) { if (missing(error)) return undefined; throw error; }
  }

  private stale() {
    return new Error('The saved query target changed. Choose the query target again.');
  }
}
