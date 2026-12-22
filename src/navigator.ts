import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { open, queryCommand, schemas, tables, columns, capMySqlLockWait } from './drivers.ts';
import type { ConnConfig, Driver, Column, ObjectDetail, TableObjectKind } from './drivers.ts';
import { triggerSqlPreview } from './sql.ts';
import { credentialTarget, displayLabel, displayName, displaySql, effectiveSsl, endpointTarget, postgresIsolationApproval, hasPostgresSessionAffinity, hasMySqlCancellationRoute, mysqlCancellationApproval, hasMySqlCancellationChoice, mysqlCloseOnStopChoice, postgresAffinityRequired, requireBoundPostgresSchema,
  mysqlProductionAccess, mysqlWriteApproval, productionSocketOwner, requireApprovedTransport, sameRetainedTarget, sameTarget, socketOwnerApproval, trustedSocketOwner } from './operation-target.ts';
import { ProfileStore, profileConflict, profilePublicationUncertain } from './profile-store.ts';
import { readCa } from './private-ca.ts';
import { unverifiedStorageUri } from './private-file.ts';
import { credentialKey, legacyPasswordKey, passwordKeys, SecretCleanupStore, type Retirement } from './secret-cleanup-store.ts';
import { ConnectionActionError, MySqlSessionMismatchError } from './connection-error.ts';

// VS Code turns [label](command:…) in notification text into a link that runs the command, so server text must not form one.
// A server error can run to megabytes. Keep its start and its end, where callers append what to do next.
const clipError = (text: string) => text.length > 4_000 ? `${text.slice(0, 3_000)} … ${text.slice(-1_000)}` : text;
export const errText = (e: unknown) => (e instanceof Error ? clipError(e.message) : String(e)).replaceAll('](', '] (');
export const connectionErrorText = (error: unknown, fallback: string) =>
  error instanceof ConnectionActionError ? errText(error) : fallback;
const displayTreeLabel = (name: string) => errText(displayLabel(name));
// appendCodeblock lets an indented ``` line in database-supplied code close the block, so fence past every backtick run.
const codeTooltip = (code: string) => {
  let length = 3;
  for (const [run] of code.matchAll(/`{3,}/g)) length = Math.max(length, run.length + 1);
  const fence = '`'.repeat(length);
  return new vscode.MarkdownString(`${fence}sql\n${displaySql(code)}\n${fence}`);
};

type Session = { cfg: ConnConfig; driver: Promise<Driver>; connected: boolean };
export type QueryScope = {
  cfg: ConnConfig; schema: string | undefined; document: vscode.TextDocument;
  /** The observed search path can change temporarily without changing the saved reconnect target. */
  sessionSchema?: { name: string | undefined };
};
type Reachability = 'reachable' | 'failed';
const incompleteRemoval = 'SQL Workbench could not verify removal of all previous passwords from SecretStorage. Revoke or rotate the affected database passwords. Reload the VS Code window to retry cleanup.';
type UnknownOutcome = { message: string };
class ProfileTargetChangedError extends ConnectionActionError {
  constructor() { super('The saved connection has changed. Refresh Schemas or run the query again.'); }
}

function waitForSession<T>(promise: Promise<T>, signal?: AbortSignal, onStop?: () => void): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => {
      reject(signal.reason);
      onStop?.();
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    void promise.then(value => {
      signal.removeEventListener('abort', stop);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', stop);
      reject(error);
    });
  });
}

// An invalid setting keeps the default cap rather than lifting it.
export const lockWaitSeconds = () => {
  const seconds = vscode.workspace.getConfiguration('dbClient').get<number>('lockWaitTimeout', 10);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : 10;
};
/** Minutes before an unused production session closes. 0 keeps it open. */
export const productionIdleMinutes = () => {
  const minutes = vscode.workspace.getConfiguration('dbClient').get<number>('productionIdleMinutes', 15);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : 15;
};
const productionTimeout = () => vscode.workspace.getConfiguration('dbClient').get<number>('mysqlProductionTimeoutSeconds', 30);

/** Saved connections, their passwords (SecretStorage) and their open sessions. */
// VS Code's experimental system certificates add every OS root to a TLS connection that passes no `ca` of its own.
// mysql2 passes the private CA only inside its secure context, so the approved CA would stop being the only trust.
function requirePinnedMySqlCa(cfg: ConnConfig) {
  const http = vscode.workspace.getConfiguration('http');
  if (cfg.engine !== 'postgres' && cfg.ca && http.get('experimental.systemCertificatesV2') && http.get('systemCertificates')) {
    throw new ConnectionActionError('A MySQL or MariaDB connection cannot keep its private CA certificate as the only trusted issuer while the VS Code setting http.experimental.systemCertificatesV2 is on. Turn that setting off to connect.');
  }
}

export class Connections {
  private ctx: vscode.ExtensionContext;
  private sessions = new Map<string, Session>();
  private querySessions = new Map<QueryScope, Promise<Driver>>();
  private openSessions = new WeakMap<Driver, Promise<Driver>>();
  /** When each open session last ran something. Wall-clock time, so time the computer spent asleep counts. */
  private lastUsed = new WeakMap<Promise<Driver>, { driver: Driver; at: number }>();
  private metadataSessions = new Map<string, { cfg: ConnConfig; driver: Promise<Driver> }>();
  private metadataQueues = new Map<string, { tail: Promise<unknown>; size: number }>();
  private reachability = new Map<string, Reachability>();
  private disconnected = new Set<string>();
  /** Connection ids and query tabs whose SQL session dropped after it was open. */
  private lost = new Set<string | QueryScope>();
  /** The part of `lost` that SQL Workbench closed itself because the session was idle. */
  private closedIdle = new Set<string | QueryScope>();
  private uncertain = new Map<string, UnknownOutcome>();
  private uncertainShared = new Map<string, UnknownOutcome>();
  private uncertainQueries = new WeakMap<QueryScope, UnknownOutcome>();
  private running = new WeakMap<Driver, Promise<void>>();
  private closing = new Map<Promise<Driver>, { key: string | QueryScope; done: Promise<void> }>();
  private changing?: string;
  private changed = new vscode.EventEmitter<void>();
  private profiles: ProfileStore;
  private secretsCleanup: SecretCleanupStore;
  private browserActiveId?: string;
  private profilePoll: ReturnType<typeof setInterval>;
  private disposing?: Promise<void>;
  readonly onChange = this.changed.event;
  /** Results can outlive their SQL sessions, including after a network failure or closing a query tab. */
  retainedResultProfiles: () => ConnConfig[] = () => [];
  /** Current default schema per connection id. */
  readonly defaults = new Map<string, string | undefined>();
  /** Per connection, bumped whenever its session ends, so the tree shows it collapsed instead of reconnecting. */
  readonly epochs = new Map<string, number>();
  constructor(ctx: vscode.ExtensionContext) {
    this.ctx = ctx;
    const storage = ctx.globalStorageUri;
    const unverifiedNamespace = unverifiedStorageUri(storage, vscode.env.uiKind === vscode.UIKind.Desktop);
    this.profiles = new ProfileStore(storage.fsPath, unverifiedNamespace);
    this.secretsCleanup = new SecretCleanupStore(storage.fsPath, unverifiedNamespace);
    void this.pruneLegacyProfiles();
    void this.retrySecretCleanup().then(failed => {
      if (failed) void vscode.window.showWarningMessage(incompleteRemoval);
    });
    this.profilePoll = setInterval(() => this.reconcileProfiles(), 1_000).unref();
  }

  private legacyProfiles() {
    return this.ctx.globalState.get<ConnConfig[]>('connections', []);
  }

  private async pruneLegacyProfiles() {
    try {
      const legacy = this.legacyProfiles();
      const retained = legacy.filter(cfg => !this.profiles.legacyWasMigrated(cfg.id));
      if (retained.length !== legacy.length) await this.ctx.globalState.update('connections', retained);
    }
    catch { /* The active profile records still win. Retry cleanup on the next activation. */ }
  }

  list(): ConnConfig[] {
    return this.profiles.list(this.legacyProfiles());
  }

  disconnectableProfiles() {
    const profiles = new Map<string, ConnConfig>();
    try { for (const cfg of this.list()) profiles.set(cfg.id, cfg); }
    catch { /* Closing a connection does not require its saved record. */ }
    for (const { cfg } of [...this.sessions.values(), ...this.metadataSessions.values(), ...this.querySessions.keys()]) {
      if (!profiles.has(cfg.id)) profiles.set(cfg.id, cfg);
    }
    return [...profiles.values()];
  }

