import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { hasLocalStorage, syncDirectory, writePrivateFile } from './private-file.ts';

export type UsedSessions = { tokens?: string[]; profiles?: string[] };
type Kind = keyof UsedSessions | 'bindings' | 'acks';
type Owner = { host: string; pid: number; instance?: string; pidNamespace?: string };
type RecoveryMarker = { path: string; removable: boolean; unreadable?: true };
const host = hostname();
const active = new Set<string>();
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const names = (path: string) => {
  try { return readdirSync(path); }
  catch (error) { if (!missing(error)) throw error; return []; }
};
const read = (path: string) => {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (!missing(error)) throw error; }
};
const markerName = (kind: Kind, value: string) => `${kind}-${createHash('sha256').update(value).digest('hex')}`;
const markerPattern = /^(tokens|profiles|bindings|acks)-[\da-f]{64}$/;
const legacyValues = (values: unknown) => Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : [];

const bootId = (() => {
  if (process.platform !== 'linux') return;
  try { return read('/proc/sys/kernel/random/boot_id')?.trim(); }
  catch { /* Process identity can be unavailable when procfs is restricted. */ }
})();
const pidNamespace = (() => {
  if (!bootId) return;
  try { return readlinkSync('/proc/self/ns/pid'); }
  catch { /* A separate PID namespace cannot be verified without procfs. */ }
})();
function processInstance(pid: number): string | undefined {
  if (!bootId) return;
  try {
    const stat = read(`/proc/${pid}/stat`);
    const started = stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; // Linux stat field 22, after the command name.
    if (started && /^\d+$/.test(started)) return `${bootId}:${started}`;
  } catch { /* Restricted or exited process. The markers still need to be checked. */ }
}

/** Each extension host publishes and clears its own markers in the workspace's extension storage. */
export class UsedSessionStore {
  private readonly root: string;
  private readonly directory: string;
  private readonly recovered = new Map<string, RecoveryMarker[]>();
  private readonly acknowledgedUnreadable = new Set<string>();
  private readonly unverifiedBindings = new Set<string>();
  private readonly acknowledgedBindings = new Set<string>();
  /** A recovery reader acknowledges at most one physical owner for each logical marker. */
  private readonly acknowledgedOwners = new Map<string, string>();
  private readonly localAcknowledgementOwners = new Set<string>();
  /** A legacy snapshot imported for this reader should be acknowledged by that reader first. */
  private preferredOwner?: string;
  private initialized = false;
  private readonly recorded = new Set<string>();
  /** Owners whose evidence this reader imported or reported. Only these may be chosen for a new acknowledgement. */
  private readonly reported = new Set<string>();
  private unverifiedNamespace: boolean;
  private needsReview = false;
  get recoveryNeedsReview() { return this.needsReview; }
  // On unverified storage, a missing marker cannot establish that a session was unused.
  get conservativeRecovery() {
    return this.unverifiedNamespace || this.needsReview || !hasLocalStorage(this.root) || !hasLocalStorage(dirname(this.root));
  }
  readonly previous: Required<UsedSessions> = { tokens: [], profiles: [] };

