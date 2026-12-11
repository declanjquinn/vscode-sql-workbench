import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ConnectionActionError } from './connection-error.ts';
import type { ConnConfig } from './drivers.ts';
import { hasLocalStorage, syncDirectory, writePrivateFile } from './private-file.ts';

type ProfileRecord = { id: string; revision: number; cfg?: ConnConfig; retireCredentials?: true };
type ProfileRead = ProfileRecord & { confirmed: boolean };
type ProfileConfirmation = 'confirmed' | 'visible-only' | 'uncertain';
type ProfilePublication = 'durable' | 'compaction-pending' | Exclude<ProfileConfirmation, 'confirmed'>;
const keyFor = (id: string) => createHash('sha256').update(id).digest('hex');
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const entries = (dir: string) => {
  try { return readdirSync(dir); }
  catch (e) { if (!missing(e)) throw e; return []; }
};
export const profileConflict = () =>
  new ConnectionActionError('The saved connection changed. Reopen Edit Connection to review the current settings, including Production.');
export const profilePublicationUncertain = () =>
  new ConnectionActionError('The connection update could not be confirmed on disk. Previous credentials were retained. Check extension storage before using the connection.');

/**
 * Each profile has its own revision history. Publishing revision N+1 is an
 * atomic compare-and-swap. Superseded JSON payloads are compacted in place,
 * while their revision slots remain as fences for stale publishers.
 */
export class ProfileStore {
  private readonly root: string;
  private readonly storage: string;
  private readonly confirmedRevisions = new Map<string, string>();
  // An explicit save can authorize this exact revision until this host exits or sees the profile change.
  private readonly reviewed = new Map<string, string>();
  private readonly unverifiedNamespace: boolean;
  constructor(storage: string, unverifiedNamespace = false) {
    this.storage = storage;
    this.root = join(storage, 'connection-profiles');
    this.unverifiedNamespace = unverifiedNamespace;
  }

  private latest(key: string): ProfileRecord | undefined {
    const dir = join(this.root, key);
    try {
      const revision = entries(dir).reduce((largest, file) => {
        const match = /^([1-9]\d*)\.json$/.exec(file);
        return match ? Math.max(largest, Number(match[1])) : largest;
      }, 0);
      if (!revision) {
        const root = statSync(this.root, { throwIfNoEntry: false });
        if (root && !root.isDirectory()) throw new Error('The connection profile storage path is not a directory.');
        return;
      }
      const data = readFileSync(join(dir, `${revision}.json`), 'utf8');
      if (!data) throw new Error('Missing current profile record.');
      const record: Omit<ProfileRecord, 'revision'> = JSON.parse(data);
      if (keyFor(record.id) !== key || (record.cfg && (record.cfg.id !== record.id || record.cfg.profileRevision !== revision))) {
        throw new Error('Invalid profile record.');
      }
      return { ...record, revision };
    } catch (e) {
      throw new ConnectionActionError('The saved connection record could not be verified.', { cause: e });
    }
  }

  private current(key: string): ProfileRead | undefined {
    const dir = join(this.root, key);
    try {
      const record = this.latest(key);
      if (!record) {
        this.reviewed.delete(key);
        this.confirmedRevisions.delete(dir);
        return;
      }
      if (this.reviewed.has(key) && this.reviewed.get(key) !== JSON.stringify(record.cfg)) this.reviewed.delete(key);
      const publication = this.confirmPublication(dir, record.revision, record.cfg);
      if (publication === 'uncertain') throw profilePublicationUncertain();
      const confirmed = publication === 'confirmed';
      if (confirmed) this.compactLegacy(dir, record.id, record.revision);
      return { ...record, confirmed };
    } catch (error) {
      this.reviewed.delete(key);
      this.confirmedRevisions.delete(dir);
      throw error;
    }
  }