  currentProfile(cfg: ConnConfig) {
    return this.checkConfig(cfg);
  }
  // Desktop reuses the window for a workspace. Browser tabs sharing that workspace need separate selections.
  get activeId() {
    return vscode.env.uiKind === vscode.UIKind.Web ? this.browserActiveId : this.ctx.workspaceState?.get<string>('active');
  }
  get active(): ConnConfig | undefined {
    const id = this.activeId;
    return this.list().find(c => c.id === id);
  }
  async setActive(cfg: ConnConfig) {
    if (vscode.env.uiKind === vscode.UIKind.Web) this.browserActiveId = cfg.id;
    else await this.ctx.workspaceState.update('active', cfg.id);
    this.changed.fire();
  }
  state(id: string) {
    const session = this.sessions.get(id);
    if (session) return session.connected ? 'connected' : 'connecting';
    return this.reachability.get(id) ?? 'disconnected';
  }

  isDisconnected(id: string) { return this.disconnected.has(id); }
  reconnect(id: string) {
    const reconnecting = this.disconnected.delete(id);
    if (reconnecting) this.changed.fire();
    return reconnecting;
  }
  hasSqlSessions(id: string) {
    return this.sessions.has(id) || [...this.querySessions.keys()].some(scope => scope.cfg.id === id);
  }
  hasQuerySession(scope: QueryScope) {
    return this.querySessions.has(scope) || this.lost.has(scope);
  }
  hasLostSession(key: string | QueryScope) {
    return this.lost.has(key);
  }

  /** Throws once after a SQL session dropped. The server rolled back any open transaction, so the next
   * statement must not quietly autocommit on a fresh connection as if that transaction were still open. */
  checkLost(key: string | QueryScope) {
    const shared = typeof key === 'string';
    const id = shared ? key : key.cfg.id;
    const idle = this.closedIdle.delete(key);
    const loss = this.lost.delete(key)
      ? idle ? 'SQL Workbench closed this production session because it was idle. No transaction was open. Its temporary tables, variables and session settings are gone. Check the selected schema, then run again.'
      : 'The connection was lost. Its transaction and session settings cannot carry over to a new session. Check what was committed and which schema is selected, then run again.'
      : undefined;
    const fallback = this.uncertain.get(id);
    const session = shared ? this.uncertainShared.get(key) : this.uncertainQueries.get(key);
    const unknown = session ?? fallback;
    if (unknown) {
      if (shared) this.uncertainShared.delete(key);
      else this.uncertainQueries.delete(key);
      if (fallback === unknown) this.uncertain.delete(id);
      throw new ConnectionActionError(loss ? `${unknown.message}\n${loss}` : unknown.message);
    }
    if (loss) throw new ConnectionActionError(loss);
  }

  /** A shared session that ran statements before this activation ended with the old extension host. */
  markLost(id: string) { this.lost.add(id); }

  recordUnknownOutcome(cfg: ConnConfig, message: string, scope?: QueryScope) {
    const outcome = { message };
    this.uncertain.set(cfg.id, outcome);
    if (scope) this.uncertainQueries.set(scope, outcome);
    else this.uncertainShared.set(cfg.id, outcome);
  }

  private readProfile(id: string) {
    return this.profiles.read(id, this.legacyProfiles().find(cfg => cfg.id === id));
  }

  private currentProfiles(cfg: ConnConfig) {
    if (this.disposing) throw new ConnectionActionError('SQL Workbench is shutting down.');
    if (this.changing === cfg.id) throw new ConnectionActionError('The connection is being updated. Try again once it is saved.');
    const record = this.readProfile(cfg.id);
    const saved = record.cfg;
    const effective = this.profiles.effective(record);
    if (!saved || !effective) throw new ProfileTargetChangedError();
    return { saved, effective };
  }

  profileForEdit(cfg: ConnConfig) {
    const { saved, effective } = this.currentProfiles(cfg);
    if (!sameRetainedTarget(saved, cfg) && !sameRetainedTarget(effective, cfg)) throw new ProfileTargetChangedError();
    return saved;
  }

  private checkConfig(cfg: ConnConfig) {
    const { effective } = this.currentProfiles(cfg);
    if (!sameRetainedTarget(effective, cfg)) throw new ProfileTargetChangedError();
    requireApprovedTransport(effective);
    return effective;
  }

  /** The long-lived session for a connection, opened on demand. */
  async driver(cfg: ConnConfig, signal?: AbortSignal): Promise<Driver> {
    signal?.throwIfAborted();
    this.checkConfig(cfg);
    if (this.isDisconnected(cfg.id)) throw new ConnectionActionError('Expand the connection in Schemas to reconnect.');
    let session = this.sessions.get(cfg.id);
    // Another window can edit the saved connection, and only that window closes its sessions.
    if (session && !sameRetainedTarget(session.cfg, cfg)) {
      const wasConnected = session.connected;
      this.drop(cfg.id, session);
      void this.retire(cfg.id, session.driver).catch(() => {});
      if (wasConnected) {
        this.lost.add(cfg.id);
        throw new Error('The connection session was replaced. Run the statement again.');
      }
      session = undefined;
    }
    if (!session) {
      let schema: string | undefined;
      const lost = () => this.drop(cfg.id, mine, true);
      const driver = this.openSession(cfg, lost, signal, async d => {
        await capMySqlLockWait(d, lockWaitSeconds());
        if (!postgresAffinityRequired(this.checkConfig(cfg))) schema = await d.currentSchema().catch(() => undefined);
      });
      const mine: Session = { cfg, driver, connected: false };
      this.sessions.set(cfg.id, mine);
      mine.driver.then(d => {
        if (this.sessions.get(cfg.id) !== mine) return;
        this.openSessions.set(d, mine.driver);
        this.lastUsed.set(mine.driver, { driver: d, at: Date.now() });
        mine.connected = true;
        this.reachability.set(cfg.id, 'reachable');
        if (schema !== undefined) this.defaults.set(cfg.id, schema);
        this.changed.fire();
      }, lost);
      this.changed.fire();
      return mine.driver;
    }
    return waitForSession(session.driver, signal);
  }

  async queryDriver(scope: QueryScope, finishTransaction = false, signal?: AbortSignal,
    transactionStatus = (driver: Driver) => driver.transactionStatus()): Promise<Driver> {
    signal?.throwIfAborted();
    const { cfg, schema } = scope;
    const existing = this.querySessions.get(scope);
    if (scope.document.isClosed) throw new Error('The query tab is closed. Run the query again from an open tab.');
    let current: ConnConfig;
    try {
      current = this.checkConfig(cfg);
    } catch (e) {
      // A different window may have replaced the saved target while this tab still owns its old session.
      // Retire it before reporting the mismatch, so a later retry cannot run on that stale transaction.
      if (existing && e instanceof ProfileTargetChangedError) {
        this.lost.add(scope);
        void this.closeQuery(scope, true).catch(() => {});
      }
      throw e;
    }
    if (existing) {
      if (postgresAffinityRequired(current)) {
        if (!finishTransaction) requireBoundPostgresSchema(current);
        const retained = await waitForSession(existing, signal);
        await this.assertCurrentSession(cfg, retained, scope);
        if (await transactionStatus(retained) === 'idle') requireBoundPostgresSchema(current);
      }
      return waitForSession(existing, signal);
    }
    if (this.isDisconnected(cfg.id)) throw new ConnectionActionError('Expand the connection in Schemas to reconnect.');
    requireBoundPostgresSchema(current);
    if (!schema) throw new Error(`Choose a schema for the query tab before running it.`);

    let ready = false;
    const forget = () => {
      if (this.querySessions.get(scope) !== session) return;
      this.querySessions.delete(scope);
      if (ready) {
        this.lost.add(scope);
        scope.sessionSchema = undefined;
        this.changed.fire();
      }
    };
    const session = this.openSession(cfg, forget, signal, async d => {
      requireBoundPostgresSchema(this.checkConfig(cfg));
      await capMySqlLockWait(d, lockWaitSeconds());
      await d.setSchema(schema);
    });
    this.querySessions.set(scope, session);
    void session.then(d => {
      this.openSessions.set(d, session);
      this.lastUsed.set(session, { driver: d, at: Date.now() });
      ready = true;
    }, forget);
    return session;
  }

  isCurrentSession(cfg: ConnConfig, driver: Driver, scope?: QueryScope): boolean {
    try { this.checkConfig(cfg); } catch { return false; }
    if (scope && (scope.document.isClosed || scope.cfg.id !== cfg.id || !sameRetainedTarget(scope.cfg, cfg))) return false;
    const retained = scope ? this.querySessions.get(scope) : this.sessions.get(cfg.id)?.driver;
    return !!retained && this.openSessions.get(driver) === retained;
  }