  constructor(storage: string, legacy: UsedSessions, legacyPerOwner = false, unverifiedNamespace = false) {
    this.root = join(storage, 'used-sql-sessions');
    this.directory = join(this.root, randomUUID());
    this.unverifiedNamespace = unverifiedNamespace || !hasLocalStorage(this.root) || !hasLocalStorage(storage);
    if (!this.unverifiedNamespace) {
      // Probe the existing volume even if the previous host's entire marker directory is missing.
      let path = this.root;
      while (!existsSync(path) && dirname(path) !== path) path = dirname(path);
      try { this.syncDirectory(path); }
      catch { this.unverifiedNamespace = true; }
    }
    this.migrate(legacy, legacyPerOwner);
    for (const name of names(this.root)) {
      if (name !== 'legacy' && !/^[\da-f-]{36}$/.test(name)) continue;
      const directory = join(this.root, name);
      const state = this.readOwnerState(directory, name === 'legacy');
      if (!state || state === 'active') continue;
      this.reported.add(directory);
      for (const file of this.recoveryFiles(directory)) {
        const kind = markerPattern.exec(file)?.[1] as Kind | undefined;
        if (!kind) continue;
        const path = join(directory, file);
        const value = this.markerValue(path, kind, file);
        if (value === undefined) continue; // Another host already acknowledged it.
        const existing = this.recovered.get(file);
        if (typeof value === 'string' && !existing?.some(marker => !marker.unreadable) && kind !== 'bindings' && kind !== 'acks') this.previous[kind].push(value);
        this.recovered.set(file, [...(existing ?? []), { path, removable: state === 'retired', ...(value === null && { unreadable: true }) }]);
        if (kind === 'acks' && value !== null) {
          try {
            const parsed = JSON.parse(value);
            if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
              const bindingFile = markerName('bindings', value);
              this.acknowledgedBindings.add(this.bindingKey(directory, bindingFile));
              this.acknowledgedOwners.set(bindingFile, directory);
            }
          } catch { /* An unrecognized acknowledgement remains inert and is cleaned with its owner. */ }
        }
        if (kind === 'bindings' && state !== 'retired') {
          this.unverifiedBindings.add(file);
          this.acknowledgedOwners.set(file, directory);
        }
      }
      if (name !== 'legacy' && state === 'retired') {
        try { this.prune(directory); }
        catch { this.needsReview = true; }
      }
    }
  }

  private syncDirectory(path: string) {
    if (!this.unverifiedNamespace && !hasLocalStorage(path)) this.unverifiedNamespace = true;
    if (!syncDirectory(path)) this.unverifiedNamespace = true;
  }

  private publish(path: string, value: string) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writePrivateFile(temporary, value);
      renameSync(temporary, path);
      this.syncDirectory(dirname(path));
    } finally { rmSync(temporary, { force: true }); }
  }

  private recoveryFiles(directory: string) {
    try { return names(directory); }
    catch { this.needsReview = true; return []; }
  }

  private markerValue(path: string, kind: Kind, file: string) {
    try {
      const value = read(path);
      if (value === undefined || markerName(kind, value) === file) return value;
    } catch { /* The hashed filename can still identify the affected session. */ }
    this.needsReview = true;
    return null;
  }

  hasUnreadableSession(kind: keyof UsedSessions, value: string) {
    const file = markerName(kind, value);
    if (!this.needsReview || this.acknowledgedUnreadable.has(file)) return false;
    const unreadable = this.refresh(file).filter(marker => marker.unreadable);
    // The caller reports this evidence, so this reader may acknowledge its owners.
    for (const marker of unreadable) this.reported.add(dirname(marker.path));
    return unreadable.length > 0;
  }

  private readOwnerState(directory: string, legacy: boolean) {
    try {
      // A staging directory can appear before its owner file. Existing markers still require recovery if the owner file was lost.
      const content = read(join(directory, 'owner'));
      if (content === undefined) {
        if (legacy) return 'retired';
        if (!names(directory).some(file => markerPattern.test(file))) return;
      } else {
        const owner = JSON.parse(content) as Partial<Owner> | null;
        if (typeof owner?.host === 'string' && owner.host && typeof owner.pid === 'number' &&
            Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
            (owner.instance === undefined || typeof owner.instance === 'string') &&
            (owner.pidNamespace === undefined || typeof owner.pidNamespace === 'string')) {
          return this.ownerState(directory, { ...owner, host: owner.host, pid: owner.pid });
        }
      }
    } catch { /* Keep this owner's markers recoverable alongside healthy owners. */ }
    this.needsReview = true;
    return 'unverified';
  }

  private ownerState(directory: string, owner: Owner): 'active' | 'retired' | 'unverified' {
    const foreign = owner.host !== host || !!owner.pidNamespace && owner.pidNamespace !== pidNamespace;
    if (foreign) this.unverifiedNamespace = true;
    if (read(join(directory, 'closed')) !== undefined) return 'retired';
    // A different host's process cannot be checked locally. Keep its markers until it closes them.
    if (foreign) return 'unverified';
    if (active.has(directory)) return 'active';
    if (owner.pid === process.pid) return 'retired';
    const instance = processInstance(owner.pid);
    if (owner.instance && instance) return owner.instance === instance ? 'active' : 'retired';
    try { process.kill(owner.pid, 0); return 'unverified'; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'retired' : 'unverified'; }
  }

  private migrate(legacy: UsedSessions, perOwner: boolean) {
    const tokens = legacyValues(legacy.tokens);
    const profiles = legacyValues(legacy.profiles);
    if (!tokens.length && !profiles.length) return;
    if (perOwner) {
      const destination = join(this.root, randomUUID());
      const staging = join(this.root, `legacy-${randomUUID()}`);
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      try {
        this.publish(join(staging, 'owner'), JSON.stringify({ host, pid: process.pid, instance: processInstance(process.pid), pidNamespace }));
        this.publish(join(staging, 'closed'), '');
        for (const kind of ['profiles', 'tokens'] as const) {
          const values = kind === 'profiles' ? profiles : tokens;
          for (const value of values) this.publish(join(staging, markerName(kind, value)), value);
        }
        try { renameSync(staging, destination); }
        catch (error) { if (read(join(destination, 'closed')) === undefined) throw error; }
        this.preferredOwner = destination;
        this.syncDirectory(this.root);
        this.syncDirectory(dirname(this.root));
        this.syncDirectory(dirname(dirname(this.root)));
      } finally { rmSync(staging, { recursive: true, force: true }); }
      return;
    }
    const destination = join(this.root, 'legacy');
    if (read(join(destination, 'migrated')) !== undefined) return;
    const staging = join(this.root, `legacy-${randomUUID()}`);
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      for (const kind of ['profiles', 'tokens'] as const) {
        const values = kind === 'profiles' ? profiles : tokens;
        for (const value of values) this.publish(join(staging, markerName(kind, value)), value);
      }
      this.publish(join(staging, 'migrated'), '');
      try { renameSync(staging, destination); }
      catch (error) { if (read(join(destination, 'migrated')) === undefined) throw error; }
      this.syncDirectory(this.root);
      this.syncDirectory(dirname(this.root));
      this.syncDirectory(dirname(dirname(this.root)));
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }

  record(kind: keyof UsedSessions, value: string, use: boolean) {
    const file = markerName(kind, value);
    const path = join(this.directory, file);
    if (use) {
      if (!this.initialized) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        this.publish(join(this.directory, 'owner'), JSON.stringify({ host, pid: process.pid, instance: processInstance(process.pid), pidNamespace }));
        this.syncDirectory(this.root);
        this.syncDirectory(dirname(this.root));
        this.syncDirectory(dirname(dirname(this.root)));
        active.add(this.directory);
        this.initialized = true;
      }
      if (!this.recorded.has(file) || read(path) !== value) {
        this.publish(path, value);
        this.recorded.add(file);
      }
    } else {
      // Ending this host's session must not acknowledge a sibling owner's recovery evidence.
      rmSync(path, { force: true });
      this.recorded.delete(file);
      if (this.initialized) this.syncDirectory(this.directory);
    }
  }

  /** Every saved copy must still report the lost session after another copy acknowledges the token. */
  retainBindingLoss(token: string, uri: string) {
    const value = JSON.stringify([token, uri]);
    const file = markerName('bindings', value);
    this.refreshBindingAcknowledgements(file, value);
    const bindings = this.refresh(file);
    const tokenFile = markerName('tokens', token);
    for (const marker of this.refresh(tokenFile)) {
      // Binding-loss evidence belongs to the owner that produced the token. It must
      // survive a reader restart while that owner is still unverified.
      const path = join(dirname(marker.path), file);
      if (this.acknowledgedBindings.has(this.bindingKey(dirname(marker.path), file))) continue;
      if (bindings.some(binding => binding.path === path) || this.markerValue(marker.path, 'tokens', tokenFile) === undefined) continue;
      try { this.publish(path, value); }
      catch (error) { if (!missing(error)) throw error; continue; }
      if (!marker.removable) {
        this.unverifiedBindings.add(file);
        this.acknowledgedOwners.set(file, dirname(marker.path));
      }
      bindings.push({ path, removable: marker.removable });
    }
    if (bindings.length) this.recovered.set(file, bindings);
  }

  hasBindingLoss(token: string, uri: string) {
    const value = JSON.stringify([token, uri]);
    const file = markerName('bindings', value);
    this.refreshBindingAcknowledgements(file, value);
    const markers = this.refresh(file);
    const selectedOwner = this.localAcknowledgementOwners.has(file) ? this.acknowledgedOwners.get(file) : undefined;
    if (selectedOwner !== undefined) {
      const marker = markers.find(candidate => dirname(candidate.path) === selectedOwner);
      if (!marker || this.acknowledgedBindings.has(this.bindingKey(selectedOwner, file))) {
        if (marker?.removable) this.acknowledge(file, selectedOwner);
        return false;
      }
      return true;
    }
    let pending: RecoveryMarker | undefined;
    for (const marker of markers) {
      const owner = dirname(marker.path);
      if (this.acknowledgedBindings.has(this.bindingKey(owner, file))) {
        if (marker.removable) this.acknowledge(file, owner);
      } else pending ??= marker;
    }
    if (!pending) {
      const tokenMarkers = this.refresh(markerName('tokens', token));
      pending = tokenMarkers.find(marker => (!marker.removable || marker.unreadable) &&
        !this.acknowledgedBindings.has(this.bindingKey(dirname(marker.path), file)));
    }
    if (!pending) return false;
    this.reported.add(dirname(pending.path));
    this.acknowledgedOwners.set(file, dirname(pending.path));
    return true;
  }

  acknowledgeSession(kind: keyof UsedSessions, value: string) {
    const file = markerName(kind, value);
    const owner = this.ownerFor(file);
    if (owner !== undefined) {
      this.acknowledgedUnreadable.add(file);
      this.acknowledge(file, owner);
    }
  }

  acknowledgeToken(token: string, uri?: string) {
    const file = markerName('tokens', token);
    const bindingValue = uri === undefined ? undefined : JSON.stringify([token, uri]);
    const bindingFile = bindingValue === undefined ? undefined : markerName('bindings', bindingValue);
    if (bindingFile && bindingValue) this.refreshBindingAcknowledgements(bindingFile, bindingValue);
    const owner = bindingFile ? this.ownerFor(bindingFile) ?? this.ownerFor(file) : this.ownerFor(file);
    if (owner === undefined) return;
    this.acknowledgedUnreadable.add(file);
    this.acknowledgedOwners.set(file, owner);
    if (bindingFile) {
      this.acknowledgedOwners.set(bindingFile, owner);
      this.localAcknowledgementOwners.add(bindingFile);
      this.rememberBindingAcknowledgement(bindingFile, JSON.stringify([token, uri]), owner);
    }
    this.acknowledge(file, owner);
  }

  acknowledgeBinding(token: string, uri: string) {
    const file = markerName('bindings', JSON.stringify([token, uri]));
    this.refreshBindingAcknowledgements(file, JSON.stringify([token, uri]));
    const owner = this.ownerFor(file);
    if (owner === undefined) return;
    this.acknowledgedOwners.set(markerName('tokens', token), owner);
    this.localAcknowledgementOwners.add(file);
    this.rememberBindingAcknowledgement(file, JSON.stringify([token, uri]), owner);
    this.acknowledge(file, owner);
  }

  /** A deleted binding has no remaining URI-specific recovery state. Keep its shared token evidence. */
  forgetBinding(token: string, uri: string) {
    const value = JSON.stringify([token, uri]);
    const binding = markerName('bindings', value), acknowledgement = markerName('acks', value);
    for (const name of names(this.root)) {
      if (name !== 'legacy' && !/^[\da-f-]{36}$/.test(name)) continue;
      const directory = join(this.root, name);
      if (!this.recoveryFiles(directory).length) continue;
      rmSync(join(directory, binding), { force: true });
      rmSync(join(directory, acknowledgement), { force: true });
      this.acknowledgedBindings.delete(this.bindingKey(directory, binding));
      this.syncDirectory(directory);
    }
    this.recovered.delete(binding);
    this.unverifiedBindings.delete(binding);
    this.acknowledgedOwners.delete(binding);
    this.localAcknowledgementOwners.delete(binding);
  }

  private ownerFor(file: string) {
    const markers = this.refresh(file);
    const existing = this.acknowledgedOwners.get(file);
    if (existing !== undefined && (this.localAcknowledgementOwners.has(file) || markers.some(candidate => dirname(candidate.path) === existing &&
      !this.acknowledgedBindings.has(this.bindingKey(existing, file))))) return existing;
    // A live loss must not consume a sibling's evidence that this reader never imported or reported.
    const candidates = markers.filter(candidate => this.reported.has(dirname(candidate.path)));
    const marker = (this.preferredOwner && candidates.find(candidate => candidate.removable && dirname(candidate.path) === this.preferredOwner &&
      !this.acknowledgedBindings.has(this.bindingKey(this.preferredOwner, file)))) ??
      candidates.find(candidate => candidate.removable && !this.acknowledgedBindings.has(this.bindingKey(dirname(candidate.path), file))) ??
      candidates.find(candidate => !this.acknowledgedBindings.has(this.bindingKey(dirname(candidate.path), file))) ?? candidates[0];
    if (!marker) return;
    const owner = dirname(marker.path);
    this.acknowledgedOwners.set(file, owner);
    return owner;
  }

  private acknowledge(file: string, owner: string) {
    const markers = this.refresh(file);
    const marker = markers.find(candidate => candidate.removable && dirname(candidate.path) === owner);
    if (!marker) {
      // An unverified owner may still be live. Keep its durable marker until a
      // later refresh can prove that owner retired and remove it physically.
      return;
    }
    const directory = dirname(marker.path);
    try { rmSync(marker.path, { force: true }); }
    catch (error) { if (!marker.unreadable) throw error; return; }
    this.syncDirectory(directory);
    this.prune(directory);
    this.unverifiedBindings.delete(file);
    this.recovered.set(file, markers.filter(candidate => candidate.path !== marker.path));
  }

  private bindingKey(owner: string, file: string) { return `${owner}\0${file}`; }

  private refreshBindingAcknowledgements(file: string, value: string) {
    const ack = markerName('acks', value);
    for (const name of names(this.root)) {
      if (name !== 'legacy' && !/^[\da-f-]{36}$/.test(name)) continue;
      const directory = join(this.root, name);
      if (this.markerValue(join(directory, ack), 'acks', ack) !== value) continue;
      this.acknowledgedBindings.add(this.bindingKey(directory, file));
      this.acknowledgedOwners.set(file, directory);
    }
  }

  private rememberBindingAcknowledgement(file: string, value: string, owner: string) {
    this.acknowledgedBindings.add(this.bindingKey(owner, file));
    const ack = markerName('acks', value);
    const path = join(owner, ack);
    if (this.markerValue(path, 'acks', ack) === value) return;
    try { this.publish(path, value); }
    catch (error) { if (!missing(error)) throw error; }
  }

  /** Refresh a marker whose sibling extension host may have published or acknowledged it. */
  private refresh(file: string) {
    const refreshed: RecoveryMarker[] = [];
    const kind = markerPattern.exec(file)?.[1] as Kind | undefined;
    if (!kind) return refreshed;
    for (const name of names(this.root)) {
      if (name !== 'legacy' && !/^[\da-f-]{36}$/.test(name)) continue;
      const directory = join(this.root, name);
      const state = this.readOwnerState(directory, name === 'legacy');
      if (!state || state === 'active') continue;
      const path = join(directory, file);
      const value = this.markerValue(path, kind, file);
      if (value === undefined) continue;
      if (value === null && !this.recoveryFiles(directory).includes(file)) continue;
      refreshed.push({ path, removable: state === 'retired', ...(value === null && { unreadable: true }) });
    }
    this.recovered.set(file, refreshed);
    return refreshed;
  }

  close() {
    active.delete(this.directory);
    if (this.initialized) {
      this.publish(join(this.directory, 'closed'), '');
      this.prune(this.directory);
    }
  }

  private prune(directory: string) {
    const files = names(directory);
    if (files.some(file => /^(tokens|profiles|bindings)-[\da-f]{64}$/.test(file))) return;
    for (const file of files) if (file === 'owner' || file === 'closed' || file.startsWith('acks-') || file.endsWith('.tmp')) rmSync(join(directory, file), { force: true });
    if (directory === join(this.root, 'legacy')) return;
    try { rmdirSync(directory); }
    catch (error) {
      if (!missing(error) && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
    }
    this.syncDirectory(this.root);
  }
}