  private confirmPublication(dir: string, revision: number, cfg?: ConnConfig): ProfileConfirmation {
    const dirs = [dir, this.root, this.storage, dirname(this.storage)];
    let confirmed = !this.unverifiedNamespace && dirs.every(hasLocalStorage);
    const record = JSON.stringify([revision, cfg]);
    // Re-establish this evidence after activation. Older disk markers may predate a volume change.
    if (confirmed && this.confirmedRevisions.get(dir) === record) return 'confirmed';
    this.confirmedRevisions.delete(dir);
    try {
      for (const path of dirs) if (!syncDirectory(path)) confirmed = false;
      if (!confirmed) return 'visible-only';
      this.confirmedRevisions.set(dir, record);
      return 'confirmed';
    } catch { return 'uncertain'; }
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

  private legacyRecord(id: string, cfg?: ConnConfig): ProfileRead {
    return { id, revision: 0, cfg: this.legacy(cfg),
      confirmed: !this.unverifiedNamespace && [this.root, this.storage, dirname(this.storage)].every(hasLocalStorage) };
  }

  read(id: string, legacy?: ConnConfig): ProfileRead {
    return this.current(keyFor(id)) ?? this.legacyRecord(id, legacy);
  }

  /** Unconfirmed saves can leave earlier profile generations on disk. Capture
   * their credential references before publishing a deletion can compact them. */
  credentialGenerations(id: string, through: number) {
    const dir = join(this.root, keyFor(id));
    const generations = new Set<string>();
    for (const file of entries(dir)) {
      const match = /^([1-9]\d*)\.json$/.exec(file);
      if (!match || Number(match[1]) > through) continue;
      const record: Omit<ProfileRecord, 'revision'> = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (record.id !== id || !record.cfg) continue;
      const { cfg } = record;
      if (cfg.id === id && cfg.profileRevision === Number(match[1]) && cfg.passwordKey) generations.add(cfg.passwordKey);
    }
    return generations;
  }

  effective(record: ProfileRead) {
    const { id, revision, cfg, confirmed } = record;
    if (!cfg || confirmed) return cfg;
    if (revision > 0 && this.reviewed.get(keyFor(id)) === JSON.stringify(cfg)) return cfg;
    return {
      ...cfg,
      production: cfg.production === false ? true : cfg.production,
      postgresSessionAffinity: undefined,
      mysqlCancellationRoute: undefined,
      mysqlWriteApproval: undefined,
      socketOwner: undefined,
    };
  }

  reviewVisible(cfg?: ConnConfig) {
    if (cfg) this.reviewed.set(keyFor(cfg.id), JSON.stringify(cfg));
  }

  /** Cool-start cleanup may retire a legacy payload only after its replacement or tombstone is durable. */
  legacyWasMigrated(id: string) {
    try { return this.current(keyFor(id))?.confirmed === true; }
    catch { return false; }
  }

  list(legacy: ConnConfig[]): ConnConfig[] {
    let keys: Set<string>;
    try { keys = new Set(entries(this.root)); }
    catch (error) { this.reviewed.clear(); throw error; }
    for (const key of this.reviewed.keys()) if (!keys.has(key)) this.reviewed.delete(key);

    const profiles = new Map(legacy.map(cfg => [cfg.id, this.effective(this.legacyRecord(cfg.id, cfg))!]));
    for (const key of keys) {
      if (!/^[a-f0-9]{64}$/.test(key)) continue;
      let record: ProfileRead | undefined;
      try { record = this.current(key); }
      catch {
        // An unreadable record hides only its own profile, never falling back to a legacy copy; read() still refuses it.
        for (const id of profiles.keys()) if (keyFor(id) === key) profiles.delete(id);
        continue;
      }
      if (!record) continue;
      const cfg = this.effective(record);
      if (cfg) profiles.set(record.id, cfg);
      else profiles.delete(record.id);
    }
    return [...profiles.values()];
  }

  /** A tombstone occupies a revision just like a saved profile. Staged files are never read as records. */
  publish(id: string, revision: number, cfg?: ConnConfig): ProfilePublication {
    if (!Number.isSafeInteger(revision) || revision < 1) throw profileConflict();
    const key = keyFor(id);
    this.reviewed.delete(key);
    const dir = join(this.root, key);
    this.confirmedRevisions.delete(dir);
    try { mkdirSync(dir, { recursive: true }); }
    catch (error) { throw new ConnectionActionError('The saved connection record could not be verified.', { cause: error }); }
    const current = this.latest(key);
    if (current && revision <= current.revision) throw profileConflict();
    const temporary = join(dir, `staged-${randomUUID()}`);
    try {
      // Compacted revision fences and older tombstones both contain just {id}.
      // Only an explicit Delete may authorize credential removal without directory sync.
      writePrivateFile(temporary, JSON.stringify(cfg ? { id, cfg } : { id, retireCredentials: true }));
      try { linkSync(temporary, join(dir, `${revision}.json`)); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw profileConflict();
        return 'uncertain';
      }
    } finally {
      try { rmSync(temporary, { force: true }); } catch { /* A staged file cannot replace a record. */ }
    }

    const publication = this.confirmPublication(dir, revision, cfg);
    if (publication !== 'confirmed') return publication;
    return this.compactLegacy(dir, id, revision) ? 'durable' : 'compaction-pending';
  }

  /** Redact payloads for profile revisions below the current revision. */
  private compactLegacy(dir: string, id: string, current: number) {
    try {
      try { if (readFileSync(join(dir, '.compacted'), 'utf8').trim() === String(current)) return true; }
      catch (error) { if (!missing(error)) return false; }
      let complete = true;
      for (const file of entries(dir)) {
        const match = /^([1-9]\d*)\.json$/.exec(file);
        if (match && Number(match[1]) < current && !this.redact(dir, id, Number(match[1]))) complete = false;
      }
      return complete && this.writeMarker(join(dir, '.compacted'), current);
    } catch {
      return false;
    }
  }

  private redact(dir: string, id: string, revision: number) {
    const path = join(dir, `${revision}.json`);
    let existing: unknown;
    try { existing = JSON.parse(readFileSync(path, 'utf8')); }
    catch { return false; }
    if (!existing || typeof existing !== 'object' || (existing as { id?: unknown }).id !== id || !(existing as { cfg?: unknown }).cfg) return true;
    const temporary = join(dir, `compact-${randomUUID()}`);
    try {
      writePrivateFile(temporary, JSON.stringify({ id }));
      try { renameSync(temporary, path); }
      catch { return false; }
      return true;
    } catch { return false; }
    finally { try { rmSync(temporary, { force: true }); } catch { /* The temporary file is never read as a revision. */ } }
  }

  private writeMarker(path: string, revision: number) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writePrivateFile(temporary, String(revision));
      renameSync(temporary, path);
      return true;
    } catch { return false; }
    finally { try { rmSync(temporary, { force: true }); } catch { /* The temporary file is ignored by other readers. */ } }
  }
}