  /** Confirm that a driver is still the retained session selected before dispatch. Never reconnects. */
  assertCurrentSession(cfg: ConnConfig, driver: Driver, scope?: QueryScope): Promise<void> {
    return this.withCurrentSession(cfg, driver, scope, () => {});
  }

  private async withCurrentSession<T>(cfg: ConnConfig, driver: Driver, scope: QueryScope | undefined, action: () => T): Promise<Awaited<T>> {
    this.checkConfig(cfg);
    if (scope) {
      if (scope.document.isClosed) throw new Error(`The query tab is closed. Run the query again from an open tab.`);
      if (scope.cfg.id !== cfg.id || !sameRetainedTarget(scope.cfg, cfg)) {
        throw new Error(`The query tab's connection has changed. Run it again after selecting the saved connection.`);
      }
      const promise = this.querySessions.get(scope);
      if (!promise) throw new Error(`The query tab's connection session is no longer available. Run the query again.`);
      const current = await promise.catch(() => undefined);
      if (this.querySessions.get(scope) !== promise || current !== driver) {
        throw new Error(`The query tab's connection session was replaced. Run the query again.`);
      }
      if (scope.document.isClosed) throw new Error(`The query tab is closed. Run the query again from an open tab.`);
    } else {
      const session = this.sessions.get(cfg.id);
      if (!session || !sameRetainedTarget(session.cfg, cfg)) {
        throw new Error(`The connection session was replaced. Run the query again.`);
      }
      const current = await session.driver.catch(() => undefined);
      if (this.sessions.get(cfg.id) !== session || current !== driver) {
        throw new Error(`The connection session was replaced. Run the query again.`);
      }
    }
    this.checkConfig(cfg);
    return await action();
  }

  /** Keep a dispatched statement or grid transaction on its session until its response is known. */
  runInSession<T>(cfg: ConnConfig, driver: Driver, scope: QueryScope | undefined, action: () => Promise<T>): Promise<Awaited<T>> {
    return this.withCurrentSession(cfg, driver, scope, async () => {
      if (this.running.has(driver)) throw new Error('The SQL session is already executing.');
      let finished!: () => void;
      this.running.set(driver, new Promise<void>(resolve => { finished = resolve; }));
      try { return await action(); }
      finally {
        this.running.delete(driver);
        this.touch(driver);
        finished();
      }
    });
  }

  /** Restart a SQL session's idle time. */
  touch(driver: Driver) {
    const session = this.openSessions.get(driver);
    if (session) this.lastUsed.set(session, { driver, at: Date.now() });
  }

  private idleDriver(session: Promise<Driver>, limit: number) {
    const last = this.lastUsed.get(session);
    return last && Date.now() - last.at >= limit && !last.driver.busy && !this.running.has(last.driver) ? last.driver : undefined;
  }

  /** Production SQL sessions unused for `limit` milliseconds whose server last reported autocommit on and no open transaction.
   * With autocommit off a new session would commit each write by itself, so those stay open like an unknown state does. */
  idleProductionSessions(limit: number) {
    const idle: { key: string | QueryScope; driver: Driver }[] = [];
    const sessions = [...[...this.sessions].map(([id, { cfg, driver }]) => [id, cfg, driver] as const),
      ...[...this.querySessions].map(([scope, driver]) => [scope, scope.cfg, driver] as const)];
    for (const [key, cfg, session] of sessions) {
      const driver = cfg.production === false ? undefined : this.idleDriver(session, limit);
      if (driver?.transactionState === 'idle') idle.push({ key, driver });
    }
    return idle;
  }

  /** Close one session from `idleProductionSessions`. `notify` makes the next run on it stop once and say what was lost. */
  closeIdle(key: string | QueryScope, driver: Driver, notify: boolean) {
    const session = this.openSessions.get(driver);
    if (typeof key === 'string') {
      if (!session || this.sessions.get(key)?.driver !== session) return;
      this.sessions.delete(key);
      if (notify) this.defaults.delete(key);
    } else {
      if (!session || this.querySessions.get(key) !== session) return;
      this.querySessions.delete(key);
      key.sessionSchema = undefined;
    }
    if (notify) {
      this.lost.add(key);
      this.closedIdle.add(key);
    }
    void this.retire(key, session).catch(() => {});
    this.changed.fire();
  }

  /** Metadata sessions hold no user state, and the next catalog request opens a new one. */
  closeIdleMetadata(limit: number) {
    for (const [id, { cfg, driver }] of this.metadataSessions) {
      if (cfg.production === false || this.metadataQueues.has(id) || !this.idleDriver(driver, limit)) continue;
      this.metadataSessions.delete(id);
      void this.retire(id, driver).catch(() => {});
    }
  }

  private retire(key: string | QueryScope, session: Promise<Driver>) {
    const existing = this.closing.get(session);
    if (existing) return existing.done;
    const done = session.then(async d => {
      await this.running.get(d);
      await d.close();
    }, () => {}).finally(() => { this.closing.delete(session); });
    this.closing.set(session, { key, done });
    return done;
  }

  /** The extension's own session for schema browsing, completion and edit targets, so nothing it runs lands in a
   * SQL session: an aborted transaction, cleared warnings, or a lock held until the user's COMMIT. */
  async metadata(cfg: ConnConfig, signal?: AbortSignal): Promise<Driver> {
    signal?.throwIfAborted();
    this.checkConfig(cfg);
    if (this.isDisconnected(cfg.id)) throw new ConnectionActionError('Expand the connection in Schemas to reconnect.');
    const existing = this.metadataSessions.get(cfg.id);
    if (existing && sameRetainedTarget(existing.cfg, cfg)) return waitForSession(existing.driver, signal);
    if (existing) void existing.driver.then(d => d.close(), () => {});
    const forget = () => { if (this.metadataSessions.get(cfg.id) === mine) this.metadataSessions.delete(cfg.id); };
    const mine = {
      cfg,
      driver: this.openSession(cfg, forget, signal, async d => {
        // PostgreSQL gets transaction-local settings before each catalog read.
        if (this.checkConfig(cfg).engine !== 'postgres') {
          if (d.configureMetadata) await d.configureMetadata();
          else await queryCommand(d, d.setup);
        }
      }),
    };
    this.metadataSessions.set(cfg.id, mine);
    void mine.driver.catch(forget);
    return mine.driver;
  }

  async withMetadata<T>(cfg: ConnConfig, action: (driver: Driver) => Promise<T>, cancel?: AbortSignal): Promise<T> {
    cancel?.throwIfAborted();
    const queue = this.metadataQueues.get(cfg.id) ?? { tail: Promise.resolve(), size: 0 };
    if (queue.size >= 16) throw new ConnectionActionError('Too many pending catalog requests. Try again shortly.');
    this.metadataQueues.set(cfg.id, queue);
    queue.size++;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new ConnectionActionError('The catalog request timed out. Refresh Schemas and try again.')), 8_000);
    const signal = cancel ? AbortSignal.any([cancel, timeout.signal]) : timeout.signal;
    // The caller stops waiting at once, but superseded work gets a second to finish so that rapid selection reuses this
    // connection instead of opening and dropping one per row. Work still running then is stopped as before.
    const supersede = () => setTimeout(() => timeout.abort(cancel!.reason), 1_000);
    cancel?.addEventListener('abort', supersede, { once: true });
    const task = queue.tail.then(async () => {
      signal.throwIfAborted();
      const opening = this.metadata(cfg, timeout.signal);
      const session = this.metadataSessions.get(cfg.id);
      const driver = await opening;
      signal.throwIfAborted();
      let aborted = false;
      const abort = () => {
        if (aborted) return;
        aborted = true;
        if (session && this.metadataSessions.get(cfg.id) === session) this.metadataSessions.delete(cfg.id);
        driver.abort();
      };
      const checkOwner = () => {
        signal.throwIfAborted();
        if (!session || this.metadataSessions.get(cfg.id) !== session) throw new ConnectionActionError('The catalog session changed. Refresh and try again.');
        return this.checkConfig(cfg);
      };
      const run = async () => {
        const current = checkOwner();
        if (current.engine !== 'postgres') return action(driver);
        // Only reuse a PostgreSQL metadata connection after an acknowledged cleanup.
        try { await queryCommand(driver, 'BEGIN READ ONLY'); }
        catch (error) { abort(); throw error; }
        try {
          await driver.configureMetadata?.(true);
          checkOwner();
          return await action(driver);
        } finally {
          if (!timeout.signal.aborted) {
            try { await queryCommand(driver, 'ROLLBACK'); }
            catch (error) { abort(); throw error; }
          }
        }
      };
      const result = await waitForSession(run(), timeout.signal, abort);
      checkOwner();
      return result;
    });
    queue.tail = task.catch(() => {}).finally(() => {
      const session = this.metadataSessions.get(cfg.id)?.driver;
      void session?.then(driver => { this.lastUsed.set(session, { driver, at: Date.now() }); }, () => {});
      if (--queue.size === 0 && this.metadataQueues.get(cfg.id) === queue) this.metadataQueues.delete(cfg.id);
    });
    try { return await waitForSession(task, signal); }
    finally {
      clearTimeout(timer);
      cancel?.removeEventListener('abort', supersede);
    }
  }

  async closeQuery(scope: QueryScope, preserveLoss = false) {
    const session = this.querySessions.get(scope);
    this.querySessions.delete(scope);
    scope.sessionSchema = undefined;
    if (!preserveLoss) {
      this.lost.delete(scope);
      this.closedIdle.delete(scope);
    }
    if (session) await this.retire(scope, session);
    else await [...this.closing.values()].find(close => close.key === scope)?.done;
  }

  /** A separate connection, e.g. for applying grid edits in their own transaction. */
  fresh(cfg: ConnConfig, onLost?: () => void, signal?: AbortSignal): Promise<Driver> {
    return this.openSession(cfg, onLost, signal);
  }

  private openSession(cfg: ConnConfig, onLost?: () => void, signal?: AbortSignal, prepare?: (driver: Driver) => Promise<void>) {
    const timeout = AbortSignal.timeout(30_000);
    const setup = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let driver: Driver | undefined;
    const abort = () => {
      const d = driver;
      driver = undefined;
      d?.abort();
    };
    const opening = (async () => {
      setup.throwIfAborted();
      requirePinnedMySqlCa(cfg);
      const saved = this.checkConfig(cfg);
      const { password } = await this.savedCredential(saved);
      setup.throwIfAborted();
      const current = this.checkConfig(saved);
      requirePinnedMySqlCa(current);
      const secret = requireSavedPassword(password);
      requireApprovedTransport(current, secret);
      const d = driver = await open(current, secret, onLost, setup, productionTimeout());
      try {
        setup.throwIfAborted();
        if (prepare) await prepare(d);
        setup.throwIfAborted();
        return d;
      } catch (error) {
        if (setup.aborted) abort();
        else await d.close();
        throw error;
      }
    })();
    return waitForSession(opening, setup, abort);
  }
  private async savedCredential(cfg?: ConnConfig): Promise<{ stored?: string; password: string | null }> {
    if (!cfg) return { password: '' };
    const stored = cfg.passwordKey ? await this.ctx.secrets.get(credentialKey(cfg.id, cfg.passwordKey)) : undefined;
    if (stored !== undefined) {
      try {
        const record = JSON.parse(stored);
        if (record?.id === cfg.id && record.target === credentialTarget(cfg) && typeof record.password === 'string') {
          return { stored, password: record.password };
        }
      } catch { /* A malformed secret cannot authorize a login. */ }
      return { stored, password: null };
    }
    const legacy = await this.ctx.secrets.get(legacyPasswordKey(cfg.id, cfg.passwordKey));
    // Legacy profiles with no stored secret historically connected with an empty password.
    return { stored: legacy, password: !cfg.passwordKey && legacy === undefined ? '' : null };
  }

  private liveSecretKeys(id: string) {
    const { cfg: saved, revision, confirmed, retireCredentials } = this.readProfile(id);
    return { revision, confirmed, retired: !saved && retireCredentials === true, keys: saved ? passwordKeys(id, saved.passwordKey) : [] };
  }

  private retrySecretCleanup(retirement?: Retirement) {
    return this.secretsCleanup.retry(id => this.liveSecretKeys(id), this.ctx.secrets, retirement).catch(() => 1);
  }

  private prepareRetirement(saved: ConnConfig, revision: number) {
    try {
      const generations = this.profiles.credentialGenerations(saved.id, revision - 1);
      for (const cfg of [saved, ...this.legacyProfiles()]) {
        if (cfg.id === saved.id && cfg.passwordKey) generations.add(cfg.passwordKey);
      }
      return this.secretsCleanup.prepareRetirement(saved.id, revision, generations);
    } catch (cause) {
      throw new ConnectionActionError('The connection was not deleted because password cleanup could not be scheduled. Check extension storage and retry Delete Connection. Revoke or rotate the database password if removal cannot be verified.', { cause });
    }
  }

  private assertDraft(id: string, old?: ConnConfig) {
    const record = this.readProfile(id);
    const { cfg: saved, revision } = record;
    if (!saved && !old && !revision) return record;
    if (!saved || !old || saved.profileRevision !== old.profileRevision || !sameRetainedTarget(saved, old) ||
      saved.name !== old.name || saved.production !== old.production) {
      throw profileConflict();
    }
    return record;
  }
  /** Test draft settings and return the saved password observed alongside the test. `warn` receives problems that
   * do not block saving, such as a MySQL production login that cannot verify its sessions. */
  async test(cfg: ConnConfig, password?: string, old = this.readProfile(cfg.id).cfg,
    warn?: (detail: string) => void, cancel?: AbortSignal): Promise<string | null> {
    cancel?.throwIfAborted();
    if (this.changing === cfg.id) throw new ConnectionActionError('The connection is being updated. Try again once it is saved.');
    const { cfg: savedCfg } = this.assertDraft(cfg.id, old);
    requireApprovedTransport(cfg);
    requirePasswordForTarget(cfg, password, savedCfg);
    const { password: saved } = await this.savedCredential(savedCfg);
    this.assertDraft(cfg.id, old);
    if (this.changing === cfg.id) throw new ConnectionActionError('The connection is being updated. Try again once it is saved.');
    requirePinnedMySqlCa(cfg);
    const secret = password ?? requireSavedPassword(saved);
    requireApprovedTransport(cfg, secret);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new ConnectionActionError('The connection test timed out.')), 30_000);
    const signal = cancel ? AbortSignal.any([cancel, timeout.signal]) : timeout.signal;
    const owned = new Set<Driver>();
    const connect = async () => {
      signal.throwIfAborted();
      const driver = await open(cfg, secret, undefined, signal, productionTimeout());
      if (signal.aborted) {
        driver.abort();
        signal.throwIfAborted();
      }
      owned.add(driver);
      return driver;
    };
    const testing = (async () => {
      const driver = await connect();
      if (cfg.production && (warn || mysqlProductionAccess(cfg) === 'write') && driver.schemaForConfirmation) {
        try {
          const metadata = await connect();
          await driver.schemaForConfirmation(metadata);
        } catch (e) {
          signal.throwIfAborted();
          if (e instanceof MySqlSessionMismatchError) throw e;
          if (mysqlProductionAccess(cfg) === 'write') {
            throw new ConnectionActionError('Confirmed writes require a verified MySQL or MariaDB session. Check the database account, Performance Schema access and proxy routing.', { cause: e });
          }
          warn?.(connectionErrorText(e, 'The connection test could not verify the SQL session.'));
        }
      }
    })().finally(async () => {
      if (!signal.aborted) await Promise.all([...owned].map(driver => driver.close()));
      owned.clear();
    });
    try {
      await waitForSession(testing, signal, () => {
        for (const driver of owned) driver.abort();
      });
    } finally { clearTimeout(timer); }
    this.assertDraft(cfg.id, old);
    return saved;
  }
  private drop(id: string, session: Session, failed = false) {
    if (this.sessions.get(id) !== session) return;
    this.sessions.delete(id);
    this.defaults.delete(id);
    if (failed) this.reachability.set(id, 'failed');
    if (failed && session.connected) this.lost.add(id);
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    this.changed.fire();
  }
  /** Publish a schema observed on a retained session without issuing another query. */
  recordSchema(cfg: ConnConfig, schema: string | undefined): void {
    if (this.defaults.get(cfg.id) === schema) return;
    this.defaults.set(cfg.id, schema);
    this.changed.fire();
  }
  /** Re-read the default schema (the user may have run USE / SET search_path). */
  async syncSchema(cfg: ConnConfig) {
    const session = this.sessions.get(cfg.id);
    if (!session) return;
    const d = await session.driver.catch(() => undefined);
    if (!d) return;
    let profile: ConnConfig;
    try { profile = this.checkConfig(session.cfg); }
    catch { return; }
    const s = postgresAffinityRequired(profile) ? undefined : await d.currentSchema().catch(() => undefined);
    if (this.sessions.get(cfg.id) !== session) return;
    this.recordSchema(cfg, s);
  }
  async disconnect(id: string, preserveLoss = false) {
    if (!preserveLoss) {
      this.lost.delete(id);
      this.closedIdle.delete(id);
    }
    const session = this.sessions.get(id);
    if (preserveLoss && session?.connected) this.lost.add(id);
    if (session) this.drop(id, session);
    const closing = session && this.retire(id, session.driver);
    const queries = [...this.querySessions.keys()].filter(scope => scope.cfg.id === id);
    if (preserveLoss) for (const scope of queries) this.lost.add(scope);
    const metadata = this.metadataSessions.get(id);
    this.metadataSessions.delete(id);
    await Promise.all([
      closing,
      metadata?.driver.then(d => d.close(), () => {}),
      ...queries.map(scope => this.closeQuery(scope, preserveLoss)),
      ...[...this.closing.values()].filter(({ key }) => (typeof key === 'string' ? key : key.cfg.id) === id).map(close => close.done),
    ]);
  }
  async disconnectExplicitly(id: string) {
    this.disconnected.add(id);
    this.reachability.delete(id);
    if (!this.sessions.has(id)) this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    const closed = this.disconnect(id, true);
    this.changed.fire();
    await closed;
  }
  async save(cfg: ConnConfig, password?: string, old?: ConnConfig, testedSavedPassword?: string | null, confirmClose?: () => Promise<boolean>) {
    const record = this.assertDraft(cfg.id, old);
    requireApprovedTransport(cfg);
    requirePasswordForTarget(cfg, password, old);
    if (old) {
      const effective = this.profiles.effective(record);
      const replace = !sameTarget(old, cfg) || (effective && !sameTarget(effective, cfg)) ||
        (password !== undefined && (!old.passwordKey || password !== testedSavedPassword));
      if (replace && confirmClose && !(await confirmClose())) return false;
    }
    await this.change(cfg.id, old, cfg, password, testedSavedPassword);
    return true;
  }
  async remove(cfg: ConnConfig) {
    const record = this.readProfile(cfg.id);
    const effective = this.profiles.effective(record);
    const expected = record.cfg && effective && effective.production === cfg.production && sameRetainedTarget(effective, cfg)
      ? { ...record.cfg, name: cfg.name, profileRevision: cfg.profileRevision } : cfg;
    await this.change(cfg.id, expected);
  }

  private async change(id: string, old?: ConnConfig, cfg?: ConnConfig, password?: string, testedSavedPassword?: string | null) {
    if (this.changing !== undefined) throw new Error('A connection update is already in progress. Try again once it finishes.');
    this.changing = id;
    let stagedKey: string | undefined;
    let stagedToken: string | undefined;
    let publicationAttempted = false;
    try {
      const { cfg: saved } = this.assertDraft(id, old);
      const credential = cfg && saved && await this.savedCredential(saved);
      const savedPassword = credential?.password;
      const effective = this.profiles.effective(this.assertDraft(id, old));
      if (saved && testedSavedPassword !== undefined && savedPassword !== testedSavedPassword) {
        throw new Error('The saved password changed during the connection test. Open Edit Connection to try again.');
      }
      if (cfg && password === undefined && savedPassword === null) requireSavedPassword(savedPassword);
      if (cfg) requireApprovedTransport(cfg, password ?? savedPassword ?? '');
      const credentialsChanged = cfg && (!saved || credentialTarget(saved) !== credentialTarget(cfg) ||
        (password !== undefined && (!saved.passwordKey || password !== savedPassword)));
      const replacement = !cfg || !saved || !sameTarget(saved, cfg) || (effective && !sameTarget(effective, cfg)) || credentialsChanged;
      const revision = (saved?.profileRevision ?? 0) + 1;
      const next = cfg && {
        ...cfg, profileRevision: revision, targetRevision: replacement ? revision : saved?.targetRevision,
        postgresSessionAffinity: hasPostgresSessionAffinity(cfg) ? cfg.postgresSessionAffinity : undefined,
        mysqlCancellationRoute: hasMySqlCancellationChoice(cfg) ? cfg.mysqlCancellationRoute : undefined,
        mysqlWriteApproval: mysqlProductionAccess(cfg) === 'write' ? cfg.mysqlWriteApproval : undefined,
        passwordKey: credentialsChanged ? randomUUID() : saved?.passwordKey,
      };
      const retirement = saved && !next ? this.prepareRetirement(saved, revision) : undefined;
      if (saved && credentialsChanged) {
        this.assertDraft(id, old);
        for (const key of passwordKeys(id, saved.passwordKey)) this.secretsCleanup.enqueue(id, key, revision, saved.passwordKey);
      }
      if (credentialsChanged) {
        // Publish a new credential under its own key before exposing the settings that use it.
        stagedKey = credentialKey(id, next!.passwordKey!);
        stagedToken = this.secretsCleanup.begin(id, stagedKey, next!.passwordKey);
        await this.ctx.secrets.store(stagedKey, JSON.stringify({ id, target: credentialTarget(cfg), password: password ?? '' }));
        this.assertDraft(id, old);
      }
      if (replacement) await this.disconnect(id, true);
      if (cfg && (await this.savedCredential(saved)).stored !== credential?.stored) {
        throw new Error('The saved password changed during the connection update. Open Edit Connection to try again.');
      }
      this.assertDraft(id, old);
      const publication = this.profiles.publish(id, revision, next);
      publicationAttempted = true;
      if (publication === 'uncertain' && retirement) {
        throw new ConnectionActionError(`The connection deletion could not be confirmed on disk. ${incompleteRemoval}`);
      }
      if (publication === 'uncertain') throw profilePublicationUncertain();
      if (publication === 'visible-only') this.profiles.reviewVisible(next);
      if (stagedKey) {
        try {
          if (publication === 'visible-only') this.secretsCleanup.markPending(stagedToken!);
          else this.secretsCleanup.complete(stagedToken!);
        } catch { this.secretsCleanup.release(stagedToken!); }
      }
      stagedKey = undefined;
      stagedToken = undefined;
      if (replacement) this.reachability.delete(id);
      else if (next) this.updateConfigRefs(id, next);
      if (publication === 'visible-only') {
        void vscode.window.showWarningMessage(retirement
          ? 'Storage could not confirm the profile deletion on disk. If the connection reappears after reload, delete it again.'
          : 'The connection update is visible here, but storage could not confirm it on disk. Previous credentials were retained. Use persistent local profile storage. After reload, open Edit Connection and review the Production and session routing settings.');
      } else {
        if (publication === 'compaction-pending') {
          void vscode.window.showWarningMessage('The connection update was saved. SQL Workbench could not finish removing old profile settings from disk.');
        }
        await this.pruneLegacyProfiles();
      }
      if ((retirement || publication !== 'visible-only') && await this.retrySecretCleanup(retirement)) {
        void vscode.window.showWarningMessage(incompleteRemoval);
      }
    } catch (e) {
      if (stagedKey) {
        let pending = false;
        try { this.secretsCleanup.markPending(stagedToken!); pending = true; }
        catch { this.secretsCleanup.release(stagedToken!); /* The staged record remains recoverable if the ledger is unavailable. */ }
        if (pending && !publicationAttempted) {
          try {
            await this.ctx.secrets.delete(stagedKey);
            if (await this.ctx.secrets.get(stagedKey) === undefined) this.secretsCleanup.complete(stagedToken!);
          } catch { /* Leave the durable record for a later host if SecretStorage is unavailable. */ }
        }
        if (!publicationAttempted) await this.retrySecretCleanup();
      }
      throw e;
    } finally {
      this.changing = undefined;
      this.changed.fire();
    }
  }

  /** Keep retained sessions' display/config references current for non-target edits. */
  private updateConfigRefs(id: string, cfg: ConnConfig) {
    if (postgresAffinityRequired(cfg)) this.defaults.delete(id);
    const session = this.sessions.get(id);
    if (session && sameRetainedTarget(session.cfg, cfg)) session.cfg = cfg;
    const metadata = this.metadataSessions.get(id);
    if (metadata && sameRetainedTarget(metadata.cfg, cfg)) metadata.cfg = cfg;
    for (const scope of this.querySessions.keys()) {
      if (scope.cfg.id === id && sameRetainedTarget(scope.cfg, cfg)) scope.cfg = cfg;
    }
  }

  private sessionIds() {
    return new Set([...this.sessions.keys(), ...this.metadataSessions.keys(), ...[...this.querySessions.keys()].map(scope => scope.cfg.id)]);
  }

  private reconcileProfiles() {
    const ids = this.sessionIds();
    const results = this.retainedResultProfiles();
    for (const cfg of results) ids.add(cfg.id);
    if (!ids.size) return;
    const legacy = this.legacyProfiles();
    let changed = false;
    for (const id of ids) {
      if (this.changing === id) continue;
      let saved: ConnConfig | undefined;
      try { saved = this.profiles.effective(this.profiles.read(id, legacy.find(cfg => cfg.id === id))); }
      catch { continue; } // Dispatch checks the current record again. Only a verified change can retire the session.
      const stale = (cfg: ConnConfig) => !saved || !sameRetainedTarget(saved, cfg);
      if (results.some(cfg => cfg.id === id && stale(cfg))) changed = true;
      const session = this.sessions.get(id);
      const metadata = this.metadataSessions.get(id);
      const queries = [...this.querySessions.keys()].filter(scope => scope.cfg.id === id);
      if (session && stale(session.cfg)) {
        if (session.connected) this.lost.add(id);
        this.reachability.delete(id);
        this.drop(id, session);
        void this.retire(id, session.driver).catch(() => {});
      }
      if (metadata && stale(metadata.cfg)) {
        this.metadataSessions.delete(id);
        void this.retire(id, metadata.driver).catch(() => {});
        changed = true;
      }
      for (const scope of queries) {
        if (!stale(scope.cfg)) continue;
        this.lost.add(scope);
        void this.closeQuery(scope, true).catch(() => {});
        changed = true;
      }
      if (saved && [session?.cfg, metadata?.cfg, ...queries.map(scope => scope.cfg)].some(cfg =>
        cfg && !stale(cfg) && (cfg.profileRevision !== saved.profileRevision || cfg.name !== saved.name || cfg.production !== saved.production))) {
        this.updateConfigRefs(id, saved);
        changed = true;
      }
    }
    if (changed) this.changed.fire();
  }

  dispose() {
    if (this.disposing) return this.disposing;
    clearInterval(this.profilePoll);
    this.changed.dispose();
    const retiring = [...this.closing.values()].map(close => close.done);
    return this.disposing = Promise.allSettled([...retiring, ...[...this.sessionIds()].map(id => this.disconnect(id))]).then(() => {});
  }
}

function requireSavedPassword(password: string | null) {
  if (password === null) throw new ConnectionActionError('The saved password is unavailable or its connection settings could not be verified. Open Edit Connection and choose Enter Password to authorize this login.');
  return password;
}

function requirePasswordForTarget(cfg: ConnConfig, password?: string, saved?: ConnConfig) {
  // A new connection has no saved password to fall back on, so a cleared draft password must be entered again.
  if (password === undefined && (!saved || credentialTarget(cfg) !== credentialTarget(saved))) {
    throw new ConnectionActionError('Enter a password for the changed connection settings. Submit an empty password if the new target uses one.');
  }
}

type ConnectionDraft = { cfg: ConnConfig; password?: string };

const engines = [
  { label: 'MySQL', engine: 'mysql' },
  { label: 'MariaDB', engine: 'mariadb' },
  { label: 'PostgreSQL', engine: 'postgres' },
] as const;

async function promptEngine(current?: ConnConfig['engine']) {
  const selected = engines.find(item => item.engine === current);
  const options = selected ? [selected, ...engines.filter(item => item !== selected)] : engines;
  return (await vscode.window.showQuickPick(options,
    { placeHolder: 'Database engine', ignoreFocusOut: true }))?.engine;
}

const sameTlsEndpoint = (a: ConnConfig, b: ConnConfig) =>
  a.engine === b.engine && a.host === b.host && a.port === b.port;
const tlsNameRequired = (cfg: ConnConfig) =>
  cfg.host.startsWith('/') || (cfg.engine !== 'postgres' && !!isIP(cfg.host));
const networkAddress = (cfg: ConnConfig) =>
  (isIP(cfg.host) === 6 ? '[' + displayLabel(cfg.host) + ']' : displayLabel(cfg.host)) + ':' + cfg.port;

function loginDestination(cfg: ConnConfig) {
  const address = networkAddress(cfg);
  if (!effectiveSsl(cfg)) return address;
  const name = cfg.tlsServerName || (tlsNameRequired(cfg) ? undefined : cfg.host);
  return address + (name ? ' · TLS certificate ' + displayLabel(name) : ' · TLS certificate hostname required');
}

async function promptTlsServerName(cfg: ConnConfig) {
  if (!effectiveSsl(cfg) || (cfg.host.startsWith('/') && cfg.engine !== 'postgres')) {
    cfg.tlsServerName = undefined;
    return true;
  }
  const required = tlsNameRequired(cfg);
  const serverName = await vscode.window.showInputBox({
    prompt: 'TLS certificate hostname for ' + networkAddress(cfg) + (required
      ? '. Enter the DNS name on the server certificate.'
      : '. Leave empty to verify ' + displayLabel(cfg.host) + ' or enter the certificate name for a forwarded connection.'),
    value: cfg.tlsServerName ?? '', ignoreFocusOut: true,
    validateInput: value => {
      if ((!value && required) || (cfg.engine !== 'postgres' && isIP(value))) return 'Enter the DNS name on the server certificate';
      if (/[\s\u0000-\u001f\u007f]/.test(value) || value.length > 253) return 'Enter a host name without whitespace, up to 253 characters';
      return undefined;
    },
  });
  if (serverName === undefined) return false;
  cfg.tlsServerName = serverName.trim() || undefined;
  return true;
}

function connectionFields(draft: ConnectionDraft, old?: ConnConfig) {
  const { cfg } = draft;
  const postgres = cfg.engine === 'postgres';
  const input = (label: string, value: string, accept: (value: string) => void, options: vscode.InputBoxOptions = {}) => ({
    label,
    description: options.password ? undefined : value,
    async edit() {
      const answer = await vscode.window.showInputBox({ prompt: label, value, ignoreFocusOut: true, ...options });
      if (answer === undefined) return false;
      accept(answer);
      return true;
    },
  });
  return [
    input('Connection name', cfg.name, v => { cfg.name = v.trim(); }, {
      validateInput: v => (v.trim() ? undefined : 'Enter a name'),
    }),
    input('Host', cfg.host, v => { cfg.host = v.trim(); }, {
      validateInput: v => (v.trim() ? undefined : 'Enter a host'),
    }),
    input('Port', String(cfg.port), v => { cfg.port = +v; }, {
      validateInput: v => (/^\d+$/.test(v) && +v > 0 && +v < 65536 ? undefined : 'Enter a port number'),
    }),
    input('User', cfg.user, v => { cfg.user = v; }, {
      validateInput: v => (v ? undefined : 'Enter a user name'),
    }),
    input(postgres ? 'Database' : 'Default schema', cfg.database ?? '', v => { cfg.database = v.trim() || undefined; }, {
      prompt: postgres ? 'Database (empty = same as the user name)' : 'Default schema (optional)',
    }),
    {
      label: 'Use SSL', description: effectiveSsl(cfg)
        ? [cfg.ca ? `CA: ${cfg.ca}` : 'Yes', cfg.tlsServerName ? `certificate: ${cfg.tlsServerName}` : undefined].filter(Boolean).join('; ')
        : cfg.production !== false && !cfg.host.startsWith('/') ? 'Required for production TCP' : 'No',
      async edit() {
        const socket = cfg.host.startsWith('/');
        const items = [
          { label: 'Yes', description: 'Server certificate signed by a public CA', ssl: true, ca: false },
          { label: 'Yes, with a CA certificate file…', description: cfg.ca, ssl: true, ca: true },
          { label: 'No', description: socket ? 'Local development or a passwordless production socket' : 'Local development', ssl: false, ca: false },
        ];
        // Production TCP defaults to verified TLS even for a new local/forwarded endpoint.
        const productionTcp = cfg.production !== false && !cfg.host.startsWith('/');
        const current = productionTcp || effectiveSsl(cfg) ? (cfg.ca ? 1 : 0) : 2;
        const pick = await vscode.window.showQuickPick([items[current], ...items.filter((_, i) => i !== current)],
          { placeHolder: 'Use SSL? The server certificate and host name are verified.', ignoreFocusOut: true });
        if (!pick) return false;
        let ca: string | undefined;
        let fingerprint: string | undefined;
        if (pick.ca) {
          const [file] = await vscode.window.showOpenDialog({
            title: 'CA certificate (PEM) that signed the server certificate', openLabel: 'Use CA Certificate',
            defaultUri: cfg.ca ? vscode.Uri.file(cfg.ca) : undefined,
          }) ?? [];
          if (!file) return false;
          ca = file.fsPath;
          ({ fingerprint } = await readCa(ca));
          if (ca !== old?.ca || fingerprint !== old.caFingerprint) {
            const approve = 'Approve CA';
            const answer = await vscode.window.showWarningMessage('Trust this private CA for the database connection?', {
              modal: true, detail: `${displayName(ca)}\nSHA-256 ${fingerprint}`,
            }, approve);
            if (answer !== approve) return false;
          }
        }
        const next = { ...cfg, ssl: pick.ssl, ca, caFingerprint: fingerprint };
        if (!(await promptTlsServerName(next))) return false;
        Object.assign(cfg, next);
        return true;
      },
    },
    ...(postgres ? [{
      label: 'PostgreSQL session mode', description: hasPostgresSessionAffinity(cfg) ? 'Verified direct or isolated session pool' : 'Unknown or transaction pool',
      async edit() {
        const choices = [
          { label: 'Unknown or transaction pool', description: 'Production allows catalog browsing and simple scalar checks', affine: false },
          { label: 'Verified direct or isolated session pool', description: 'One backend per client connection, with reset or recycling before reuse', affine: true },
        ];
        if (hasPostgresSessionAffinity(cfg)) choices.reverse();
        const pick = await vscode.window.showQuickPick(choices, { title: 'PostgreSQL endpoint session mode',
          placeHolder: 'Verify backend pinning and reset for this login and database. Recheck after proxy changes.', ignoreFocusOut: true });
        if (!pick) return false;
        cfg.postgresSessionAffinity = pick.affine ? postgresIsolationApproval(cfg) : undefined;
        return true;
      },
    }] : [{
      label: 'Query cancellation', description: hasMySqlCancellationRoute(cfg) ? 'Verified cancellation routing' : hasMySqlCancellationChoice(cfg) ? 'Close this session only' : 'Choose a setting',
      async edit() {
        const choices = [
          { label: 'Close this session only', description: 'Stop closes the connection',
            detail: 'The server may still finish, and commit, the running statement; an open transaction is rolled back. Reads past the row limit run to the end on the server.', verified: false },
          { label: 'Verified cancellation routing', description: 'Stop runs KILL QUERY',
            detail: 'A second connection verifies this session before stopping the statement. If verification fails, Stop closes the connection. Use SQL LIMIT to bound returned rows, even on verified routes.', verified: true },
        ];
        if (hasMySqlCancellationRoute(cfg)) choices.reverse();
        const pick = await vscode.window.showQuickPick(choices, { title: 'MySQL and MariaDB query cancellation: what should Stop do?',
          placeHolder: 'Choose Verified only for a direct backend or a proxy whose routing you have verified. Recheck after proxy changes.', ignoreFocusOut: true });
        if (!pick) return false;
        cfg.mysqlCancellationRoute = pick.verified ? mysqlCancellationApproval(cfg) : mysqlCloseOnStopChoice(cfg);
        return true;
      },
    }]),
    {
      label: 'Password', description: undefined,
      async edit() {
        const prompt = 'Password for ' + loginDestination(cfg);
        if (old && credentialTarget(cfg) === credentialTarget(old)) {
          const keep = { label: 'Keep Saved Password' };
          const enter = { label: 'Enter Password', description: 'Submit an empty password to clear the saved password' };
          const pick = await vscode.window.showQuickPick(draft.password === undefined ? [keep, enter] : [enter, keep],
            { placeHolder: prompt, ignoreFocusOut: true });
          if (!pick) return false;
          if (pick === keep) { draft.password = undefined; return true; }
        }
        return input('Password', draft.password ?? '', v => { draft.password = v; }, { password: true, prompt }).edit();
      },
    },
    {
      label: 'Production', description: mysqlProductionAccess(cfg) === 'read' ? 'Yes, read-only'
        : mysqlProductionAccess(cfg) === 'write' ? 'Yes, confirmed writes' : cfg.production === true ? 'Yes' : cfg.production === false ? 'No' : 'Choose a setting',
      async edit() {
        const items: { label: string; description?: string; detail?: string; production: boolean; write?: boolean }[] = [
          { label: 'No', production: false },
          { label: 'Yes', description: cfg.engine !== 'postgres' ? 'Read-only · use a dedicated reporting login' : 'Ask before running statements that can change data', production: true },
        ];
        // A localhost endpoint can be an SSH tunnel or proxy to a remote server, so protection is opt-out for every host.
        if (cfg.production !== false) items.reverse();
        if (cfg.engine !== 'postgres') items.push({ label: 'Yes, allow confirmed writes', production: true, write: true,
          detail: 'Only for a verified direct or session-pinned route. Statements can use all privileges of the login. Stop cannot guarantee rollback.' });
        const pick = await vscode.window.showQuickPick(items,
          { placeHolder: 'Is this a production database? Choose Yes for databases reached through an SSH tunnel or local proxy.', ignoreFocusOut: true });
        if (!pick) return false;
        cfg.production = pick.production;
        cfg.mysqlWriteApproval = pick.write ? mysqlWriteApproval(cfg) : undefined;
        return approveSocketOwner(cfg);
      },
    },
  ];
}

/** Record which account may serve a passwordless production socket; connecting re-checks the owner every time. */
async function approveSocketOwner(cfg: ConnConfig) {
  let uid: number | undefined;
  // A missing or unsafe socket is reported when connecting.
  try { uid = productionSocketOwner(cfg); } catch { return true; }
  if (uid === undefined || trustedSocketOwner(cfg, uid)) return true;
  const approve = 'Approve Owner';
  const answer = await vscode.window.showWarningMessage('Trust the account that owns this production socket?', {
    modal: true, detail: `${cfg.host}\nOwner: uid ${uid}\nAny process running as this account can answer as the production server. Approve it only if it runs the database server.`,
  }, approve);
  if (answer !== approve) return false;
  cfg.socketOwner = socketOwnerApproval(cfg, uid);
  return true;
}

/** Ask for connection details step by step. Returns undefined if the user escapes any step. */
export async function promptConnection(old?: ConnConfig): Promise<ConnectionDraft | undefined> {
  const engine = await promptEngine(old?.engine);
  if (!engine) return;
  const postgres = engine === 'postgres';
  const draft: ConnectionDraft = { cfg: old ? { ...old, engine } : {
    id: randomUUID(), name: '', engine, host: '127.0.0.1', port: postgres ? 5432 : 3306, user: postgres ? 'postgres' : engine === 'mysql' ? '' : 'root',
  } };
  for (const field of connectionFields(draft, old)) {
    if (field.label === 'Use SSL' && old && !sameTlsEndpoint(draft.cfg, old)) draft.cfg.tlsServerName = undefined;
    if (field.label === 'Production' && old && endpointTarget(draft.cfg) !== endpointTarget(old)) draft.cfg.production = undefined;
    if (!(await field.edit())) return;
  }
  return draft;
}

export async function reviseConnection(draft: ConnectionDraft, old?: ConnConfig): Promise<boolean> {
  const { cfg } = draft;
  let tlsReviewed = false;
  function invalidateChoices(previous: ConnConfig) {
    if (!sameTlsEndpoint(previous, cfg)) {
      cfg.tlsServerName = undefined;
      tlsReviewed = false;
    }
    if (credentialTarget(cfg) !== credentialTarget(previous)) draft.password = undefined;
    if (endpointTarget(cfg) !== endpointTarget(previous)) {
      cfg.production = undefined;
      cfg.mysqlWriteApproval = undefined;
    }
  }
  while (true) {
    const fields = connectionFields(draft, old);
    const field = await vscode.window.showQuickPick([
      { label: 'Retry Connection', detail: loginDestination(cfg), edit: undefined },
      {
        label: 'Database engine', description: engines.find(item => item.engine === cfg.engine)?.label,
        async edit() { cfg.engine = (await promptEngine(cfg.engine)) ?? cfg.engine; },
      },
      ...fields,
    ], { placeHolder: 'Select a setting to edit or retry the connection', ignoreFocusOut: true });
    if (!field) return false;
    // Review the certificate before entering a password or retrying with an existing credential.
    if ((!field.edit || field.label === 'Password') && effectiveSsl(cfg) && !tlsReviewed) {
      const previous = { ...cfg };
      if (!(await promptTlsServerName(cfg))) continue;
      invalidateChoices(previous);
      tlsReviewed = true;
    }
    // A changed target needs its own Stop and Production choices before Retry can test it.
    if (!field.edit) {
      const cancellation = fields.find(f => f.label === 'Query cancellation');
      if ((!cancellation || hasMySqlCancellationChoice(cfg) || await cancellation.edit()) &&
        (typeof cfg.production === 'boolean' || await fields.find(f => f.label === 'Production')!.edit())) return true;
      continue;
    }
    const previous = { ...cfg };
    const edited = await field.edit();
    if (field.label === 'Use SSL' && edited) tlsReviewed = true;
    invalidateChoices(previous);
  }
}

const tableGroups = {
  columns: { label: 'Columns', icon: 'symbol-field' },
  indexes: { label: 'Indexes', icon: 'list-ordered' },
  foreignKeys: { label: 'Foreign Keys', icon: 'key' },
  triggers: { label: 'Triggers', icon: 'zap' },
};
type TableGroup = keyof typeof tableGroups;

export type Node =
  | { kind: 'connection'; cfg: ConnConfig }
  | { kind: 'schema'; cfg: ConnConfig; schema: string }
  | { kind: 'folder'; cfg: ConnConfig; schema: string; views: boolean }
  | { kind: 'table'; cfg: ConnConfig; schema: string; table: string; view: boolean }
  | { kind: 'tableGroup'; cfg: ConnConfig; schema: string; table: string; group: TableGroup }
  | { kind: 'column'; column: Column }
  | { kind: 'tableObject'; cfg: ConnConfig; schema: string; table: string; group: TableObjectKind; name: string };

const columnDescription = (c: Column) => c.type + (c.pk ? ' PK' : '');

function columnItem(c: Column): vscode.TreeItem {
  const it = new vscode.TreeItem(displayTreeLabel(c.name));
  it.description = displayTreeLabel(columnDescription(c));
  it.iconPath = new vscode.ThemeIcon(c.pk ? 'key' : 'symbol-field');
  return it;
}

interface NavigatorRow {
  label: string;
  description?: string;
  tooltip?: string;
  accessibleLabel?: string;
  icon: string | vscode.Uri | { light: vscode.Uri; dark: vscode.Uri };
}

/** The Schemas tree, including metadata groups under tables. */
export class Navigator {
  private conns: Connections;
  private readonly databaseIcon: { light: vscode.Uri; dark: vscode.Uri };
  private readonly spinnerIcon: { light: vscode.Uri; dark: vscode.Uri };
  private readonly connectedIcon: vscode.Uri;
  private readonly failedIcon: vscode.Uri;
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(conns: Connections, media: vscode.Uri) {
    this.conns = conns;
    this.databaseIcon = {
      light: vscode.Uri.joinPath(media, 'db.svg'),
      dark: vscode.Uri.joinPath(media, 'db-dark.svg'),
    };
    this.spinnerIcon = {
      light: vscode.Uri.joinPath(media, 'spinner.svg'),
      dark: vscode.Uri.joinPath(media, 'spinner-dark.svg'),
    };
    this.connectedIcon = vscode.Uri.joinPath(media, 'plug-green.svg');
    this.failedIcon = vscode.Uri.joinPath(media, 'plug-red.svg');
    conns.onChange(() => this.refresh());
  }
  refresh() { this.emitter.fire(); }

  key(n: Node) {
    switch (n.kind) {
      case 'connection': return `${n.cfg.id}:${this.conns.epochs.get(n.cfg.id) ?? 0}`;
      case 'schema': return n.schema;
      case 'folder': return n.views ? 'views' : 'tables';
      case 'table': return n.table;
      case 'tableGroup': return n.group;
      case 'column': return n.column.name;
      case 'tableObject': return n.name;
    }
  }

  row(n: Node): NavigatorRow {
    switch (n.kind) {
      case 'connection': {
        // Rendering every connection row must not reread every saved profile from disk.
        const state = this.conns.state(n.cfg.id), active = this.conns.activeId === n.cfg.id;
        const status = {
          reachable: 'Reachable',
          connecting: 'Connecting…',
          connected: 'Connected',
          failed: 'Connection failed',
          disconnected: 'Not connected',
        }[state];
        let icon: NavigatorRow['icon'];
        if (state === 'connecting') {
          const reduceMotion = vscode.workspace.getConfiguration('workbench').get<string>('reduceMotion');
          icon = reduceMotion === 'on' ? 'clock' : this.spinnerIcon;
        } else if (state === 'connected' || state === 'reachable') {
          icon = this.connectedIcon;
        } else if (state === 'failed') {
          icon = this.failedIcon;
        } else {
          icon = 'plug';
        }
        const tooltip = {
          connecting: status,
          connected: status,
          reachable: 'Last connection attempt succeeded. Expand to connect.',
          failed: `${status}. Expand to retry.`,
          disconnected: `${status}. Expand to connect.`,
        }[state];
        return {
          label: displayTreeLabel(n.cfg.name), description: active ? 'Selected' : undefined,
          accessibleLabel: `${displayTreeLabel(n.cfg.name)}${active ? ', selected' : ''}, ${status}`, tooltip, icon,
        };
      }
      case 'schema': {
        const isDefault = this.conns.defaults.get(n.cfg.id) === n.schema;
        return { label: displayTreeLabel(n.schema), description: isDefault ? 'Selected' : undefined, icon: this.databaseIcon };
      }
      case 'folder': return { label: n.views ? 'Views' : 'Tables', icon: 'multiple-windows' };
      case 'table': return { label: displayTreeLabel(n.table), icon: 'window' };
      case 'tableGroup': return tableGroups[n.group];
      case 'column': return { label: displayTreeLabel(n.column.name), description: displayTreeLabel(columnDescription(n.column)), icon: n.column.pk ? 'key' : 'symbol-field' };
      case 'tableObject': return { label: displayTreeLabel(n.name), icon: tableGroups[n.group].icon };
    }
  }

  getRoots(): Node[] {
    return this.conns.list().map(cfg => ({ kind: 'connection', cfg }));
  }

  isDisconnected(n: Node) { return n.kind === 'connection' && this.conns.isDisconnected(n.cfg.id); }

  async getChildren(n: Node, reconnect = false, signal?: AbortSignal): Promise<Node[] | undefined> {
    if (signal?.aborted || n.kind === 'column' || n.kind === 'tableObject') return [];
    if (n.kind === 'schema') return [false, true].map(views => ({ kind: 'folder', cfg: n.cfg, schema: n.schema, views }));
    const { cfg } = n;
    if (n.kind === 'table' && !n.view) {
      const { schema, table } = n;
      return (Object.keys(tableGroups) as TableGroup[]).map(group => ({ kind: 'tableGroup', cfg, schema, table, group }));
    }
    try {
      // Expanding a connection opens its SQL session, whose state and default schema the tree shows.
      if (n.kind === 'connection') {
        if (this.isDisconnected(n)) {
          if (!reconnect) return [];
          this.conns.reconnect(cfg.id);
        }
        // The SQL session is shared with the editor. Cancel this waiter and the separate catalog request.
        await waitForSession(this.conns.driver(cfg), signal);
        if (this.isDisconnected(n)) return [];
      }
      return await this.conns.withMetadata<Node[]>(cfg, async d => {
        if (n.kind === 'connection') {
          const names = await schemas(d);
          if (cfg.engine === 'postgres') names.sort((a, b) => Number(b === 'public') - Number(a === 'public'));
          return names.map(schema => ({ kind: 'schema', cfg, schema }));
        }
        if (n.kind === 'folder') {
          return (await tables(d, n.schema)).filter(t => t.view === n.views)
            .map(t => ({ kind: 'table', cfg, schema: n.schema, table: t.name, view: t.view }));
        }
        if (n.kind === 'tableGroup' && n.group !== 'columns') {
          const { schema, table, group } = n;
          return (await d.tableObjects(schema, table, group)).map(name => ({ kind: 'tableObject', cfg, schema, table, group, name }));
        }
        return (await columns(d, n.schema, n.table)).map(column => ({ kind: 'column', column }));
      }, signal);
    } catch (e) {
      if (!signal?.aborted) void vscode.window.showErrorMessage(connectionErrorText(e,
        'Could not load the database catalog. Refresh Schemas, then check the connection settings and catalog permissions if it fails again.'));
    }
  }
}

type InfoRow = Column | ObjectDetail | { codeLine: string };

/** The Information pane for the selected navigator object. */
export class ObjectInfo implements vscode.TreeDataProvider<InfoRow> {
  private rows: (Column | ObjectDetail)[] = [];
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  set(rows: (Column | ObjectDetail)[]) {
    this.rows = rows.map(row => 'code' in row && row.code ? { ...row, value: triggerSqlPreview(row.value) } : row);
    this.emitter.fire();
  }
  getTreeItem(row: InfoRow) {
    if ('pk' in row) return columnItem(row);
    if ('codeLine' in row) {
      const line = displayLabel(row.codeLine.replaceAll('\t', '    ')).replace(/^ +/, indent => '\u00a0'.repeat(indent.length));
      const item = new vscode.TreeItem(line || '\u00a0');
      item.tooltip = codeTooltip(row.codeLine);
      return item;
    }
    if (row.code) {
      const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.Expanded);
      item.tooltip = codeTooltip(row.value);
      return item;
    }
    const item = new vscode.TreeItem(row.label);
    item.description = displayTreeLabel(row.value);
    item.tooltip = `${row.label}: ${displayName(row.value)}`;
    return item;
  }
  getChildren(row?: InfoRow): InfoRow[] {
    if (!row) return this.rows;
    if ('code' in row && row.code) return row.value.split(/\r\n?|\n/).map(codeLine => ({ codeLine }));
    return [];
  }
}
